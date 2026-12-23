/**
 * Increment 11 (D1/D2): the folders an order should have in Microsoft 365, computed from its PINNED workflow.
 * Pure (no I/O). The Orders port `getOrderFolderPlanSource` builds the unresolved source with
 * `folderPlanSourceOf(definition)`; the storage side resolves it with values it owns (references, frozen root).
 *
 * - Phases = the workflow's phases (explicit for format 3, derived for formats 1 and 2 by `deriveStages`).
 * - Phase folder per kind: format 3 = the phase's Document / Audio folder template (stage tokens, may be
 *   several segments); formats 1 and 2 = one literal segment, the phase label (legacy phase label, else the
 *   status staff label), made safe exactly like today's `{phase}` value.
 * - Route A (`order_files`): the workflow template (else the default) with `{phase}` replaced by every segment of
 *   the phase folder; slot templates with `{slot}` = slot key. Route B (managed file sync, format 3 only):
 *   the phase folders below the frozen [customer, order] root, for each destination selected in the phase.
 * - A segment that depends on the file (`{slot}` outside slot templates, `{yyyy}`, `{mm}`) and everything after it
 *   is not pre-created. At most 8 segments per path and 80 folders per destination; an invalid or over-limit
 *   entry is dropped and counted in `skippedInvalid`, never thrown.
 */
import {
  DEFAULT_ORDER_FILE_FOLDER_TEMPLATE,
  isOrderFileFolderTemplate,
  isResolvedOrderFileFolder,
  safeOrderFileFolderValue,
} from "./orderFileFolder.js";
import { ORDER_FOLDER_TEMPLATE_MAX_DEPTH, orderFolderNameIssue, orderFolderNameKey } from "./orderFolderTemplate.js";
import { DEFAULT_STAGE_FOLDERS, isStageFolderCreated, STAGE_FILE_SYNC_ROLES } from "./orderStageFileSync.js";
import { deriveStages } from "./workflowStages.js";

export const ORDER_FOLDER_KINDS = ["documents", "audio"] as const;
export type OrderFolderKind = (typeof ORDER_FOLDER_KINDS)[number];
/** At most this many folders per order and destination. */
export const ORDER_FOLDER_PLAN_MAX = 80;
/** At most this many segments in any path (the same rule as `shared/orderFileFolder.ts`). */
export const ORDER_FOLDER_SEGMENTS_MAX = 8;

/** One phase of the pinned workflow, unresolved. */
export interface OrderFolderPlanPhase {
  key: string;
  /** Staff label (formats 1/2: legacy phase label, else the status staff label). */
  label: string;
  statusKeys: string[];
  /**
   * Phase folder templates per kind. `literal: true` (formats 1/2): the single segment is the label, used
   * verbatim after `safeOrderFileFolderValue` (no tokens). `literal: false` (format 3): the stage template,
   * split on "/", with order and stage tokens.
   */
  literal: boolean;
  folders: Record<OrderFolderKind, string>;
  /** Format 3: omitted when both switches are enabled (default true); present only when false. */
  createFolders?: Partial<Record<OrderFolderKind, boolean>> | undefined;
  /** Format 3: connection public ids selected in this phase (any role), de-duplicated; [] = "Do not transfer". */
  fileSync: string[];
}

/** One upload slot with its own storage folder template (route A). */
export interface OrderFolderPlanSlot {
  statusKey: string;
  slotKey: string;
  kind: OrderFolderKind;
  template: string;
}

/** Unresolved folder plan source for one pinned workflow version. */
export interface OrderFolderPlanSource {
  format: 1 | 2 | 3;
  /** Route A template: `definition.storageFolder ?? DEFAULT_ORDER_FILE_FOLDER_TEMPLATE`. */
  template: string;
  phases: OrderFolderPlanPhase[];
  slots: OrderFolderPlanSlot[];
}

/** Values supplied by the storage side. `phase_key` is taken from each phase. */
export interface OrderFolderPlanValues {
  customer_ref: string;
  order_ref: string;
  order_name: string;
  /** Frozen managed order root (route B; also usable in format-3 phase folders on route A). */
  customer_folder: string;
  order_number: string;
  /**
   * Increment 18 (R18): the frozen managed root segments (route B). Absent ⇒ [customer_folder, order_number]
   * (legacy_name roots). For customer_id roots this is the order anchor of the workflow's storage folder.
   */
  managed_root?: readonly string[];
  /** File values: only `phaseFolderFor` uses them (copy time). Absent ⇒ the plan stops before that segment. */
  slot?: string;
  yyyy?: string;
  mm?: string;
}

export interface OrderFolderPlan {
  /** Route A: full paths (from the library root) for every active `order_files` destination. */
  orderFiles: string[][];
  /** Route A entries dropped because they were invalid or over the limit. */
  orderFilesSkippedInvalid: number;
  /** Route B: per selected destination, paths RELATIVE to the frozen [customer_folder, order_number] root. */
  managed: { connectionPublicId: string; paths: string[][]; skippedInvalid: number }[];
  /** Total entries dropped (route A + every managed destination). */
  skippedInvalid: number;
  /**
   * Increment 13 (D2): whether default (template) folders could be placed on route A. `not_applicable` = no or
   * empty template; `missing` = the route A order folder has no usable `{order_ref}` (see `routeAOrderAnchorOk`).
   * A view field: never part of the plan hash.
   */
  templateBase: "ok" | "missing" | "not_applicable";
}

/** The definition shape the plan reads (stored or compiled runtime definitions, and designer drafts). */
export interface FolderPlanDefinition {
  storageFolder?: string | undefined;
  states: readonly {
    key: string;
    label: string;
    customerLabel: string;
    kind: string;
    phase?: string | undefined;
    requirements?: { uploads?: readonly { key: string; kind: string; storageFolder?: string | undefined }[] } | undefined;
  }[];
  phases?: readonly { key: string; label: string }[] | undefined;
  stages?:
    | readonly {
        key: string;
        staffLabel: string;
        statusKeys: readonly string[];
        disabled?: boolean | undefined;
        folders?: { documents?: string | undefined; audio?: string | undefined; createDocuments?: boolean | undefined; createAudio?: boolean | undefined } | undefined;
        fileSync?: Partial<Record<(typeof STAGE_FILE_SYNC_ROLES)[number], string | null>> | undefined;
      }[]
    | undefined;
}

const TOKEN = /\{([a-z_]+)\}/gu;
const FILE_TOKENS = /\{(?:slot|yyyy|mm)\}/u;
const DATE_TOKENS = /\{(?:yyyy|mm)\}/u;

/** Builds the unresolved source (pure). Format detection matches `workflowFormatOf`. */
export function folderPlanSourceOf(definition: FolderPlanDefinition): OrderFolderPlanSource {
  const format: 1 | 2 | 3 = definition.stages?.length ? 3 : definition.phases?.length || definition.states.some((s) => s.requirements) ? 2 : 1;
  const template = definition.storageFolder?.trim() || DEFAULT_ORDER_FILE_FOLDER_TEMPLATE;
  let phases: OrderFolderPlanPhase[];
  if (format === 3) {
    phases = definition.stages!
      .filter((stage) => stage.disabled !== true)
      .map((stage) => {
      const createDocuments = isStageFolderCreated(stage.folders, "documents");
      const createAudio = isStageFolderCreated(stage.folders, "audio");
      const createFolders: Partial<Record<OrderFolderKind, boolean>> | undefined =
        !createDocuments || !createAudio
          ? { ...(!createDocuments ? { documents: false } : {}), ...(!createAudio ? { audio: false } : {}) }
          : undefined;
      return {
        key: stage.key,
        label: stage.staffLabel,
        statusKeys: [...stage.statusKeys],
        literal: false,
        folders: { documents: stage.folders?.documents ?? DEFAULT_STAGE_FOLDERS.documents, audio: stage.folders?.audio ?? DEFAULT_STAGE_FOLDERS.audio },
        ...(createFolders ? { createFolders } : {}),
        fileSync: [...new Set(STAGE_FILE_SYNC_ROLES.flatMap((role) => (stage.fileSync?.[role] ? [stage.fileSync[role]!] : [])))],
      };
    });
  } else {
    phases = deriveStages(definition).map((stage) => ({
      key: stage.key,
      label: stage.staffLabel,
      statusKeys: [...stage.statusKeys],
      literal: true,
      folders: { documents: stage.staffLabel, audio: stage.staffLabel },
      fileSync: [],
    }));
  }
  const slots: OrderFolderPlanSlot[] = [];
  for (const state of definition.states)
    for (const slot of state.requirements?.uploads ?? [])
      if (slot.storageFolder?.trim()) slots.push({ statusKey: state.key, slotKey: slot.key, kind: slot.kind === "audio" ? "audio" : "documents", template: slot.storageFolder.trim() });
  return { format, template, phases, slots };
}

/** The phase owning a file: by `stageKey` when it names a phase, else the first phase listing `statusKey`. */
export function phaseOf(source: OrderFolderPlanSource, input: { stageKey?: string | null; statusKey?: string | null }): OrderFolderPlanPhase | null {
  const byStage = input.stageKey ? source.phases.find((phase) => phase.key === input.stageKey) : undefined;
  if (byStage) return byStage;
  return input.statusKey ? (source.phases.find((phase) => phase.statusKeys.includes(input.statusKey!)) ?? null) : null;
}

/** File kind from a content type: audio/video → audio, else documents. */
export function folderKindOf(contentType: string): OrderFolderKind {
  return /^(?:audio|video)\//u.test(contentType) ? "audio" : "documents";
}

/** Unresolved phase folder segments (for designer hints): format 3 = the template split on "/"; 1/2 = [label]. */
export function phaseFolderTemplateOf(source: OrderFolderPlanSource, stageKey: string, kind: OrderFolderKind): string[] | null {
  const phase = source.phases.find((candidate) => candidate.key === stageKey);
  if (!phase) return null;
  return phase.literal ? [phase.label] : phase.folders[kind].split("/");
}

/** Number of segments the route A template has once `{phase}` is replaced by the longest phase folder. */
export function routeASegmentCount(source: OrderFolderPlanSource): { segments: number; phaseKey: string | null } {
  const base = source.template.split("/");
  if (!source.template.includes("{phase}")) return { segments: base.length, phaseKey: null };
  let worst = { segments: base.length, phaseKey: null as string | null };
  for (const phase of source.phases)
    for (const kind of ORDER_FOLDER_KINDS) {
      const length = phase.literal ? 1 : phase.folders[kind].split("/").length;
      const segments = base.length - 1 + length;
      if (segments > worst.segments) worst = { segments, phaseKey: phase.key };
    }
  return worst;
}

type Resolved = { segments: string[]; truncated: boolean } | null;

function tokenValue(token: string, values: OrderFolderPlanValues, phase: OrderFolderPlanPhase | null): string | undefined {
  switch (token) {
    case "customer_ref":
      // Increment 18 (R26): a customer ID that sanitising would change (CON, PRN, AUX, NUL, COM1, LPT1, ...) is never
      // collapsed into a shared folder such as "unspecified": the path is not built and the copy is refused.
      return isRawFolderSegment(values.customer_ref) ? values.customer_ref : undefined;
    case "order_ref":
    case "order_name":
      return safeOrderFileFolderValue(values[token]);
    case "customer_folder":
    case "order_number":
      return safeOrderFileFolderValue(values[token], 80);
    case "phase":
    case "phase_key":
      return phase ? safeOrderFileFolderValue(phase.key) : undefined;
    case "slot":
    case "yyyy":
    case "mm":
      return values[token] === undefined ? undefined : safeOrderFileFolderValue(values[token]);
    default:
      return undefined;
  }
}

/**
 * Expands template segments left to right. Stops (truncated) at the first segment that needs a value the caller
 * did not supply (`{slot}`/`{yyyy}`/`{mm}`); returns null for an unknown token or an unsafe result.
 */
function expandSegments(parts: readonly string[], values: OrderFolderPlanValues, phase: OrderFolderPlanPhase | null, allowed: ReadonlySet<string>): Resolved {
  const out: string[] = [];
  for (const part of parts) {
    let missing = false;
    let unknown = false;
    const segment = part.replace(TOKEN, (match, token: string) => {
      if (!allowed.has(token)) {
        unknown = true;
        return match;
      }
      const value = tokenValue(token, values, phase);
      if (value === undefined && token === "customer_ref") unknown = true; // R26: refuse, never a partial path
      else if (value === undefined) missing = true;
      return value ?? "";
    });
    if (unknown) return null;
    if (missing) return { segments: out, truncated: true };
    out.push(segment);
  }
  return { segments: out, truncated: false };
}

const ORDER_TOKENS = new Set(["customer_ref", "order_ref", "order_name", "phase", "slot", "yyyy", "mm"]);
const STAGE_TOKENS = new Set([...ORDER_TOKENS, "phase_key", "order_number", "customer_folder"]);

/** Resolved phase folder segments for one phase and kind (may be truncated before a file token). */
function phaseFolder(phase: OrderFolderPlanPhase, kind: OrderFolderKind, values: OrderFolderPlanValues): Resolved {
  if (phase.literal) return { segments: [safeOrderFileFolderValue(phase.label)], truncated: false };
  return expandSegments(phase.folders[kind].split("/"), values, phase, STAGE_TOKENS);
}

/**
 * Route A path for one template with `{phase}` replaced by `phaseSegments` (already safe). A segment holding
 * `{phase}` with other text joins the first / last phase segment to that text. Null when invalid.
 */
function routeAPath(template: string, values: OrderFolderPlanValues, phase: OrderFolderPlanPhase | null, phaseResolved: Resolved): Resolved {
  const out: string[] = [];
  for (const part of template.split("/")) {
    if (part.includes("{phase}")) {
      if (!phaseResolved) return null;
      const [before, ...rest] = part.split("{phase}");
      const after = rest.join("{phase}");
      if (rest.length > 1) return null; // `{phase}` twice in one segment is not supported for several segments
      const head = expandSegments([before ?? ""], values, phase, ORDER_TOKENS);
      const tail = expandSegments([after], values, phase, ORDER_TOKENS);
      if (!head || !tail) return null;
      if (head.truncated) return { segments: out, truncated: true };
      const segs = [...phaseResolved.segments];
      if (segs.length === 0) return { segments: out, truncated: true };
      segs[0] = head.segments[0] + segs[0]!;
      if (phaseResolved.truncated || tail.truncated) {
        // Only the complete phase segments are known; a partly known last segment is not created.
        if (after && !phaseResolved.truncated) return { segments: [...out, ...segs.slice(0, -1)], truncated: true };
        return { segments: [...out, ...(after ? segs.slice(0, -1) : segs)], truncated: true };
      }
      segs[segs.length - 1] = segs[segs.length - 1]! + tail.segments[0];
      out.push(...segs);
      continue;
    }
    const expanded = expandSegments([part], values, phase, ORDER_TOKENS);
    if (!expanded) return null;
    if (expanded.truncated) return { segments: out, truncated: true };
    out.push(...expanded.segments);
  }
  return { segments: out, truncated: false };
}

/**
 * D2: the phase folder segments for a file at copy time (`{phase}` in route A). Null when the file's status and
 * stage belong to no phase (the caller keeps the literal `unphased`) or when the folder cannot be resolved.
 */
export function phaseFolderFor(
  source: OrderFolderPlanSource,
  input: { stageKey?: string | null; statusKey?: string | null; kind: OrderFolderKind },
  values: OrderFolderPlanValues,
): string[] | null {
  const phase = phaseOf(source, input);
  if (!phase) return null;
  const resolved = phaseFolder(phase, input.kind, values);
  if (!resolved || resolved.truncated || resolved.segments.length === 0) return null;
  return isResolvedOrderFileFolder(resolved.segments) ? resolved.segments : null;
}

/**
 * Increment 15 (R1, R2): resolves the Route A (`order_files`) folder path for a file copy from the same folder plan
 * source that pre-creates order folders (`stageKey` when present, else the phase containing `statusKey` in the pinned
 * workflow, else the order folder root — never `unphased`). Returns `null` when a template or resolved phase folder is invalid.
 */
export function resolveRouteAFileCopyPath(
  source: OrderFolderPlanSource | null,
  input: {
    stageKey?: string | null;
    statusKey?: string | null;
    slotTemplate?: string | null;
    workflowTemplate?: string | null;
    kind: OrderFolderKind;
  },
  values: OrderFolderPlanValues,
): string[] | null {
  const template = input.slotTemplate ?? (
    input.workflowTemplate !== undefined
      ? (input.workflowTemplate?.trim() || DEFAULT_ORDER_FILE_FOLDER_TEMPLATE)
      : (source?.template ?? DEFAULT_ORDER_FILE_FOLDER_TEMPLATE)
  );
  if (!isOrderFileFolderTemplate(template)) return null;
  const phase = source ? phaseOf(source, { stageKey: input.stageKey, statusKey: input.statusKey }) : null;
  const validFull = (segments: string[]) => segments.length > 0 && segments.length <= ORDER_FOLDER_SEGMENTS_MAX && isResolvedOrderFileFolder(segments);
  if (!template.includes("{phase}")) {
    const resolved = safely(() => routeAPath(template, values, phase, null)) ?? null;
    return resolved && !resolved.truncated && validFull(resolved.segments) ? resolved.segments : null;
  }
  if (phase) {
    const folder = safely(() => phaseFolder(phase, input.kind, values)) ?? null;
    if (!folder || folder.truncated || folder.segments.length === 0 || !isResolvedOrderFileFolder(folder.segments)) return null;
    const resolved = safely(() => routeAPath(template, values, phase, folder)) ?? null;
    return resolved && !resolved.truncated && validFull(resolved.segments) ? resolved.segments : null;
  }
  // R2: neither stageKey nor statusKey resolves to a phase -> order folder root (no `unphased`, no new subfolder).
  const baseParts = orderFolderBaseOf(template).segments;
  const rootParts = baseParts.length > 0 ? baseParts : template.split("/").filter((part) => !part.includes("{phase}"));
  if (rootParts.length === 0) {
    const fallback = [safeOrderFileFolderValue(values.order_ref)];
    return validFull(fallback) ? fallback : null;
  }
  const resolved = safely(() => expandSegments(rootParts, values, null, ORDER_TOKENS)) ?? null;
  return resolved && !resolved.truncated && validFull(resolved.segments) ? resolved.segments : null;
}

/**
 * Increment 15 (R1): resolves the Route B (`phase_files`) folder path from the same `phaseFolder` expansion
 * used by `resolveOrderFolderPlan(...).managed`, beneath the frozen `[customer, order]` root.
 */
export function resolveRouteBFileCopyPath(
  frozenRoot: { customer: string; order: string; segments?: readonly string[] },
  stage: { key: string; label?: string; folders: Record<OrderFolderKind, string> },
  kind: OrderFolderKind,
  values: OrderFolderPlanValues,
): string[] | null {
  const phase: OrderFolderPlanPhase = { key: stage.key, label: stage.label ?? stage.key, statusKeys: [], literal: false, folders: stage.folders, fileSync: [] };
  const folder = safely(() => phaseFolder(phase, kind, values)) ?? null;
  if (!folder || folder.truncated || folder.segments.length === 0 || !isResolvedOrderFileFolder(folder.segments)) return null;
  const root = frozenRoot.segments?.length ? [...frozenRoot.segments] : [frozenRoot.customer, frozenRoot.order];
  const full = [...root, ...folder.segments];
  return full.length <= ORDER_FOLDER_SEGMENTS_MAX && isResolvedOrderFileFolder(full) ? full : null;
}

/** Increment 18 (R17/R20): the layout of a frozen managed root. */
export type OrderStorageLayoutKind = "legacy_name" | "customer_id";
export interface OrderStorageRoot {
  layout: OrderStorageLayoutKind;
  /** `{customer_folder}`: the customer ID (customer_id) or the frozen legacy "Name-ID" segment (legacy_name). */
  customer: string;
  /** `{order_number}`: the order reference. */
  order: string;
  /** The managed root (route B) below the connection's root folder. */
  segments: string[];
}

/**
 * Increment 18 (R17/R18): THE layout of an order's storage paths. The customer segment is the increment 16
 * order-pinned customer ID (`customerRef`, resolved by storage/orderCustomerRef.ts); no segment contains a
 * personal name. The managed root is the order anchor of the workflow's storage folder (route A's order folder,
 * default `customers/<customer ID>/orders/<order reference>`), so routes A and B share one tree; when the
 * storage folder has no usable `{order_ref}` anchor it is `[customer ID, order reference]`. Null when no valid
 * path can be built (e.g. an empty or erased customer ID): callers then build no path.
 */
export function orderStorageLayout(
  source: Pick<OrderFolderPlanSource, "template">,
  input: { customerRef: string; orderReference: string },
): OrderStorageRoot | null {
  const customer = input.customerRef;
  // R26: the customer segment must equal the raw customer ID. Sanitising that would change it (reserved device
  // names collapse to "unspecified", which would put different customers in one folder) builds NO path.
  if (!customer || !isRawFolderSegment(customer) || !input.orderReference) return null;
  // Order references are system generated; an unusual one is sanitised as before (route A does the same).
  const order = safeOrderFileFolderValue(input.orderReference, 80);
  const fallback = ["customers", customer, "orders", order];
  // R31: the anchor may be built only from {customer_ref}, {order_ref} and literal text; any other anchor
  // falls back to the default customers/<customer ID>/orders/<order reference>.
  const base = orderFolderBaseOf(source.template);
  let segments = fallback;
  if (base.hasOrderRef && base.segments.length > 0 && base.segments.length <= ORDER_FOLDER_SEGMENTS_MAX - 2) {
    const tokens = base.segments.flatMap((part) => [...part.matchAll(TOKEN_GLOBAL)].map((match) => match[1]!));
    if (tokens.every((token) => token === "customer_ref" || token === "order_ref")) {
      const anchor = base.segments.map((part) => part.replace(TOKEN_GLOBAL, (_m, token: string) => token === "customer_ref" ? customer : order));
      if (isResolvedOrderFileFolder(anchor) && anchor.every((segment) => safeOrderFileFolderValue(segment, 255) === segment)) segments = anchor;
    }
  }
  return { layout: "customer_id", customer, order, segments };
}

/** R26: true when the value is a usable folder segment exactly as given (sanitising would not change it). */
export function isRawFolderSegment(value: string): boolean {
  return safeOrderFileFolderValue(value, 80) === value && isResolvedOrderFileFolder([value]);
}

const TOKEN_GLOBAL = /\{([a-z_]+)\}/gu;

/** The managed root of frozen values: `managed_root`, else the legacy [customer_folder, order_number]. */
function managedRootOf(values: OrderFolderPlanValues): string[] {
  return values.managed_root?.length ? [...values.managed_root]
    : [safeOrderFileFolderValue(values.customer_folder, 80), safeOrderFileFolderValue(values.order_number, 80)];
}

/**
 * Increment 18 (R19): phases whose files go to route B (managed file sync), using the same rule as the copy side
 * (storage managedFileSync planStageIntents: a phase is owned when any role selects a Microsoft 365 connection in
 * phase-files mode). Route A creates no phase or slot folders for these phases, because no file lands there.
 */
export function managedPhaseKeysOf(source: Pick<OrderFolderPlanSource, "format" | "phases">, isPhaseFilesTarget: (connectionPublicId: string) => boolean): Set<string> {
  if (source.format !== 3) return new Set();
  return new Set(source.phases.filter((phase) => phase.fileSync.some(isPhaseFilesTarget)).map((phase) => phase.key));
}

/** D1: resolves the whole plan. Never throws for one bad entry. */
export function resolveOrderFolderPlan(
  source: OrderFolderPlanSource, values: OrderFolderPlanValues, folderTemplate?: readonly (readonly string[])[],
  options: { managedPhaseKeys?: ReadonlySet<string> } = {},
): OrderFolderPlan {
  const managedPhase = (phase: OrderFolderPlanPhase | null) => phase !== null && options.managedPhaseKeys?.has(phase.key) === true;
  // Plan values never include file values: those segments are not pre-created.
  const base: OrderFolderPlanValues = { customer_ref: values.customer_ref, order_ref: values.order_ref, order_name: values.order_name, customer_folder: values.customer_folder, order_number: values.order_number,
    ...(values.managed_root ? { managed_root: values.managed_root } : {}) };
  type Bucket = { paths: string[][]; keys: Set<string>; skipped: number };
  const bucket = (): Bucket => ({ paths: [], keys: new Set(), skipped: 0 });
  const routeA: Bucket = bucket();
  const orderFiles = routeA.paths;
  const add = (bucket: Bucket, resolved: Resolved, check: (segments: string[]) => boolean) => {
    if (!resolved) return void (bucket.skipped += 1);
    if (resolved.segments.length === 0) return; // nothing file-independent to create
    if (!check(resolved.segments)) return void (bucket.skipped += 1);
    const key = JSON.stringify(resolved.segments);
    if (bucket.keys.has(key)) return;
    if (bucket.paths.length >= ORDER_FOLDER_PLAN_MAX) return void (bucket.skipped += 1);
    bucket.keys.add(key);
    bucket.paths.push(resolved.segments);
  };
  const validFull = (segments: string[]) => segments.length <= ORDER_FOLDER_SEGMENTS_MAX && isResolvedOrderFileFolder(segments);

  const template = source.template;
  let routeASwitchedOff = false;
  if (!template.includes("{phase}")) add(routeA, routeAPath(template, base, null, null), validFull);
  else
    for (const phase of source.phases) {
      if (managedPhase(phase)) continue; // R19: its files go to route B, never to this tree.
      for (const kind of ORDER_FOLDER_KINDS) {
        if (phase.createFolders?.[kind] === false) {
          routeASwitchedOff = true;
          continue;
        }
        const folder = safely(() => phaseFolder(phase, kind, base));
        add(routeA, folder === undefined ? null : safely(() => routeAPath(template, base, phase, folder)) ?? null, validFull);
      }
    }
  for (const slot of source.slots) {
    const phase = phaseOf(source, { statusKey: slot.statusKey });
    if (managedPhase(phase)) continue;
    const slotValues = { ...base, slot: slot.slotKey };
    const folder = phase ? safely(() => phaseFolder(phase, slot.kind, slotValues)) : { segments: [safeOrderFileFolderValue("unphased")], truncated: false };
    const resolved = slot.template.includes("{phase}") && folder === undefined ? null : safely(() => routeAPath(slot.template, slotValues, phase, folder ?? null));
    add(routeA, resolved ?? null, validFull);
  }

  // Increment 13 (D2): default folders after the workflow folders, in template order.
  const extra = [...(folderTemplate ?? [])];
  const templateBase: OrderFolderPlan["templateBase"] = extra.length === 0 ? "not_applicable" : routeAOrderAnchorOk(source, base) ? "ok" : "missing";
  /** Re-validates a template path (names, depth, no `Forms` first segment) and adds it below `prefix`, caseless de-dup. */
  const addTemplate = (entry: Bucket, path: readonly string[], prefix: readonly string[], keepPrefix = false) => {
    const ok = Array.isArray(path) && path.length > 0 && path.length <= ORDER_FOLDER_TEMPLATE_MAX_DEPTH &&
      path.every((name) => typeof name === "string" && orderFolderNameIssue(name) === null) && orderFolderNameKey(path[0]!) !== "forms";
    if (!ok) return void (entry.skipped += 1);
    const full = [...prefix, ...path];
    if (!validFull(full)) return void (entry.skipped += 1);
    const segments = keepPrefix ? full : [...path];
    const caseless = JSON.stringify(segments.map(orderFolderNameKey));
    if (entry.paths.some((existing) => JSON.stringify(existing.map(orderFolderNameKey)) === caseless)) return;
    if (entry.paths.length >= ORDER_FOLDER_PLAN_MAX) return void (entry.skipped += 1);
    entry.keys.add(JSON.stringify(segments));
    entry.paths.push(segments);
  };
  if (extra.length > 0) {
    if (templateBase === "ok") {
      const anchor = expandSegments(orderFolderBaseOf(source.template).segments, base, null, ORDER_TOKENS);
      for (const path of extra) {
        if (!anchor || anchor.truncated) routeA.skipped += 1;
        else addTemplate(routeA, path, anchor.segments, true);
      }
    } else routeA.skipped += extra.length;
  }
  // Increment 26 (S1): when every phase folder is switched off and no slots/default folders produced a path,
  // still pre-create the order's own anchor folder so "Find SharePoint folder" keeps working.
  if (routeASwitchedOff && routeA.paths.length === 0 && template.includes("{phase}")) {
    const anchor = expandSegments(orderFolderBaseOf(template).segments, base, null, ORDER_TOKENS);
    add(routeA, anchor, validFull);
  }

  const managed: OrderFolderPlan["managed"] = [];
  if (source.format === 3) {
    const byConnection = new Map<string, Bucket & { switchedOff: boolean }>();
    const root = managedRootOf(base);
    for (const phase of source.phases) {
      if (phase.fileSync.length === 0) continue;
      for (const connectionPublicId of phase.fileSync) {
        if (!byConnection.has(connectionPublicId)) byConnection.set(connectionPublicId, { ...bucket(), switchedOff: false });
      }
      for (const kind of ORDER_FOLDER_KINDS) {
        if (phase.createFolders?.[kind] === false) {
          for (const connectionPublicId of phase.fileSync) byConnection.get(connectionPublicId)!.switchedOff = true;
          continue;
        }
        const folder = safely(() => phaseFolder(phase, kind, base));
        for (const connectionPublicId of phase.fileSync) {
          const entry = byConnection.get(connectionPublicId)!;
          add(entry, folder ?? null, (segments) => validFull([...root, ...segments]));
        }
      }
    }
    if (extra.length > 0)
      for (const entry of byConnection.values()) for (const path of extra) addTemplate(entry, path, root);
    for (const [connectionPublicId, entry] of byConnection) {
      // Increment 26 (S1): zero-phase-folder Route B still creates the order's own anchor root (`[]` relative to root).
      if (entry.switchedOff && entry.paths.length === 0 && validFull(root)) entry.paths.push([]);
      managed.push({ connectionPublicId, paths: entry.paths, skippedInvalid: entry.skipped });
    }
  }
  const skippedInvalid = routeA.skipped + managed.reduce((sum, entry) => sum + entry.skippedInvalid, 0);
  return { orderFiles, orderFilesSkippedInvalid: routeA.skipped, managed, skippedInvalid, templateBase };
}

/**
 * Increment 13 (D2, A2/A3): the route A order folder = the template segments before the first one holding
 * `{phase}` or a file token (`{slot}`, `{yyyy}`, `{mm}`), unresolved. `hasOrderRef` = one of them holds
 * `{order_ref}` (the only accepted anchor); `hasOrderToken` also counts `{order_name}` (hint only).
 */
export function orderFolderBaseOf(template: string): { segments: string[]; hasOrderRef: boolean; hasOrderToken: boolean } {
  const parts = template.split("/");
  const stop = parts.findIndex((part) => part.includes("{phase}") || FILE_TOKENS.test(part));
  const segments = stop === -1 ? parts : parts.slice(0, stop);
  return {
    segments,
    hasOrderRef: segments.some((part) => part.includes("{order_ref}")),
    hasOrderToken: segments.some((part) => part.includes("{order_ref}") || part.includes("{order_name}")),
  };
}

/**
 * True when route A has a usable order folder: its base holds `{order_ref}` and the order reference survives
 * sanitising unchanged (A3). Storage uses the same check to qualify extra destinations.
 */
export function routeAOrderAnchorOk(source: Pick<OrderFolderPlanSource, "template">, values: Pick<OrderFolderPlanValues, "order_ref">): boolean {
  return orderFolderBaseOf(source.template).hasOrderRef && values.order_ref.length > 0 && safeOrderFileFolderValue(values.order_ref) === values.order_ref;
}

function safely<T>(run: () => T): T | undefined {
  try {
    return run();
  } catch {
    return undefined;
  }
}

/** True when a template segment depends on the file (not pre-created). Exported for hints and tests. */
export function isFileDependentSegment(segment: string, inSlotTemplate = false): boolean {
  return inSlotTemplate ? DATE_TOKENS.test(segment) : FILE_TOKENS.test(segment);
}

/** Increment 13 (D6): what one published workflow creates (read-only list on the admin page). */
export interface WorkflowFolderSummary {
  workflowPublicId: string;
  name: string;
  format: 1 | 2 | 3;
  /** Route A order folder, unresolved, segments joined with "/" ("" when the template starts with {phase}). */
  storageFolderBase: string;
  /** The base holds {order_ref} (the only accepted anchor for default folders). */
  hasOrderRef: boolean;
  /** The base holds {order_ref} or {order_name} (hint only). */
  hasOrderToken: boolean;
  /**
   * Increment 18 (R31): the base uses {order_name}, so Microsoft 365 file sync (customer-ID layout) does not use it
   * and falls back to customers/<customer ID>/orders/<order reference>; such a workflow has two trees. Hint only.
   */
  orderNameAnchorFallback: boolean;
  /** Phase Document / Audio folders with {phase_key} replaced; other tokens as written. Formats 1/2: the label. Empty string when switched off (`createFolders[kind] === false`). */
  phases: { key: string; label: string; documents: string; audio: string }[];
}

/** Pure D6 summary of one definition's plan source. Honours `phase.createFolders` (S1) identically to `resolveOrderFolderPlan`. */
export function workflowFolderSummaryOf(workflow: { publicId: string; name: string }, source: OrderFolderPlanSource): WorkflowFolderSummary {
  const base = orderFolderBaseOf(source.template);
  const expand = (phase: OrderFolderPlanPhase, kind: OrderFolderKind) => {
    if (phase.createFolders?.[kind] === false) return "";
    return phase.literal ? phase.label : phase.folders[kind].replaceAll("{phase_key}", phase.key);
  };
  return {
    workflowPublicId: workflow.publicId,
    name: workflow.name,
    format: source.format,
    storageFolderBase: base.segments.join("/"),
    hasOrderRef: base.hasOrderRef,
    hasOrderToken: base.hasOrderToken,
    orderNameAnchorFallback: base.segments.some((part) => part.includes("{order_name}")),
    phases: source.phases.map((phase) => ({ key: phase.key, label: phase.label, documents: expand(phase, "documents"), audio: expand(phase, "audio") })),
  };
}
