/**
 * Increment 03 — order workflow designer: draft shapes, canvas layout and validation with precise messages.
 *
 * A DRAFT may be incomplete (blank keys, no transitions yet) so the wizard and canvas can save work in progress.
 * Its storage shape is bounded (sizes, enums, string lengths) but not semantically validated. `validateDraft`
 * produces every issue at once, each with a path the client maps to a field and a plain-language message.
 * Publishing requires zero issues of severity "error" and then parses with the strict `workflowDefinitionSchema`.
 * Data only: no code, scripts, expressions or URLs.
 */
import { z } from "zod";
import { validation } from "../../core/errors.js";
import { fallbackStatusCatalogLookup, orderStatusColorSchema, type OrderStatusCategory } from "../../../shared/orderStatusCatalog.js";
import {
  deriveStages,
  findDisabledGatedStages,
  MAX_STAGES,
  phaseIssueText,
  stageAutoAcceptIssues,
  stageCustomerSubmits,
  validateDisabledStages,
  validateStages,
  WORKFLOW_MARKUP_MESSAGE,
  WORKFLOW_MARKUP_RE,
  workflowStagesSchema,
} from "../../../shared/workflowStages.js";
import { DEFAULT_ORDER_FILE_FOLDER_TEMPLATE, isOrderFileFolderTemplate } from "../../../shared/orderFileFolder.js";
import { ORDER_FOLDER_SEGMENTS_MAX } from "../../../shared/orderFolderPlan.js";
import { phaseName, stageIssueMessage } from "./stageIssueText.js";
import {
  ACK_BODY_MAX,
  ACK_SOURCES,
  CAPTURE_MODES,
  DOCUMENT_RESPONSE_MODES,
  DOCUMENT_TASK_KEY_MAX,
  MAX_DOCUMENT_TASKS,
  MAX_RECORD_MINUTES,
  documentReplySlotKey,
  FOLDER_TEMPLATE_MAX,
  GATE_SIGNATURE_MODES,
  MAX_ACCEPTANCE_GATES,
  ACK_SIDES,
  MAX_ACKNOWLEDGEMENTS,
  MAX_PHASES,
  MAX_SLOT_COUNT,
  MAX_UPLOAD_SLOTS,
  STATE_KINDS,
  STATE_TONES,
  UPLOAD_KINDS,
  WORKFLOW_ACTORS,
  workflowDefinitionSchema,
  type WorkflowDefinition,
} from "./workflowTypes.js";

export const MAX_STATES = 30;
export const MAX_TRANSITIONS = 200;
const KEY_PATTERN = /^[a-z][a-z0-9_]*$/;

const draftText = (max: number) => z.string().max(max).transform((value) => value.normalize("NFC"));

export const draftUploadSchema = z.strictObject({
  key: draftText(48),
  label: draftText(60),
  hint: draftText(200).optional(),
  kind: z.enum(UPLOAD_KINDS),
  minCount: z.number().int().min(0).max(MAX_SLOT_COUNT),
  maxCount: z.number().int().min(0).max(MAX_SLOT_COUNT),
  allowedTypes: z.array(z.string().max(10)).max(20),
  uploadedBy: z.array(z.enum(WORKFLOW_ACTORS)).max(4),
  storageFolder: draftText(FOLDER_TEMPLATE_MAX).optional(),
  /** Increment 06 (D8): record task options (audio only). */
  capture: z.enum(CAPTURE_MODES).optional(),
  maxMinutes: z.number().int().min(0).max(MAX_RECORD_MINUTES).optional(),
});

/** Increment 06 (D8): respond_document task draft. */
export const draftDocumentTaskSchema = z.strictObject({
  key: draftText(48),
  label: draftText(60),
  hint: draftText(200).optional(),
  responseModes: z.array(z.enum(DOCUMENT_RESPONSE_MODES)).max(3),
  required: z.boolean(),
  allowedTypes: z.array(z.string().max(10)).max(20),
});

export const draftGateSchema = z.strictObject({
  key: draftText(48),
  policyPublicId: z.string().max(26),
  point: z.union([z.literal("order_start"), z.strictObject({ stepKey: draftText(48) })]),
  signatureMode: z.enum(GATE_SIGNATURE_MODES),
  askAgainOnNewVersion: z.boolean(),
});

export const draftAcknowledgementSchema = z.strictObject({
  key: draftText(48),
  title: draftText(120),
  body: draftText(ACK_BODY_MAX),
  acceptedBy: z.enum(ACK_SIDES),
  requireTypedName: z.boolean(),
  source: z.enum(ACK_SOURCES).optional(),
});

export const draftStateSchema = z.strictObject({
  key: draftText(48),
  label: draftText(60),
  customerLabel: draftText(60),
  kind: z.enum(STATE_KINDS),
  tone: z.enum(STATE_TONES),
  /** Increment 10 (D1): null / absent = "Automatic" (catalogue colour, else from the tone). */
  color: orderStatusColorSchema.nullable().optional(),
  phase: draftText(48).optional(),
  requirements: z
    .strictObject({
      uploads: z.array(draftUploadSchema).max(MAX_UPLOAD_SLOTS),
      acknowledgements: z.array(draftAcknowledgementSchema).max(MAX_ACKNOWLEDGEMENTS),
      documents: z.array(draftDocumentTaskSchema).max(MAX_DOCUMENT_TASKS).optional(),
    })
    .optional(),
});

export const draftTransitionSchema = z.strictObject({
  from: draftText(48),
  to: draftText(48),
  allowedBy: z.array(z.enum(WORKFLOW_ACTORS)).max(4),
  notifyCustomer: z.boolean(),
  requiresNote: z.boolean(),
  actionLabel: draftText(60).optional(),
});

export const draftDefinitionSchema = z.strictObject({
  states: z.array(draftStateSchema).max(MAX_STATES),
  transitions: z.array(draftTransitionSchema).max(MAX_TRANSITIONS),
  phases: z.array(z.strictObject({ key: draftText(48), label: draftText(60) })).max(MAX_PHASES).optional(),
  acceptanceGates: z.array(draftGateSchema).max(MAX_ACCEPTANCE_GATES).optional(),
  storageFolder: draftText(FOLDER_TEMPLATE_MAX).optional(),
  /** Increment 07 (D1): format-3 phases. Drafts may hold unfinished phases; validateDraft reports them by path. */
  stages: z.array(z.unknown()).max(MAX_STAGES).optional(),
});
export type WorkflowDraftDefinition = z.output<typeof draftDefinitionSchema>;

const coordinate = z.number().int().min(-10_000).max(10_000);
export const layoutSchema = z.strictObject({
  nodes: z.array(z.strictObject({ key: z.string().max(48), x: coordinate, y: coordinate })).max(MAX_STATES),
});
export type WorkflowLayout = z.output<typeof layoutSchema>;

export type IssueSeverity = "error" | "warning";
export interface WorkflowIssue {
  severity: IssueSeverity;
  /** Stable machine code (UPPER_SNAKE). */
  code: string;
  /** Field path the client maps to an input, e.g. `states.2.key`, `transitions.0.allowedBy`, or `` (whole workflow). */
  path: string;
  message: string;
}

export const BLANK_DRAFT: WorkflowDraftDefinition = {
  states: [
    { key: "submitted", label: "Submitted", customerLabel: "Submitted", kind: "initial", tone: "info" },
    { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal", tone: "success" },
  ],
  transitions: [],
};

function stateName(state: { key: string; label: string }, index: number): string {
  const label = state.label.trim();
  return label ? `Status ${index + 1} (“${label}”)` : `Status ${index + 1}`;
}

export interface StageKeyLineageContext {
  /** All stage keys ever published across any version of this workflow. */
  historicalKeys: ReadonlySet<string>;
  /**
   * Stage keys still live in the lineage of this edit or import (e.g. `baseVersionKeys ∪ restoredFromVersionKeys`
   * for drafts, or `latestPublishedKeys` for imports onto an existing workflow).
   * A key in `historicalKeys` absent from `allowedLineageKeys` is retired and may not be reused.
   */
  allowedLineageKeys: ReadonlySet<string>;
}

/**
 * Increment 27 (§6.1 / §6.2 / §11.2, STAGE_KEY_RETIRED_REUSE):
 * Pure lineage checker: refuses reusing any stage key that appeared in an earlier published version of the
 * same workflow and is absent from `allowedLineageKeys`.
 */
export function validateStageKeyLineage(
  definition: Pick<WorkflowDraftDefinition, "stages">,
  lineage: StageKeyLineageContext,
): WorkflowIssue[] {
  if (!definition.stages?.length || lineage.historicalKeys.size === 0) return [];
  const issues: WorkflowIssue[] = [];
  definition.stages.forEach((raw, index) => {
    if (!raw || typeof raw !== "object" || typeof (raw as { key?: unknown }).key !== "string") return;
    const key = (raw as { key: string }).key.trim();
    if (!key) return;
    if (lineage.historicalKeys.has(key) && !lineage.allowedLineageKeys.has(key)) {
      issues.push({
        severity: "error",
        code: "STAGE_KEY_RETIRED_REUSE",
        path: `stages.${index}.key`,
        // LD-27-17 (lead's ruling): the server names the phase, same shape as the S27-2 sentences; key still named.
        message: `${phaseName(index, raw)}: Phase key “${key}” was used in an earlier published version of this workflow and retired. Restore that version or choose a new key.`,
      });
    }
  });
  return issues;
}

/** Increment 27 (N-27an): maximum retired stage keys returned on `drafts.get` / `drafts.save` for client key generators. */
export const MAX_RETIRED_STAGE_KEYS = 200;

/**
 * Increment 27 (N-27an): sorted, capped list of retired stage keys (historical minus allowed lineage)
 * so Studio "Add phase" / "Clone phase" key generators avoid retired keys the admin never typed.
 */
export function retiredStageKeysFromLineage(
  lineage?: StageKeyLineageContext,
  cap = MAX_RETIRED_STAGE_KEYS,
): string[] {
  if (!lineage || lineage.historicalKeys.size === 0) return [];
  const retired: string[] = [];
  for (const key of lineage.historicalKeys) {
    if (!lineage.allowedLineageKeys.has(key)) retired.push(key);
  }
  retired.sort();
  return retired.length > cap ? retired.slice(0, cap) : retired;
}

/**
 * Increment 27 (H-27a.3, N-27r): returns sorted, deduplicated keys of disabled phases that carry a payment
 * trigger, policy acknowledgement, staff review gate, or definition-level `acceptanceGates` entry whose
 * `point.stepKey` belongs to that disabled phase's `statusKeys`. Delegates directly to `shared/workflowStages.ts`'s
 * `findDisabledGatedStages`. Lenient (returns `[]` on parse failure) for non-publish inspection callers.
 */
export function disabledGatedStageKeys(
  definition: Pick<WorkflowDraftDefinition, "stages" | "acceptanceGates">,
): string[] {
  if (!definition.stages?.length) return [];
  const parsed = workflowStagesSchema.safeParse(definition.stages);
  if (!parsed.success) return [];
  const found = findDisabledGatedStages({
    stages: parsed.data,
    acceptanceGates: definition.acceptanceGates,
  });
  return [...new Set(found.map((info) => info.key))].sort();
}

/**
 * Increment 27 (L-27ap): fail-closed variant for `publishDraft`. If `definition.stages` fails
 * `workflowStagesSchema.safeParse`, throws a `VALIDATION` error instead of returning `[]` so a
 * malformed stage definition can never bypass the disabled-gate acknowledgement check on publish.
 */
export function disabledGatedStageKeysForPublish(
  definition: Pick<WorkflowDraftDefinition, "stages" | "acceptanceGates">,
): string[] {
  if (!definition.stages?.length) return [];
  const parsed = workflowStagesSchema.safeParse(definition.stages);
  if (!parsed.success) {
    throw validation(
      "WORKFLOW_DRAFT_INVALID",
      "The workflow's phases could not be read. Fix the problems listed before publishing.",
    );
  }
  const found = findDisabledGatedStages({
    stages: parsed.data,
    acceptanceGates: definition.acceptanceGates,
  });
  return [...new Set(found.map((info) => info.key))].sort();
}

export interface ValidateDraftOptions {
  /** Optional status key -> category map from the live status catalogue so custom `done` / `canceled` statuses are caught too. */
  statusCategories?: ReadonlyMap<string, OrderStatusCategory>;
  /** Increment 27: optional stage-key lineage context for this workflow (retired keys cannot be reused). */
  stageKeyLineage?: StageKeyLineageContext;
  /** True when the production webhooks feature flag (`integrations.production`) is enabled. */
  productionEnabled?: boolean;
}

/** Every issue, in a stable order (states, then transitions, then whole-workflow checks). Pure. */
export function validateDraft(definition: WorkflowDraftDefinition, options?: ValidateDraftOptions): WorkflowIssue[] {
  const issues: WorkflowIssue[] = [];
  const error = (code: string, path: string, message: string) => issues.push({ severity: "error", code, path, message });
  const warn = (code: string, path: string, message: string) => issues.push({ severity: "warning", code, path, message });
  const { states, transitions } = definition;

  const firstIndexByKey = new Map<string, number>();
  states.forEach((state, index) => {
    const name = stateName(state, index);
    const key = state.key.trim();
    if (!key) error("STATE_KEY_REQUIRED", `states.${index}.key`, `${name} needs a key.`);
    else if (key.length < 2) error("STATE_KEY_TOO_SHORT", `states.${index}.key`, `${name}: the key must be at least 2 characters.`);
    else if (!KEY_PATTERN.test(key))
      error("STATE_KEY_FORMAT", `states.${index}.key`, `${name}: the key “${key}” must start with a lowercase letter and use only lowercase letters, digits and underscores.`);
    else if (firstIndexByKey.has(key))
      error("STATE_KEY_DUPLICATE", `states.${index}.key`, `${name}: the key “${key}” is already used by status ${firstIndexByKey.get(key)! + 1}.`);
    else firstIndexByKey.set(key, index);
    if (!state.label.trim()) error("STATE_LABEL_REQUIRED", `states.${index}.label`, `${name} needs a staff label.`);
    else if (WORKFLOW_MARKUP_RE.test(state.label)) error("TEXT_MARKUP", `states.${index}.label`, `${name}: ${WORKFLOW_MARKUP_MESSAGE}`);
    if (!state.customerLabel.trim()) error("STATE_CUSTOMER_LABEL_REQUIRED", `states.${index}.customerLabel`, `${name} needs a label for customers.`);
    else if (WORKFLOW_MARKUP_RE.test(state.customerLabel)) error("TEXT_MARKUP", `states.${index}.customerLabel`, `${name}: ${WORKFLOW_MARKUP_MESSAGE}`);
  });

  if (states.length < 2) error("TOO_FEW_STATES", "states", "Add at least two statuses: one where orders start and one where they finish.");
  const initial = states.map((state, index) => ({ state, index })).filter(({ state }) => state.kind === "initial");
  if (initial.length === 0) error("INITIAL_REQUIRED", "states", "Mark exactly one status as the starting status (kind “initial”).");
  if (initial.length > 1)
    error("INITIAL_MULTIPLE", "states", `Only one status can be the starting status; ${initial.map(({ state, index }) => stateName(state, index)).join(", ")} are all marked initial.`);
  if (initial.length === 1) {
    const startKey = initial[0]!.state.key.trim();
    if (startKey) {
      const startCategory = options?.statusCategories?.get(startKey) ?? fallbackStatusCatalogLookup(startKey).category;
      if (startCategory === "canceled" || startKey.toLowerCase().includes("cancel")) {
        error(
          "INITIAL_CANCELED",
          `states.${initial[0]!.index}`,
          `${stateName(initial[0]!.state, initial[0]!.index)}: a cancelled status cannot be the starting status. Choose a non-final, non-cancelled status where new orders begin.`,
        );
      } else if (startCategory === "done") {
        error(
          "INITIAL_TERMINAL",
          `states.${initial[0]!.index}`,
          `${stateName(initial[0]!.state, initial[0]!.index)}: a completed (final) status cannot be the starting status. Choose a non-final, non-cancelled status where new orders begin.`,
        );
      }
    }
  }
  if (states.length >= 2 && !states.some((state) => state.kind === "terminal"))
    error("TERMINAL_REQUIRED", "states", "Mark at least one status as final (kind “terminal”) so orders can finish.");

  const known = (key: string) => firstIndexByKey.has(key.trim());
  const labelOf = (key: string) => {
    const index = firstIndexByKey.get(key.trim());
    return index === undefined ? `“${key}”` : `“${states[index]!.label.trim() || key}”`;
  };
  const pairs = new Map<string, number>();
  transitions.forEach((transition, index) => {
    const name = `Transition ${index + 1}${known(transition.from) && known(transition.to) ? ` (${labelOf(transition.from)} → ${labelOf(transition.to)})` : ""}`;
    if (!transition.from.trim()) error("TRANSITION_FROM_REQUIRED", `transitions.${index}.from`, `${name}: choose the status it starts from.`);
    else if (!known(transition.from)) error("TRANSITION_FROM_UNKNOWN", `transitions.${index}.from`, `${name}: the status “${transition.from}” does not exist.`);
    if (!transition.to.trim()) error("TRANSITION_TO_REQUIRED", `transitions.${index}.to`, `${name}: choose the status it moves to.`);
    else if (!known(transition.to)) error("TRANSITION_TO_UNKNOWN", `transitions.${index}.to`, `${name}: the status “${transition.to}” does not exist.`);
    if (transition.from.trim() && transition.from.trim() === transition.to.trim())
      error("TRANSITION_SELF", `transitions.${index}.to`, `${name}: a transition must move to a different status.`);
    if (transition.allowedBy.length === 0)
      error("TRANSITION_NOBODY", `transitions.${index}.allowedBy`, `${name}: choose who may make this move (customer, staff, administrator or API integration).`);
    if (new Set(transition.allowedBy).size !== transition.allowedBy.length)
      error("TRANSITION_ACTOR_DUPLICATE", `transitions.${index}.allowedBy`, `${name}: each role can be listed only once.`);
    if (transition.actionLabel !== undefined && !transition.actionLabel.trim())
      error("TRANSITION_ACTION_LABEL_EMPTY", `transitions.${index}.actionLabel`, `${name}: the button label is empty; remove it or enter text.`);
    else if (transition.actionLabel !== undefined && WORKFLOW_MARKUP_RE.test(transition.actionLabel))
      error("TEXT_MARKUP", `transitions.${index}.actionLabel`, `${name}: ${WORKFLOW_MARKUP_MESSAGE}`);
    const pair = `${transition.from.trim()}>${transition.to.trim()}`;
    if (known(transition.from) && known(transition.to)) {
      if (pairs.has(pair)) error("TRANSITION_DUPLICATE", `transitions.${index}`, `${name} duplicates transition ${pairs.get(pair)! + 1}.`);
      else pairs.set(pair, index);
      const fromState = states[firstIndexByKey.get(transition.from.trim())!]!;
      if (fromState.kind === "terminal")
        error("TRANSITION_FROM_TERMINAL", `transitions.${index}.from`, `${name}: ${labelOf(transition.from)} is a final status, so nothing can move out of it. Change its kind or remove this transition.`);
    }
  });
  if (states.length >= 2 && transitions.length === 0) error("TRANSITIONS_REQUIRED", "transitions", "Add at least one transition so orders can move between statuses.");

  // Graph checks only when the structure is otherwise sound enough to be meaningful.
  if (initial.length === 1 && firstIndexByKey.size > 0) {
    const outgoing = new Map<string, string[]>();
    for (const transition of transitions) {
      if (!known(transition.from) || !known(transition.to)) continue;
      const from = transition.from.trim();
      outgoing.set(from, [...(outgoing.get(from) ?? []), transition.to.trim()]);
    }
    const start = initial[0]!.state.key.trim();
    const reached = new Set<string>(firstIndexByKey.has(start) ? [start] : []);
    const queue = [...reached];
    while (queue.length) {
      for (const next of outgoing.get(queue.shift()!) ?? []) {
        if (reached.has(next)) continue;
        reached.add(next);
        queue.push(next);
      }
    }
    states.forEach((state, index) => {
      const key = state.key.trim();
      if (firstIndexByKey.get(key) !== index) return;
      if (state.kind !== "terminal" && !(outgoing.get(key)?.length))
        error("STATE_DEAD_END", `states.${index}`, `${stateName(state, index)} has no way out. Add a transition from it, or mark it as final.`);
      if (transitions.length > 0 && !reached.has(key))
        warn("STATE_UNREACHABLE", `states.${index}`, `${stateName(state, index)} cannot be reached from the starting status. Orders will never enter it.`);
    });
    if (transitions.length > 0 && ![...reached].some((key) => states[firstIndexByKey.get(key)!]!.kind === "terminal"))
      error("NO_PATH_TO_FINISH", "transitions", "No final status can be reached from the starting status, so orders could never finish.");
    if (transitions.length > 0 && !transitions.some((transition) => transition.notifyCustomer))
      warn("NO_CUSTOMER_NOTICE", "transitions", "No transition notifies the customer. Customers will only see changes when they open the order.");
  }
  validateRules(definition, firstIndexByKey, error, warn);
  validateDraftStages(definition, firstIndexByKey, error, warn, options?.productionEnabled === true);
  if (options?.stageKeyLineage) {
    for (const issue of validateStageKeyLineage(definition, options.stageKeyLineage)) {
      issues.push(issue);
    }
  }
  return issues;
}

type Report = (code: string, path: string, message: string) => void;

/** Increment 04: phases and per-status requirements. */
function validateRules(definition: WorkflowDraftDefinition, stateIndex: Map<string, number>, error: Report, warn: Report): void {
  const phases = definition.phases ?? [];
  const phaseIndex = new Map<string, number>();
  phases.forEach((phase, index) => {
    const key = phase.key.trim();
    const name = `Phase ${index + 1}${phase.label.trim() ? ` (“${phase.label.trim()}”)` : ""}`;
    if (!key) error("PHASE_KEY_REQUIRED", `phases.${index}.key`, `${name} needs a key.`);
    else if (key.length < 2 || !KEY_PATTERN.test(key))
      error("PHASE_KEY_FORMAT", `phases.${index}.key`, `${name}: the key must be at least 2 characters, start with a lowercase letter and use only lowercase letters, digits and underscores.`);
    else if (phaseIndex.has(key)) error("PHASE_KEY_DUPLICATE", `phases.${index}.key`, `${name}: the key “${key}” is already used by phase ${phaseIndex.get(key)! + 1}.`);
    else phaseIndex.set(key, index);
    if (!phase.label.trim()) error("PHASE_LABEL_REQUIRED", `phases.${index}.label`, `${name} needs a label.`);
    else if (WORKFLOW_MARKUP_RE.test(phase.label)) error("TEXT_MARKUP", `phases.${index}.label`, `${name}: ${WORKFLOW_MARKUP_MESSAGE}`);
  });
  const used = new Set<string>();
  definition.states.forEach((state, index) => {
    const name = stateName(state, index);
    const phase = state.phase?.trim();
    if (phase) {
      if (!phaseIndex.has(phase)) error("STATE_PHASE_UNKNOWN", `states.${index}.phase`, `${name}: the phase “${phase}” does not exist.`);
      else used.add(phase);
    } else if (phases.length > 0) warn("STATE_PHASE_MISSING", `states.${index}.phase`, `${name} is not in any phase, so leaving it never locks anything.`);
    const req = state.requirements;
    if (!req) return;
    const slotKeys = new Map<string, number>();
    req.uploads.forEach((slot, slotIndex) => {
      const path = `states.${index}.requirements.uploads.${slotIndex}`;
      const slotName = `${name}, upload ${slotIndex + 1}${slot.label.trim() ? ` (“${slot.label.trim()}”)` : ""}`;
      const key = slot.key.trim();
      if (!key || key.length < 2 || !KEY_PATTERN.test(key))
        error("UPLOAD_KEY_FORMAT", `${path}.key`, `${slotName}: the key must be at least 2 characters, start with a lowercase letter and use only lowercase letters, digits and underscores.`);
      else if (slotKeys.has(key)) error("UPLOAD_KEY_DUPLICATE", `${path}.key`, `${slotName}: the key “${key}” is already used by upload ${slotKeys.get(key)! + 1}.`);
      else slotKeys.set(key, slotIndex);
      if (!slot.label.trim()) error("UPLOAD_LABEL_REQUIRED", `${path}.label`, `${slotName} needs a label.`);
      else if (WORKFLOW_MARKUP_RE.test(slot.label)) error("TEXT_MARKUP", `${path}.label`, `${slotName}: ${WORKFLOW_MARKUP_MESSAGE}`);
      if (slot.maxCount < 1) error("UPLOAD_MAX_TOO_LOW", `${path}.maxCount`, `${slotName}: allow at least one file.`);
      if (slot.minCount > slot.maxCount) error("UPLOAD_MIN_ABOVE_MAX", `${path}.minCount`, `${slotName}: the minimum (${slot.minCount}) is more than the maximum (${slot.maxCount}).`);
      if (slot.uploadedBy.length === 0) error("UPLOAD_NOBODY", `${path}.uploadedBy`, `${slotName}: choose who may upload (customer, staff or administrator).`);
      if (new Set(slot.uploadedBy).size !== slot.uploadedBy.length) error("UPLOAD_ACTOR_DUPLICATE", `${path}.uploadedBy`, `${slotName}: each role can be listed only once.`);
      const bad = slot.allowedTypes.find((type) => !/^[a-z0-9]{1,10}$/.test(type));
      if (bad !== undefined) error("UPLOAD_TYPE_FORMAT", `${path}.allowedTypes`, `${slotName}: “${bad}” is not a file extension. Use lowercase letters and digits without a dot, e.g. pdf.`);
      if (new Set(slot.allowedTypes).size !== slot.allowedTypes.length) error("UPLOAD_TYPE_DUPLICATE", `${path}.allowedTypes`, `${slotName}: each file type can be listed only once.`);
      if (slot.hint !== undefined && /<\s*[a-z!/?]/i.test(slot.hint)) error("UPLOAD_HINT_MARKUP", `${path}.hint`, `${slotName}: use plain text without markup.`);
      if (slot.storageFolder?.trim() && !isOrderFileFolderTemplate(slot.storageFolder.trim()))
        error("UPLOAD_FOLDER_INVALID", `${path}.storageFolder`, `${slotName}: ${FOLDER_RULE}`);
      else if (slot.storageFolder?.trim() && !slot.storageFolder.includes("{order_ref}"))
        warn("WORKFLOW_FOLDER_SHARED", `${path}.storageFolder`, `${slotName}: ${FOLDER_SHARED}`);
      if (slot.kind !== "audio" && (slot.capture !== undefined || slot.maxMinutes !== undefined))
        error("RECORD_NOT_AUDIO", `${path}.capture`, `${slotName}: recording options apply to audio tasks only. Change the kind to audio or remove them.`);
      if (slot.maxMinutes !== undefined && (slot.maxMinutes < 1 || slot.maxMinutes > MAX_RECORD_MINUTES))
        error("RECORD_MINUTES_RANGE", `${path}.maxMinutes`, `${slotName}: the longest recording must be 1 to ${MAX_RECORD_MINUTES} minutes.`);
    });
    const ackKeys = new Map<string, number>();
    req.acknowledgements.forEach((ack, ackIndex) => {
      const path = `states.${index}.requirements.acknowledgements.${ackIndex}`;
      const ackName = `${name}, acknowledgement ${ackIndex + 1}${ack.title.trim() ? ` (“${ack.title.trim()}”)` : ""}`;
      const key = ack.key.trim();
      if (!key || key.length < 2 || !KEY_PATTERN.test(key))
        error("ACK_KEY_FORMAT", `${path}.key`, `${ackName}: the key must be at least 2 characters, start with a lowercase letter and use only lowercase letters, digits and underscores.`);
      else if (ackKeys.has(key)) error("ACK_KEY_DUPLICATE", `${path}.key`, `${ackName}: the key “${key}” is already used by acknowledgement ${ackKeys.get(key)! + 1}.`);
      else ackKeys.set(key, ackIndex);
      if (!ack.title.trim()) error("ACK_TITLE_REQUIRED", `${path}.title`, `${ackName} needs a title.`);
      if (!ack.body.trim()) error("ACK_BODY_REQUIRED", `${path}.body`, `${ackName} needs the text people must read and accept.`);
      if (/<\s*[a-z!/?]/i.test(ack.title) || /<\s*[a-z!/?]/i.test(ack.body)) error("ACK_MARKUP", `${path}.body`, `${ackName}: use plain text without markup.`);
      if (ack.source === "order_note" && ack.acceptedBy !== "customer")
        error("ACK_NOTE_SIDE", `${path}.acceptedBy`, `${ackName}: a note written per order is acknowledged by the customer.`);
    });
    const taskKeys = new Set<string>([...slotKeys.keys(), ...ackKeys.keys()]);
    (req.documents ?? []).forEach((doc, docIndex) => {
      const path = `states.${index}.requirements.documents.${docIndex}`;
      const docName = `${name}, document ${docIndex + 1}${doc.label.trim() ? ` (“${doc.label.trim()}”)` : ""}`;
      const key = doc.key.trim();
      if (!key || key.length < 2 || key.length > DOCUMENT_TASK_KEY_MAX || !KEY_PATTERN.test(key))
        error("DOC_KEY_FORMAT", `${path}.key`, `${docName}: the key must be 2 to ${DOCUMENT_TASK_KEY_MAX} characters, start with a lowercase letter and use only lowercase letters, digits and underscores.`);
      else if (taskKeys.has(key) || taskKeys.has(documentReplySlotKey(key)))
        error("DOC_KEY_DUPLICATE", `${path}.key`, `${docName}: the key “${key}” (or “${documentReplySlotKey(key)}”) is already used by another task in this status.`);
      else {
        taskKeys.add(key);
        taskKeys.add(documentReplySlotKey(key));
      }
      if (!doc.label.trim()) error("DOC_LABEL_REQUIRED", `${path}.label`, `${docName} needs a label.`);
      else if (WORKFLOW_MARKUP_RE.test(doc.label)) error("TEXT_MARKUP", `${path}.label`, `${docName}: ${WORKFLOW_MARKUP_MESSAGE}`);
      if (doc.responseModes.length === 0)
        error("DOC_RESPONSE_REQUIRED", `${path}.responseModes`, `${docName}: choose how the customer responds (edit in the portal, upload a reply or acknowledge).`);
      if (new Set(doc.responseModes).size !== doc.responseModes.length) error("DOC_RESPONSE_DUPLICATE", `${path}.responseModes`, `${docName}: each response can be listed only once.`);
      const bad = doc.allowedTypes.find((type) => !/^[a-z0-9]{1,10}$/.test(type));
      if (bad !== undefined) error("DOC_TYPE_FORMAT", `${path}.allowedTypes`, `${docName}: “${bad}” is not a file extension. Use lowercase letters and digits without a dot, e.g. docx.`);
      if (new Set(doc.allowedTypes).size !== doc.allowedTypes.length) error("DOC_TYPE_DUPLICATE", `${path}.allowedTypes`, `${docName}: each file type can be listed only once.`);
      if (doc.responseModes.includes("edit_in_portal") && doc.allowedTypes.length > 0 && !doc.allowedTypes.includes("docx"))
        error("DOC_EDIT_NEEDS_DOCX", `${path}.allowedTypes`, `${docName}: editing in the portal works on Word (.docx) files; add docx or remove “Edit in the portal”.`);
      if (doc.hint !== undefined && /<\s*[a-z!/?]/i.test(doc.hint)) error("DOC_HINT_MARKUP", `${path}.hint`, `${docName}: use plain text without markup.`);
    });
    if (state.kind === "terminal" && (req.uploads.some((slot) => slot.minCount > 0) || req.acknowledgements.length > 0 || (req.documents ?? []).some((doc) => doc.required)))
      warn("TERMINAL_REQUIREMENTS", `states.${index}.requirements`, `${name} is final, so its requirements never block anything.`);
  });
  phases.forEach((phase, index) => {
    const key = phase.key.trim();
    if (phaseIndex.get(key) === index && !used.has(key)) warn("PHASE_UNUSED", `phases.${index}`, `Phase “${phase.label.trim() || key}” has no statuses.`);
  });
  validateGates(definition, stateIndex, error);
  if (definition.storageFolder?.trim() && !isOrderFileFolderTemplate(definition.storageFolder.trim()))
    error("WORKFLOW_FOLDER_INVALID", "storageFolder", `Default storage folder: ${FOLDER_RULE}`);
  else {
    if (definition.storageFolder?.trim() && !definition.storageFolder.includes("{order_ref}")) warn("WORKFLOW_FOLDER_SHARED", "storageFolder", FOLDER_SHARED);
    validateRouteADepth(definition, error);
  }
}

/**
 * Increment 11 (D1): for a format-3 workflow, the default storage folder with `{phase}` replaced by the longest
 * phase Document or Audio folder must stay within 8 parts (otherwise order folders cannot be created there).
 */
function validateRouteADepth(definition: WorkflowDraftDefinition, error: Report): void {
  if (!definition.stages?.length) return;
  const parsed = workflowStagesSchema.safeParse(definition.stages);
  if (!parsed.success) return; // shape errors are reported by validateDraftStages
  const template = definition.storageFolder?.trim() || DEFAULT_ORDER_FILE_FOLDER_TEMPLATE;
  if (!template.includes("{phase}")) return;
  const base = template.split("/").length - 1;
  for (const [index, stage] of parsed.data.entries())
    for (const [kind, folder] of [["Document", stage.folders.documents], ["Audio", stage.folders.audio]] as const) {
      const parts = base + folder.split("/").length;
      if (parts > ORDER_FOLDER_SEGMENTS_MAX) {
        // N-27ca: the phase is named like every other issue (checked, capped label), never the raw staff label.
        error("WORKFLOW_FOLDER_INVALID", "storageFolder", `Default storage folder: with the ${kind} folder of ${phaseName(index, stage)} in place of {phase}, the path has ${parts} parts; use at most ${ORDER_FOLDER_SEGMENTS_MAX}. Shorten the default storage folder or that phase folder.`);
        return;
      }
    }
}

/** Increment 11 (security ruling): a route A template without {order_ref} lets orders share folders. Warning only. */
const FOLDER_SHARED = "Orders on this workflow will share folders because the path has no {order_ref}. Add {order_ref} to keep each order in its own folder.";
const FOLDER_RULE =
  "the storage folder must be a relative path of at most 8 parts and 400 characters, without “.” or “..” parts or the characters \\ % # : \" < > ? * |, using only the tokens {customer_ref}, {order_ref}, {order_name}, {phase}, {slot}, {yyyy} and {mm}.";
const POLICY_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** Part B (B6): acceptance gates. */
function validateGates(definition: WorkflowDraftDefinition, stateIndex: Map<string, number>, error: Report): void {
  const seen = new Map<string, number>();
  (definition.acceptanceGates ?? []).forEach((gate, index) => {
    const path = `acceptanceGates.${index}`;
    const name = `Acceptance gate ${index + 1}`;
    const key = gate.key.trim();
    if (!key || key.length < 2 || !KEY_PATTERN.test(key))
      error("GATE_KEY_FORMAT", `${path}.key`, `${name}: the key must be at least 2 characters, start with a lowercase letter and use only lowercase letters, digits and underscores.`);
    else if (seen.has(key)) error("GATE_KEY_DUPLICATE", `${path}.key`, `${name}: the key “${key}” is already used by gate ${seen.get(key)! + 1}.`);
    else seen.set(key, index);
    if (!POLICY_ID.test(gate.policyPublicId)) error("GATE_POLICY_REQUIRED", `${path}.policyPublicId`, `${name}: choose a policy from the policy centre.`);
    if (gate.point !== "order_start") {
      const step = gate.point.stepKey.trim();
      const at = stateIndex.get(step);
      if (!step) error("GATE_STEP_REQUIRED", `${path}.point`, `${name}: choose the status the gate protects.`);
      else if (at === undefined) error("GATE_STEP_UNKNOWN", `${path}.point`, `${name}: the status “${step}” does not exist.`);
      else if (definition.states[at]!.kind === "terminal") error("GATE_STEP_TERMINAL", `${path}.point`, `${name}: “${step}” is a final status, so nothing is submitted from it.`);
    }
  });
}

export function hasErrors(issues: WorkflowIssue[]): boolean {
  return issues.some((issue) => issue.severity === "error");
}

/** Strict conversion for publishing; call only when `validateDraft` reported no errors. */
export function toPublishable(definition: WorkflowDraftDefinition): WorkflowDefinition {
  const phases = (definition.phases ?? []).map((phase) => ({ key: phase.key.trim(), label: phase.label.trim() }));
  const gates = (definition.acceptanceGates ?? []).map((gate) => ({
    ...gate,
    key: gate.key.trim(),
    point: gate.point === "order_start" ? ("order_start" as const) : { stepKey: gate.point.stepKey.trim() },
  }));
  return workflowDefinitionSchema.parse({
    states: definition.states.map(({ phase, requirements, color, ...state }) => {
      const uploads = (requirements?.uploads ?? []).map(({ hint, storageFolder, ...slot }) => ({
        ...slot,
        key: slot.key.trim(),
        label: slot.label.trim(),
        ...(hint?.trim() ? { hint: hint.trim() } : {}),
        ...(storageFolder?.trim() ? { storageFolder: storageFolder.trim() } : {}),
      }));
      const acknowledgements = (requirements?.acknowledgements ?? []).map(({ source, ...ack }) => ({
        ...ack,
        key: ack.key.trim(),
        title: ack.title.trim(),
        body: ack.body.trim(),
        ...(source === "order_note" ? { source } : {}),
      }));
      const documents = (requirements?.documents ?? []).map(({ hint, ...doc }) => ({
        ...doc,
        key: doc.key.trim(),
        label: doc.label.trim(),
        ...(hint?.trim() ? { hint: hint.trim() } : {}),
      }));
      return {
        ...state,
        key: state.key.trim(),
        label: state.label.trim(),
        customerLabel: state.customerLabel.trim(),
        ...(color ? { color } : {}),
        ...(phase?.trim() ? { phase: phase.trim() } : {}),
        ...(uploads.length || acknowledgements.length || documents.length
          ? { requirements: { uploads, acknowledgements, ...(documents.length ? { documents } : {}) } }
          : {}),
      };
    }),
    ...(phases.length ? { phases } : {}),
    ...(gates.length ? { acceptanceGates: gates } : {}),
    ...(definition.storageFolder?.trim() ? { storageFolder: definition.storageFolder.trim() } : {}),
    ...(definition.stages?.length ? { stages: definition.stages } : {}),
    transitions: definition.transitions.map(({ actionLabel, ...transition }) => ({
      ...transition,
      from: transition.from.trim(),
      to: transition.to.trim(),
      ...(actionLabel?.trim() ? { actionLabel: actionLabel.trim() } : {}),
    })),
  });
}

/** Increment 07 (D1): format-3 phases — shape (zod, by path), then the cross-field rules of shared/workflowStages.ts. */
function validateDraftStages(
  definition: WorkflowDraftDefinition,
  statusIndex: Map<string, number>,
  error: (code: string, path: string, message: string) => void,
  warn: (code: string, path: string, message: string) => void,
  productionEnabled = false,
) {
  const raw = definition.stages;
  if (raw === undefined) return;
  if (raw.length === 0) {
    error("STAGES_EMPTY", "stages", "Add at least one phase, or remove phases to keep the classic status workflow.");
    return;
  }
  if ((definition.phases?.length ?? 0) > 0 || definition.states.some((state) => state.phase?.trim()))
    error("STAGES_WITH_PHASES", "stages", "Use either phases (new) or phase groups on statuses (classic), not both.");
  const parsed = workflowStagesSchema.safeParse(raw);
  if (!parsed.success) {
    for (const issue of parsed.error.issues.slice(0, 50)) {
      // Increment 10 (D2.1): the acknowledgement refine names its rule (e.g. STAGE_ACK_POLICY_REQUIRED).
      const named = issue.code === "custom" ? (issue.params as { code?: unknown } | undefined)?.code : undefined;
      // S27-2: a plain sentence naming the phase; never the library's own wording. Code and path unchanged.
      error(typeof named === "string" ? named : "STAGE_FIELD_INVALID", ["stages", ...issue.path].join("."), stageIssueMessage(issue, raw));
    }
    return;
  }
  // Increment 21 (R12, R12c): the same rules the published schema applies, reported by path before publish.
  const terminal = new Set(definition.states.filter((state) => state.kind === "terminal").map((state) => state.key.trim()));
  for (const issue of validateStages(parsed.data, new Set(statusIndex.keys()), terminal)) error(issue.code, issue.path.join("."), issue.message);
  const transitions = definition.transitions.map((t) => ({ from: t.from.trim(), to: t.to.trim(), allowedBy: t.allowedBy }));
  for (const issue of stageAutoAcceptIssues(parsed.data, transitions)) error(issue.code, issue.path.join("."), issue.message);
  // Increment 27 (H-27a.1, H-27a.2): disabled phases must be absent from the published status graph.
  const initialState = definition.states.find((state) => state.kind === "initial")?.key.trim() ?? null;
  for (const issue of validateDisabledStages({
    stages: parsed.data,
    transitions: transitions.map(({ from, to }) => ({ from, to })),
    initialState,
    terminalKeys: terminal,
  })) {
    error(issue.code, issue.path.join("."), issue.message);
  }
  // Review L-A: team acceptance only applies to phases the customer submits; elsewhere it has no effect.
  parsed.data.forEach((stage, index) => {
    if (WORKFLOW_MARKUP_RE.test(stage.staffLabel))
      error("TEXT_MARKUP", `stages.${index}.staffLabel`, phaseIssueText(index, stage, WORKFLOW_MARKUP_MESSAGE));
    if (WORKFLOW_MARKUP_RE.test(stage.customerLabel))
      error("TEXT_MARKUP", `stages.${index}.customerLabel`, phaseIssueText(index, stage, WORKFLOW_MARKUP_MESSAGE));
    if (stage.adminTasks.includes("review_submission") && !stageCustomerSubmits(stage))
      warn("STAGE_ACCEPTANCE_UNUSED", `stages.${index}.adminTasks`, phaseIssueText(index, stage, "team acceptance only applies to phases the customer submits, so it has no effect on this phase."));
  });
  if (
    productionEnabled &&
    !parsed.data.some((stage) => stage.disabled !== true && (stage.key === "phase_1_intake" || stage.progression === "submit_lock"))
  ) {
    warn(
      "STAGE_PRODUCTION_INTAKE_MISSING",
      "stages",
      "Production webhooks are enabled, but this workflow has no submit-and-lock intake phase: automatic Phase II (P201) webhooks will not queue, and manual Phase II (P201) dispatches will skip the intake-lock check.",
    );
  }
}

/** A published definition as an editable draft (deep copy; requiresNote made explicit). */
export function toDraft(definition: WorkflowDefinition): WorkflowDraftDefinition {
  return draftDefinitionSchema.parse(JSON.parse(JSON.stringify(definition)));
}

/**
 * Increment 07 QA: a classic definition converted to phases. Stages are derived from the phase groups (or statuses),
 * and the classic groups are removed in the same step: a draft may not use both (STAGES_WITH_PHASES).
 */
export function toPhasesDraft(definition: WorkflowDefinition): WorkflowDraftDefinition {
  const stages = deriveStages(definition);
  const { phases: _classic, ...rest } = definition;
  return toDraft({ ...rest, states: definition.states.map(({ phase: _group, ...state }) => state), stages } as WorkflowDefinition);
}

/** Drops layout entries for keys that are not states (stale positions after renames/removals). */
export function pruneLayout(layout: WorkflowLayout | null, definition: WorkflowDraftDefinition): WorkflowLayout | null {
  if (!layout) return null;
  const keys = new Set(definition.states.map((state) => state.key.trim()));
  const seen = new Set<string>();
  return { nodes: layout.nodes.filter((node) => keys.has(node.key) && !seen.has(node.key) && seen.add(node.key)) };
}
