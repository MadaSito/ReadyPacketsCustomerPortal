/**
 * Increment 05 (A1, contract D1 / ADR 0042) — workflow transfer package: format, guarded parsing, canonical JSON,
 * digest and per-workflow validation. Pure (no database); `workflowTransferService.ts` does the reads and writes.
 *
 * The package is UNTRUSTED input. Parsing order: UTF-8 byte size → bracket depth scan (no parse yet) → JSON.parse
 * (never eval) → walk every key (forbidden `__proto__` / `constructor` / `prototype`, node budget) → strict zod
 * schemas (unknown keys rejected everywhere) → digest over the canonical JSON of the RAW `workflows` and
 * `references` values. Values are never used as object keys without Map / own-property checks. Imported text is
 * plain text: anything that looks like markup is an error finding, and clients render it as text only.
 * The digest detects damage and accidental edits; it is not a signature and never proves origin.
 */
import { createHash } from "node:crypto";
import { DEFAULT_STAGE_FILE_SYNC } from "../../../shared/orderStageFileSync.js";
import { ORDER_STATUS_COLORS, orderStatusColorSchema } from "../../../shared/orderStatusCatalog.js";
import { MAX_STAGES, phaseIssueText, stripStageDefaults } from "../../../shared/workflowStages.js";
import { z } from "zod";
import { validation } from "../../core/errors.js";
import {
  draftAcknowledgementSchema,
  draftDocumentTaskSchema,
  draftStateSchema,
  draftTransitionSchema,
  draftUploadSchema,
  hasErrors,
  layoutSchema,
  MAX_STATES,
  MAX_TRANSITIONS,
  toPublishable,
  validateDraft,
  type WorkflowDraftDefinition,
  type WorkflowIssue,
} from "./workflowDesign.js";
import { FOLDER_TEMPLATE_MAX, GATE_SIGNATURE_MODES, MAX_ACCEPTANCE_GATES, MAX_PHASES, usesWorkflowRules, workflowDefinitionSchema } from "./workflowTypes.js";

export const TRANSFER_FORMAT = "readypackets.workflows";
/** Increment 06 (D8): version 2 adds customer tasks (record options, order-note acknowledgements, documents). */
export const TRANSFER_FORMAT_VERSION = 2;
/** Increment 07 (D1): version 3 adds phases (`definition.stages`); written only when an exported workflow has them. */
export const TRANSFER_FORMAT_VERSION_STAGES = 3;
/**
 * Increment 10 (D1.4, D2.7): version 4 adds an optional status `color` and phase policy acknowledgements
 * (`acknowledgement.policyRef`). Written only when an exported workflow uses one, so other files stay readable by
 * increment 07-09 installations.
 */
export const TRANSFER_FORMAT_VERSION_COLORS = 4;
/**
 * Increment 18 (R16, R30): version 5 adds an optional phase `decisionMessage`. Written only when an exported workflow
 * uses one, so other files stay readable by increment 10-17 installations (which refuse version 5 cleanly).
 */
export const TRANSFER_FORMAT_VERSION_DECISION = 5;
/**
 * Increment 26 (W4, S1): version 6 adds optional phase `questions` and per-phase folder creation switches
 * (`folders.createDocuments`, `folders.createAudio`). Written only when an exported workflow uses non-empty
 * `questions` or switches a phase folder off (`false`), so other files stay readable by earlier installations.
 */
export const TRANSFER_FORMAT_VERSION_CLEANUP = 6;
/**
 * Increment 27 (§9, D1, L-27f): version 7 adds the phase `disabled` switch. Written only when an exported workflow has
 * a phase with `disabled: true`, so other files stay readable by increment 26 installations; those refuse a version 7
 * file with PACKAGE_FORMAT_UNSUPPORTED instead of importing the phase as enabled.
 */
export const TRANSFER_FORMAT_VERSION_DISABLED = 7;
/** Versions this installation can import. Each version's files are a subset of the next. */
export const TRANSFER_READABLE_VERSIONS: readonly number[] = [1, 2, 3, 4, 5, 6, 7];
/** Increment 27: true when a phase is switched off (`disabled: true`, own property). */
export function stageIsDisabled(stage: unknown): boolean {
  if (!stage || typeof stage !== "object" || Array.isArray(stage) || !Object.hasOwn(stage, "disabled")) return false;
  return (stage as Record<string, unknown>).disabled === true;
}
/** The version to write for a set of exported (package) definitions. */
export function transferFormatVersionFor(definitions: readonly { stages?: readonly unknown[]; states?: readonly { color?: unknown }[] }[]): number {
  if (definitions.some((definition) => (definition.stages ?? []).some((stage) => stageIsDisabled(stage))))
    return TRANSFER_FORMAT_VERSION_DISABLED;
  if (definitions.some((definition) => (definition.stages ?? []).some((stage) => stageUsesCleanupFields(stage))))
    return TRANSFER_FORMAT_VERSION_CLEANUP;
  if (definitions.some((definition) => (definition.stages ?? []).some((stage) => stageDecisionMessage(stage) !== null)))
    return TRANSFER_FORMAT_VERSION_DECISION;
  if (definitions.some((definition) => (definition.states ?? []).some((state) => typeof state.color === "string") ||
    (definition.stages ?? []).some((stage) => stagePolicyRef(stage) !== null))) return TRANSFER_FORMAT_VERSION_COLORS;
  return definitions.some((definition) => (definition.stages?.length ?? 0) > 0) ? TRANSFER_FORMAT_VERSION_STAGES : TRANSFER_FORMAT_VERSION;
}

/** Own-property read of a phase acknowledgement (untrusted, unknown shape). */
function stageAck(stage: unknown): Record<string, unknown> | null {
  if (!stage || typeof stage !== "object" || Array.isArray(stage) || !Object.hasOwn(stage, "acknowledgement")) return null;
  const ack = (stage as Record<string, unknown>).acknowledgement;
  return ack && typeof ack === "object" && !Array.isArray(ack) ? ack as Record<string, unknown> : null;
}
/** R30: own-property read of a phase `decisionMessage` (untrusted, unknown shape); null when absent. */
export function stageDecisionMessage(stage: unknown): unknown {
  if (!stage || typeof stage !== "object" || Array.isArray(stage) || !Object.hasOwn(stage, "decisionMessage")) return null;
  const value = (stage as Record<string, unknown>).decisionMessage;
  return value === undefined ? null : value;
}

/** Increment 26 (W4, S1): true when a phase carries non-empty `questions` or switches a folder off (`false`). */
export function stageUsesCleanupFields(stage: unknown): boolean {
  if (!stage || typeof stage !== "object" || Array.isArray(stage)) return false;
  const record = stage as Record<string, unknown>;
  if (Object.hasOwn(record, "questions")) {
    const questions = record.questions;
    if (Array.isArray(questions) && questions.length > 0) return true;
  }
  if (Object.hasOwn(record, "folders")) {
    const folders = record.folders;
    if (folders && typeof folders === "object" && !Array.isArray(folders)) {
      const f = folders as Record<string, unknown>;
      if ((Object.hasOwn(f, "createDocuments") && f.createDocuments === false) || (Object.hasOwn(f, "createAudio") && f.createAudio === false)) {
        return true;
      }
    }
  }
  return false;
}

/** Path of the first v6-only phase field (`questions`, `folders.createDocuments`, `folders.createAudio`), or null. */
function cleanupFieldPath(workflows: unknown): string | null {
  if (!Array.isArray(workflows)) return null;
  for (const [w, workflow] of workflows.entries()) {
    if (!workflow || typeof workflow !== "object" || Array.isArray(workflow) || !Object.hasOwn(workflow, "definition")) continue;
    const definition = (workflow as Record<string, unknown>).definition;
    if (!definition || typeof definition !== "object" || Array.isArray(definition) || !Object.hasOwn(definition, "stages")) continue;
    const stages = (definition as Record<string, unknown>).stages;
    if (!Array.isArray(stages)) continue;
    for (const [s, stage] of stages.entries()) {
      if (!stage || typeof stage !== "object" || Array.isArray(stage)) continue;
      const record = stage as Record<string, unknown>;
      if (Object.hasOwn(record, "questions") && record.questions !== undefined) {
        return `workflows.${w}.definition.stages.${s}.questions`;
      }
      if (Object.hasOwn(record, "folders")) {
        const folders = record.folders;
        if (folders && typeof folders === "object" && !Array.isArray(folders)) {
          const f = folders as Record<string, unknown>;
          if (Object.hasOwn(f, "createDocuments") && f.createDocuments !== undefined) {
            return `workflows.${w}.definition.stages.${s}.folders.createDocuments`;
          }
          if (Object.hasOwn(f, "createAudio") && f.createAudio !== undefined) {
            return `workflows.${w}.definition.stages.${s}.folders.createAudio`;
          }
        }
      }
    }
  }
  return null;
}

/** Increment 27: path of the first phase `disabled` (any value) in raw package workflows (untrusted), or null. */
function disabledFieldPath(workflows: unknown): string | null {
  if (!Array.isArray(workflows)) return null;
  for (const [w, workflow] of workflows.entries()) {
    if (!workflow || typeof workflow !== "object" || Array.isArray(workflow) || !Object.hasOwn(workflow, "definition")) continue;
    const definition = (workflow as Record<string, unknown>).definition;
    if (!definition || typeof definition !== "object" || Array.isArray(definition) || !Object.hasOwn(definition, "stages")) continue;
    const stages = (definition as Record<string, unknown>).stages;
    if (!Array.isArray(stages)) continue;
    for (const [s, stage] of stages.entries()) {
      if (!stage || typeof stage !== "object" || Array.isArray(stage)) continue;
      if (Object.hasOwn(stage, "disabled") && (stage as Record<string, unknown>).disabled !== undefined) {
        return `workflows.${w}.definition.stages.${s}.disabled`;
      }
    }
  }
  return null;
}

/** Path of the first phase `decisionMessage` in raw package workflows (untrusted), or null. */
function decisionMessagePath(workflows: unknown): string | null {
  if (!Array.isArray(workflows)) return null;
  for (const [w, workflow] of workflows.entries()) {
    if (!workflow || typeof workflow !== "object" || Array.isArray(workflow) || !Object.hasOwn(workflow, "definition")) continue;
    const definition = (workflow as Record<string, unknown>).definition;
    if (!definition || typeof definition !== "object" || Array.isArray(definition) || !Object.hasOwn(definition, "stages")) continue;
    const stages = (definition as Record<string, unknown>).stages;
    if (!Array.isArray(stages)) continue;
    for (const [s, stage] of stages.entries()) if (stageDecisionMessage(stage) !== null) return `workflows.${w}.definition.stages.${s}.decisionMessage`;
  }
  return null;
}

/** The package reference of a phase policy, or null. */
export function stagePolicyRef(stage: unknown): string | null {
  const ack = stageAck(stage);
  const ref = ack && Object.hasOwn(ack, "policyRef") ? ack.policyRef : undefined;
  return typeof ref === "string" ? ref : null;
}
export const TRANSFER_MAX_BYTES = 2 * 1024 * 1024;
export const TRANSFER_MAX_WORKFLOWS = 50;
export const TRANSFER_MAX_DEPTH = 24;
export const TRANSFER_MAX_NODES = 200_000;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const WORKFLOW_KEY = /^[a-z][a-z0-9_]{1,47}$/;
const MARKUP = /<\s*[a-z!/?]/i;
/** Placeholder policy id used only to validate a definition whose gate references are not resolved yet. */
const PLACEHOLDER_POLICY_ID = "0".repeat(26);

/* ------------------------------------------------------------------ format */

const draftText = (max: number) => z.string().max(max).transform((value) => value.normalize("NFC"));
export const policyRefSchema = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
const POLICY_REF = /^[a-z][a-z0-9_]{0,31}$/;
const KNOWN_COLORS: ReadonlySet<string> = new Set(ORDER_STATUS_COLORS);

const packageGateSchema = z.strictObject({
  key: draftText(48),
  policyRef: policyRefSchema,
  point: z.union([z.literal("order_start"), z.strictObject({ stepKey: draftText(48) })]),
  signatureMode: z.enum(GATE_SIGNATURE_MODES),
  askAgainOnNewVersion: z.boolean(),
});

/** The designer's draft definition with gates pointing to package references instead of local policy ids. */
const packageDefinitionSchema = z.strictObject({
  states: z
    .array(
      z.strictObject({
        ...draftStateSchema.shape,
        /** Version 4 (D1.4): named badge colour; checked with a field-level message before this schema runs. */
        color: orderStatusColorSchema.nullable().optional(),
        requirements: z
          .strictObject({
            uploads: z.array(draftUploadSchema).max(10),
            acknowledgements: z.array(draftAcknowledgementSchema).max(5),
            documents: z.array(draftDocumentTaskSchema).max(5).optional(),
          })
          .optional(),
      }),
    )
    .max(MAX_STATES),
  transitions: z.array(draftTransitionSchema).max(MAX_TRANSITIONS),
  phases: z.array(z.strictObject({ key: draftText(48), label: draftText(60) })).max(MAX_PHASES).optional(),
  acceptanceGates: z.array(packageGateSchema).max(MAX_ACCEPTANCE_GATES).optional(),
  storageFolder: draftText(FOLDER_TEMPLATE_MAX).optional(),
  /** Version 3: phases, validated by the designer validator after import (unknown shapes are findings, not crashes). */
  stages: z.array(z.unknown()).max(MAX_STAGES).optional(),
});
export type PackageDefinition = z.output<typeof packageDefinitionSchema>;

const packageWorkflowSchema = z.strictObject({
  key: z.string().max(48),
  name: draftText(200),
  /** Workflows have no description column today; exported as null (documented). */
  description: draftText(2000).nullable(),
  unpublished: z.boolean(),
  definition: packageDefinitionSchema,
  layout: layoutSchema.nullable(),
});
export type PackageWorkflow = z.output<typeof packageWorkflowSchema>;

const packagePolicySchema = z.strictObject({
  ref: policyRefSchema,
  /** "" when the source installation had no published policy for the gate (it then always needs a mapping). */
  slug: z.string().max(64),
  title: draftText(200),
  audience: z.string().max(16),
});
export type PackagePolicy = z.output<typeof packagePolicySchema>;

const packageSchema = z.strictObject({
  format: z.literal(TRANSFER_FORMAT),
  formatVersion: z.union([
    z.literal(1),
    z.literal(TRANSFER_FORMAT_VERSION),
    z.literal(TRANSFER_FORMAT_VERSION_STAGES),
    z.literal(TRANSFER_FORMAT_VERSION_COLORS),
    z.literal(TRANSFER_FORMAT_VERSION_DECISION),
    z.literal(TRANSFER_FORMAT_VERSION_CLEANUP),
    z.literal(TRANSFER_FORMAT_VERSION_DISABLED),
  ]),
  exportedAt: z.string().max(40).refine((value) => !Number.isNaN(Date.parse(value)), "Use an ISO date."),
  source: z.strictObject({ release: z.string().max(80), label: z.string().max(120) }),
  // Bounded far above the product limit so "51 workflows" is reported as a plain blocking error, not a schema dump.
  workflows: z.array(packageWorkflowSchema).max(500),
  references: z.strictObject({ policies: z.array(packagePolicySchema).max(500) }),
  integrity: z.strictObject({ algorithm: z.literal("sha256"), digest: z.string().regex(/^[0-9a-f]{64}$/) }),
});
export type WorkflowPackage = z.output<typeof packageSchema>;

/* ------------------------------------------------------------------ canonical JSON + digest */

/** Sorted keys (UTF-16 code unit order), no whitespace, standard JSON escaping. Only JSON values are accepted. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  throw new TypeError("not a JSON value");
}

export const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
export const packageDigest = (workflows: unknown, references: unknown) => sha256Hex(canonicalJson({ references, workflows }));

/* ------------------------------------------------------------------ guarded parse */

const refuse = (code: string, message: string, details?: Record<string, string | number | boolean | readonly string[]>) => validation(code, message, details);

/** Max nesting of objects/arrays, scanned on the raw text before JSON.parse (string contents are skipped). */
export function jsonDepth(text: string, limit: number): number {
  let depth = 0;
  let max = 0;
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (inString) {
      if (ch === 0x5c) i += 1;
      else if (ch === 0x22) inString = false;
      continue;
    }
    if (ch === 0x22) inString = true;
    else if (ch === 0x7b || ch === 0x5b) {
      depth += 1;
      if (depth > max) max = depth;
      if (max > limit) return max;
    } else if (ch === 0x7d || ch === 0x5d) depth -= 1;
  }
  return max;
}

function walkKeys(value: unknown): void {
  let nodes = 0;
  const stack: unknown[] = [value];
  while (stack.length) {
    const current = stack.pop();
    nodes += 1;
    if (nodes > TRANSFER_MAX_NODES) throw refuse("PACKAGE_TOO_LARGE", "The file has too many entries to import.");
    // Children are counted BEFORE they are enqueued (one at a time, never spread), so a very wide array or object
    // ends in PACKAGE_TOO_LARGE instead of a RangeError from a huge argument list.
    const enqueue = (child: unknown) => {
      if (nodes + stack.length + 1 > TRANSFER_MAX_NODES) throw refuse("PACKAGE_TOO_LARGE", "The file has too many entries to import.");
      stack.push(child);
    };
    if (Array.isArray(current)) for (const child of current) enqueue(child);
    else if (current !== null && typeof current === "object") {
      for (const key of Object.keys(current)) {
        if (FORBIDDEN_KEYS.has(key)) throw refuse("PACKAGE_FORBIDDEN_KEY", "The file contains a field name that is not allowed. Export the workflows again from the source installation.");
        enqueue((current as Record<string, unknown>)[key]);
      }
    }
  }
}

/**
 * D1.4: the first status colour that is not one of the named palette (own properties only), as a field path.
 * Absent and null are Automatic. The value itself never appears in the message (it is untrusted text).
 */
export function unknownColorPath(workflows: unknown): string | null {
  if (!Array.isArray(workflows)) return null;
  for (const [w, workflow] of workflows.entries()) {
    const definition = workflow && typeof workflow === "object" && Object.hasOwn(workflow, "definition") ? (workflow as Record<string, unknown>).definition : null;
    const states = definition && typeof definition === "object" && Object.hasOwn(definition, "states") ? (definition as Record<string, unknown>).states : null;
    if (!Array.isArray(states)) continue;
    for (const [i, state] of states.entries()) {
      if (!state || typeof state !== "object" || !Object.hasOwn(state, "color")) continue;
      const color = (state as Record<string, unknown>).color;
      if (color !== null && (typeof color !== "string" || !KNOWN_COLORS.has(color))) return `workflows.${w}.definition.states.${i}.color`;
    }
  }
  return null;
}

export interface ParsedPackage {
  pkg: WorkflowPackage;
  /** Digest recomputed from the raw values (what the file actually contains). */
  digest: string;
  digestMatches: boolean;
}

/** Structural problems throw VALIDATION with a plain message; content problems are reported by `analysePackage`. */
export function parsePackage(packageText: string): ParsedPackage {
  if (Buffer.byteLength(packageText, "utf8") > TRANSFER_MAX_BYTES) throw refuse("PACKAGE_TOO_LARGE", "The file is larger than 2 MB. Export fewer workflows at a time.");
  if (jsonDepth(packageText, TRANSFER_MAX_DEPTH) > TRANSFER_MAX_DEPTH) throw refuse("PACKAGE_TOO_DEEP", "The file is nested too deeply to be a workflow export.");
  let raw: unknown;
  try {
    raw = JSON.parse(packageText);
  } catch {
    throw refuse("PACKAGE_NOT_JSON", "The file is not a valid workflow export (it is not JSON).");
  }
  walkKeys(raw);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw refuse("PACKAGE_INVALID", "The file is not a workflow export.");
  const head = raw as Record<string, unknown>;
  if (head.format !== TRANSFER_FORMAT) throw refuse("PACKAGE_FORMAT_UNSUPPORTED", "The file is not a ReadyPackets workflow export.");
  if (typeof head.formatVersion !== "number" || !TRANSFER_READABLE_VERSIONS.includes(head.formatVersion))
    throw refuse("PACKAGE_FORMAT_UNSUPPORTED", "The file was made by a version of ReadyPackets this installation cannot read. Update this installation or export again.");
  const decisionPath = head.formatVersion < TRANSFER_FORMAT_VERSION_DECISION ? decisionMessagePath(head.workflows) : null;
  if (decisionPath) {
    // R30: a phase decision message exists only from version 5; an older stamp with one was edited by hand.
    throw refuse("PACKAGE_INVALID", "The file does not match the workflow export format. It may have been edited by hand.", {
      issuePaths: [decisionPath], issueCodes: ["unrecognized_keys"],
    });
  }
  const cleanupPath = head.formatVersion < TRANSFER_FORMAT_VERSION_CLEANUP ? cleanupFieldPath(head.workflows) : null;
  if (cleanupPath) {
    // Increment 26: phase questions and folder switches exist only from version 6; an older stamp was edited by hand.
    throw refuse("PACKAGE_INVALID", "The file does not match the workflow export format. It may have been edited by hand.", {
      issuePaths: [cleanupPath], issueCodes: ["unrecognized_keys"],
    });
  }
  const disabledPath = head.formatVersion < TRANSFER_FORMAT_VERSION_DISABLED ? disabledFieldPath(head.workflows) : null;
  if (disabledPath) {
    // Increment 27 (§9): the phase `disabled` switch exists only from version 7; an older stamp was edited by hand.
    throw refuse("PACKAGE_INVALID", "The file does not match the workflow export format. It may have been edited by hand.", {
      issuePaths: [disabledPath], issueCodes: ["unrecognized_keys"],
    });
  }
  const badColor = unknownColorPath(head.workflows);
  if (badColor) {
    throw refuse("PACKAGE_COLOR_UNKNOWN", `A status in the file has a badge colour this installation does not know (${badColor}). Use one of the named colours, or leave it on Automatic.`, {
      issuePaths: [badColor], issueCodes: ["invalid_value"],
    });
  }
  const parsed = packageSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 10);
    throw refuse("PACKAGE_INVALID", "The file does not match the workflow export format. It may have been edited by hand.", {
      issuePaths: issues.map((issue) => issue.path.join(".")),
      issueCodes: issues.map((issue) => issue.code),
    });
  }
  const digest = packageDigest(head.workflows, head.references);
  return { pkg: parsed.data, digest, digestMatches: digest === parsed.data.integrity.digest };
}

/* ------------------------------------------------------------------ analysis */

export interface TransferFinding {
  severity: "error" | "warning";
  code: string;
  path: string;
  message: string;
}
export interface TransferBlocking {
  code: string;
  message: string;
}

/** Resolution of package references to local policy document ids (by slug match or administrator mapping). */
export type GateResolution = ReadonlyMap<string, { localPolicyPublicId: string } | { removeGates: true }>;

function markupFindings(value: unknown, path: string, out: TransferFinding[]): void {
  if (typeof value === "string") {
    if (MARKUP.test(value)) out.push({ severity: "error", code: "TEXT_MARKUP", path, message: "Use plain text without markup (for example no < or HTML tags)." });
    return;
  }
  if (Array.isArray(value)) value.forEach((item, index) => markupFindings(item, path ? `${path}.${index}` : String(index), out));
  else if (value && typeof value === "object") for (const key of Object.keys(value)) markupFindings((value as Record<string, unknown>)[key], path ? `${path}.${key}` : key, out);
}

/** Package definition → designer draft. Unresolved references get a placeholder id (validation only). */
export function toDraftDefinition(definition: PackageDefinition, resolution: GateResolution | null): WorkflowDraftDefinition {
  const { acceptanceGates, ...rest } = definition;
  const gates = (acceptanceGates ?? []).flatMap((gate) => {
    const { policyRef, ...gateRest } = gate;
    const resolved = resolution?.get(policyRef);
    if (resolved && "removeGates" in resolved) return [];
    return [{ ...gateRest, policyPublicId: resolved ? resolved.localPolicyPublicId : PLACEHOLDER_POLICY_ID }];
  });
  const stages = rest.stages?.map((stage) => stripStageDefaults(stagePolicyToLocal(portableStage(stage), resolution)));
  return { ...rest, ...(stages ? { stages } : {}), ...(gates.length ? { acceptanceGates: gates } : {}) };
}

/**
 * D2.7: a phase policy travels as `acknowledgement.policyRef` (a package reference, like acceptance gates) and is
 * mapped here to a local policy id. Unresolved or removed → the placeholder id, so the draft keeps the policy
 * requirement and the designer reports a blocking issue until a local policy is chosen (never silently weakened).
 * A local id in the file (`policyPublicId`) is never kept: `stageAckFindings` refuses it.
 */
function stagePolicyToLocal(stage: unknown, resolution: GateResolution | null): unknown {
  const ack = stageAck(stage);
  if (!ack) return stage;
  const { policyRef, policyPublicId: _foreign, ...rest } = ack;
  if (typeof policyRef !== "string") return { ...(stage as Record<string, unknown>), acknowledgement: rest };
  const resolved = resolution?.get(policyRef);
  const local = resolved && "localPolicyPublicId" in resolved ? resolved.localPolicyPublicId : PLACEHOLDER_POLICY_ID;
  return { ...(stage as Record<string, unknown>), acknowledgement: { ...rest, policyPublicId: local } };
}

/** D2.7 findings for phase policies: a foreign local id, or a reference that the file does not list. */
function stageAckFindings(definition: PackageDefinition, knownRefs: ReadonlySet<string>, resolution: GateResolution | null, out: TransferFinding[]): void {
  (definition.stages ?? []).forEach((stage, index) => {
    const ack = stageAck(stage);
    if (!ack) return;
    const path = `definition.stages.${index}.acknowledgement`;
    if (Object.hasOwn(ack, "policyPublicId"))
      out.push({ severity: "error", code: "STAGE_ACK_POLICY_ID_FOREIGN", path: `${path}.policyPublicId`, message: phaseIssueText(index, stage, "the policy must be named by a reference in the file, not by an id from another installation. Export the workflow again.") });
    if (!Object.hasOwn(ack, "policyRef")) return;
    const ref = ack.policyRef;
    if (typeof ref !== "string" || !POLICY_REF.test(ref) || !knownRefs.has(ref))
      out.push({ severity: "error", code: "STAGE_ACK_REFERENCE_UNKNOWN", path: `${path}.policyRef`, message: phaseIssueText(index, stage, "it points to a policy that is not listed in the file.") });
    else if (resolution && (!resolution.has(ref) || "removeGates" in (resolution.get(ref) ?? {})))
      out.push({ severity: "warning", code: "STAGE_ACK_POLICY_UNRESOLVED", path: `${path}.policyRef`, message: phaseIssueText(index, stage, "choose a local policy for this phase in the designer before publishing.") });
  });
}

/**
 * Installation-local phase targets do not travel: file-sync connection ids and managed webhook subscriptions are
 * cleared on import (the administrator picks local ones); canonical production targets (`production:P101`) are kept.
 */
function portableStage(stage: unknown): unknown {
  if (!stage || typeof stage !== "object" || Array.isArray(stage)) return stage;
  const copy = { ...(stage as Record<string, unknown>) };
  if (copy.fileSync && typeof copy.fileSync === "object") copy.fileSync = { ...DEFAULT_STAGE_FILE_SYNC };
  const actions = copy.stageActions;
  if (actions && typeof actions === "object" && !Array.isArray(actions)) {
    const { webhookTargetKey, ...other } = actions as Record<string, unknown>;
    copy.stageActions = typeof webhookTargetKey === "string" && webhookTargetKey.startsWith("production:") ? { ...other, webhookTargetKey } : other;
  }
  return copy;
}

/** Warnings for phase targets that `portableStage` clears. */
function stageTargetFindings(definition: PackageDefinition, out: TransferFinding[]): void {
  (definition.stages ?? []).forEach((stage, index) => {
    if (!stage || typeof stage !== "object") return;
    const record = stage as { fileSync?: Record<string, unknown>; stageActions?: { webhookTargetKey?: unknown } };
    if (record.fileSync && Object.values(record.fileSync).some(Boolean))
      out.push({ severity: "warning", code: "STAGE_FILE_SYNC_CLEARED", path: `definition.stages.${index}.fileSync`, message: phaseIssueText(index, stage, "file sync targets belong to the source installation and are cleared. Choose local ones before publishing.") });
    const target = record.stageActions?.webhookTargetKey;
    if (typeof target === "string" && !target.startsWith("production:"))
      out.push({ severity: "warning", code: "STAGE_WEBHOOK_CLEARED", path: `definition.stages.${index}.stageActions.webhookTargetKey`, message: phaseIssueText(index, stage, "the webhook subscription belongs to the source installation and is cleared.") });
  });
}

/** Findings for one workflow: markup, unknown references, the designer validator and the publishing schema. */
export function workflowFindings(workflow: PackageWorkflow, knownRefs: ReadonlySet<string>, resolution: GateResolution | null, rulesEnabled: boolean): TransferFinding[] {
  const findings: TransferFinding[] = [];
  const name = workflow.name.trim();
  if (!name || name.length > 120) findings.push({ severity: "error", code: "NAME_INVALID", path: "name", message: "Give the workflow a name of 1 to 120 characters." });
  markupFindings(workflow.name, "name", findings);
  if (workflow.description !== null) markupFindings(workflow.description, "description", findings);
  markupFindings(workflow.definition, "definition", findings);
  (workflow.definition.acceptanceGates ?? []).forEach((gate, index) => {
    if (!knownRefs.has(gate.policyRef))
      findings.push({ severity: "error", code: "GATE_REFERENCE_UNKNOWN", path: `definition.acceptanceGates.${index}.policyRef`, message: `Acceptance gate ${index + 1} points to a policy that is not listed in the file.` });
  });
  stageTargetFindings(workflow.definition, findings);
  stageAckFindings(workflow.definition, knownRefs, resolution, findings);
  const draft = toDraftDefinition(workflow.definition, resolution);
  const issues: WorkflowIssue[] = validateDraft(draft);
  for (const issue of issues) {
    const path = issue.path ? `definition.${issue.path}` : "definition";
    if (issue.code === "TEXT_MARKUP" && findings.some((f) => f.code === "TEXT_MARKUP" && f.path === path)) continue;
    findings.push({ severity: issue.severity, code: issue.code, path, message: issue.message });
  }
  if (!hasErrors(issues)) {
    const strict = workflowDefinitionSchema.safeParse(toPublishable(draft));
    if (!strict.success)
      for (const issue of strict.error.issues.slice(0, 10))
        findings.push({ severity: "error", code: "DEFINITION_INVALID", path: `definition.${issue.path.join(".")}`.replace(/\.$/, ""), message: "This part of the workflow does not meet the publishing rules." });
    else if (usesWorkflowRules(strict.data) && !rulesEnabled)
      findings.push({ severity: "warning", code: "RULES_DISABLED", path: "definition", message: "Phases and requirements are switched off here. The draft can be imported but not published until they are turned on." });
  }
  return findings;
}

export interface PackageAnalysis {
  blocking: TransferBlocking[];
  /** Every distinct valid key; duplicates and invalid keys are blocking. */
  keys: string[];
  refs: ReadonlySet<string>;
  usedBy: ReadonlyMap<string, string[]>;
}

export function analysePackage(parsed: ParsedPackage): PackageAnalysis {
  const { pkg } = parsed;
  const blocking: TransferBlocking[] = [];
  if (!parsed.digestMatches)
    blocking.push({ code: "DIGEST_MISMATCH", message: "The file was changed or damaged after it was exported, so it cannot be imported. Export it again from the source installation." });
  if (pkg.workflows.length === 0) blocking.push({ code: "NO_WORKFLOWS", message: "The file contains no workflows." });
  if (pkg.workflows.length > TRANSFER_MAX_WORKFLOWS)
    blocking.push({ code: "TOO_MANY_WORKFLOWS", message: `The file contains ${pkg.workflows.length} workflows. At most ${TRANSFER_MAX_WORKFLOWS} can be imported at once.` });
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const workflow of pkg.workflows) {
    if (!WORKFLOW_KEY.test(workflow.key)) {
      blocking.push({ code: "WORKFLOW_KEY_INVALID", message: "A workflow in the file has a key that is not allowed (lowercase letters, digits and underscores, 2 to 48 characters)." });
      continue;
    }
    if (seen.has(workflow.key)) duplicates.add(workflow.key);
    seen.add(workflow.key);
  }
  if (duplicates.size) blocking.push({ code: "DUPLICATE_WORKFLOW_KEY", message: `The file contains the same workflow key more than once: ${[...duplicates].slice(0, 5).join(", ")}.` });
  const refs = new Set<string>();
  let duplicateRef = false;
  for (const policy of pkg.references.policies) {
    if (refs.has(policy.ref)) duplicateRef = true;
    refs.add(policy.ref);
  }
  if (duplicateRef) blocking.push({ code: "DUPLICATE_REFERENCE", message: "The file lists the same policy reference more than once." });
  const usedBy = new Map<string, string[]>();
  const use = (ref: string, key: string) => {
    const list = usedBy.get(ref) ?? [];
    if (!list.includes(key)) list.push(key);
    usedBy.set(ref, list);
  };
  for (const workflow of pkg.workflows) {
    for (const gate of workflow.definition.acceptanceGates ?? []) use(gate.policyRef, workflow.key);
    // D2.7: a phase policy is a use of its reference too (mapped, or explicitly left for the designer).
    for (const stage of workflow.definition.stages ?? []) {
      const ref = stagePolicyRef(stage);
      if (ref !== null && POLICY_REF.test(ref)) use(ref, workflow.key);
    }
  }
  return { blocking, keys: [...seen], refs, usedBy };
}

/** Unique key for "Create as new workflow": the key itself when free, else `<key>_2`, `<key>_3`, … (≤ 48 chars). */
export function uniqueKey(base: string, taken: (key: string) => boolean): string {
  if (!taken(base)) return base;
  for (let n = 2; n < 1000; n += 1) {
    const suffix = `_${n}`;
    const candidate = `${base.slice(0, 48 - suffix.length)}${suffix}`;
    if (!taken(candidate)) return candidate;
  }
  throw validation("WORKFLOW_KEY_EXHAUSTED", "No free key could be found for this workflow. Rename existing workflows first.");
}

/** Audit attribute strings are limited (charset, 128 chars): untrusted text is reduced to that, never rejected. */
export function auditSafe(text: string): string {
  const cleaned = text.replace(/[^A-Za-z0-9 _.,:;/#()+=*~-]/g, "_");
  return cleaned.length > 128 ? `${cleaned.slice(0, 127)}~` : cleaned;
}

export function exportFileName(at: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `readypackets-workflows-${at.getUTCFullYear()}${p(at.getUTCMonth() + 1)}${p(at.getUTCDate())}-${p(at.getUTCHours())}${p(at.getUTCMinutes())}.json`;
}
