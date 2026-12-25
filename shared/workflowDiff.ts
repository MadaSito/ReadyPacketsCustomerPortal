/**
 * Increment 27 (C10, D6, L-27d) — Pure phase-by-phase workflow version diff engine.
 * Shared by the server (`orders.admin.workflows.compareVersions`) and the client (`WorkflowComparePage`).
 *
 * Security & bounding guarantees:
 * - Bounded strictly by `MAX_STAGES = 20` phases × an explicit allowlist of non-secret `WorkflowStage` fields.
 * - Never includes credentials, webhook secrets, API keys, e-mail addresses, internal numeric IDs, or customer data.
 * - Every `before` / `after` string is capped at `WORKFLOW_DIFF_MAX_FIELD_CHARS` (500 UTF-8 characters).
 * - The serialized JSON payload is capped at `WORKFLOW_DIFF_MAX_BYTES` (128 KiB), setting `truncated: true` if exceeded.
 * - Format-1 and format-2 definitions diff cleanly via `deriveStages`.
 */
import {
  deriveStages,
  MAX_STAGES,
  stageAckSource,
  type StudioSettingGroup,
  type WorkflowStage,
} from "./workflowStages.js";

export const WORKFLOW_DIFF_MAX_FIELD_CHARS = 500;
export const WORKFLOW_DIFF_MAX_BYTES = 128 * 1024;

export type WorkflowStageDiffKind = "added" | "removed" | "changed" | "reordered" | "unchanged";

export interface WorkflowFieldChange {
  /** Stable Studio tab group slug (`content`, `questions`, `gates`, `actions`, `progress`, `uploads`, `folders`). */
  group: StudioSettingGroup;
  /** Schema field path relative to the stage (e.g. `customerLabel`, `acknowledgement.policy`). */
  field: string;
  /** Human-readable plain-text field label. */
  label: string;
  /** Plain-text value before change (null when newly set), capped at 500 chars for display. */
  before: string | null;
  /** Plain-text value after change (null when cleared), capped at 500 chars for display. */
  after: string | null;
  /** True when the uncapped `before` value exceeded `WORKFLOW_DIFF_MAX_FIELD_CHARS` (L-27u). */
  beforeTruncated?: boolean;
  /** True when the uncapped `after` value exceeded `WORKFLOW_DIFF_MAX_FIELD_CHARS` (L-27u). */
  afterTruncated?: boolean;
}

export interface WorkflowStageDiff {
  stageKey: string;
  label: string;
  kind: WorkflowStageDiffKind;
  fromIndex: number | null;
  toIndex: number | null;
  /** Explicit flag when the stage's `disabled` state changed. */
  disabledChanged: boolean;
  fromDisabled: boolean;
  toDisabled: boolean;
  changes: WorkflowFieldChange[];
  /** True when the byte budget kept this stage but omitted some of its field changes (N-27al). */
  changesTruncated?: boolean;
}

export interface WorkflowDiffSummary {
  added: number;
  removed: number;
  changed: number;
  reordered: number;
  disabledChanged: number;
  unchanged: number;
}

export interface WorkflowVersionDiff {
  stages: WorkflowStageDiff[];
  summary: WorkflowDiffSummary;
  /** True when the diff was truncated to stay within the 128 KiB serialized response cap. */
  truncated: boolean;
}

/** Minimal definition shape accepted by `diffWorkflowDefinitions` (format 1, 2, or 3). */
export interface DiffableWorkflowDefinition {
  states: readonly { key: string; label: string; customerLabel: string; kind: string; phase?: string | undefined }[];
  phases?: readonly { key: string; label: string }[] | undefined;
  stages?: readonly WorkflowStage[] | undefined;
  /** When true, an empty `stages: []` is treated as zero parseable phases instead of falling back to `deriveStages` (N-27az). */
  stagesExplicit?: true | undefined;
}

function capText(raw: string | null): string | null {
  if (raw === null) return null;
  const chars = Array.from(raw);
  if (chars.length <= WORKFLOW_DIFF_MAX_FIELD_CHARS) return raw;
  return `${chars.slice(0, WORKFLOW_DIFF_MAX_FIELD_CHARS - 1).join("")}…`;
}

function capField(raw: string | null): { value: string | null; truncated: boolean } {
  if (raw === null) return { value: null, truncated: false };
  const chars = Array.from(raw);
  if (chars.length <= WORKFLOW_DIFF_MAX_FIELD_CHARS) return { value: raw, truncated: false };
  return {
    value: `${chars.slice(0, WORKFLOW_DIFF_MAX_FIELD_CHARS - 1).join("")}…`,
    truncated: true,
  };
}

function formatBool(value: boolean | undefined): string {
  return value ? "Enabled" : "Disabled";
}

function formatOptionalText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function formatList(items: readonly string[] | undefined): string | null {
  if (!items || items.length === 0) return null;
  return items.join(", ");
}

function formatNumber(value: number | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

function formatQuestions(stage: WorkflowStage): string | null {
  const qs = stage.questions;
  if (!qs || qs.length === 0) return null;
  return qs.map((q, i) => `${i + 1}. ${q.prompt}${q.required ? " (required)" : ""}`).join("\n");
}

function formatCompletion(stage: WorkflowStage): string | null {
  const c = stage.stageActions?.completion;
  if (!c) return null;
  if (c.kind === "fixed") {
    return `Fixed ${c.percent}% (delay ${c.delayMinutes}m)`;
  }
  return `Range ${c.min}%–${c.max}% (delay ${c.delayMinutes}m)`;
}

function formatAlert(stage: WorkflowStage): string | null {
  const alert = stage.stageActions?.dashboardAlert;
  if (!alert) return null;
  return `[${alert.severity}] ${alert.text}`;
}

interface FieldExtractor {
  group: StudioSettingGroup;
  field: string;
  label: string;
  extract: (stage: WorkflowStage) => string | null;
}

/**
 * Explicit allowlist of non-secret `WorkflowStage` fields grouped by stable Studio tab slug.
 * Never exposes secrets, credentials, e-mails, internal numeric IDs, or customer data.
 */
const STAGE_FIELD_ALLOWLIST: readonly FieldExtractor[] = [
  // content
  { group: "content", field: "customerLabel", label: "Customer phase label", extract: (s) => formatOptionalText(s.customerLabel) },
  { group: "content", field: "staffLabel", label: "Staff phase label", extract: (s) => formatOptionalText(s.staffLabel) },
  { group: "content", field: "statusKeys", label: "Assigned statuses", extract: (s) => formatList(s.statusKeys) },
  { group: "content", field: "content.markdown", label: "Customer instructions", extract: (s) => formatOptionalText(s.content?.markdown) },
  { group: "content", field: "decisionMessage", label: "Decision prompt message", extract: (s) => formatOptionalText(s.decisionMessage) },
  { group: "content", field: "disabled", label: "Phase status", extract: (s) => (s.disabled === true ? "Disabled" : "Enabled") },

  // questions
  { group: "questions", field: "actions.uploadDocuments", label: "Allow document uploads", extract: (s) => formatBool(s.actions.uploadDocuments) },
  { group: "questions", field: "actions.answerQuestions", label: "Answer questions", extract: (s) => formatBool(s.actions.answerQuestions) },
  { group: "questions", field: "actions.recordAudio", label: "Record audio", extract: (s) => formatBool(s.actions.recordAudio) },
  { group: "questions", field: "actions.uploadAudio", label: "Upload audio", extract: (s) => formatBool(s.actions.uploadAudio) },
  { group: "questions", field: "actions.teamFileReview", label: "Team file review", extract: (s) => formatBool(s.actions.teamFileReview) },
  { group: "questions", field: "questions", label: "Phase questions", extract: formatQuestions },
  { group: "questions", field: "adminTasks", label: "Team tasks", extract: (s) => formatList(s.adminTasks) },

  // gates
  { group: "gates", field: "acknowledgement.policy", label: "Acknowledgement requirement", extract: (s) => s.acknowledgement.policy },
  { group: "gates", field: "acknowledgement.source", label: "Acknowledgement source", extract: (s) => (s.acknowledgement.policy === "none" ? null : stageAckSource(s.acknowledgement)) },
  { group: "gates", field: "acknowledgement.message", label: "Acknowledgement message", extract: (s) => formatOptionalText(s.acknowledgement.message) },
  { group: "gates", field: "acknowledgement.policyPublicId", label: "Linked policy ID", extract: (s) => formatOptionalText(s.acknowledgement.policyPublicId) },
  { group: "gates", field: "acknowledgement.signatureMode", label: "Signature mode", extract: (s) => formatOptionalText(s.acknowledgement.signatureMode) },
  { group: "gates", field: "progression", label: "Customer progression", extract: (s) => s.progression },
  { group: "gates", field: "completesOn", label: "Phase completes on", extract: (s) => s.completesOn },

  // actions
  { group: "actions", field: "stageActions.emailTemplateKey", label: "Email template key", extract: (s) => formatOptionalText(s.stageActions?.emailTemplateKey) },
  { group: "actions", field: "stageActions.setStatusKey", label: "Set status on completion", extract: (s) => formatOptionalText(s.stageActions?.setStatusKey) },
  { group: "actions", field: "stageActions.webhookTargetKey", label: "Webhook target key", extract: (s) => formatOptionalText(s.stageActions?.webhookTargetKey) },
  { group: "actions", field: "stageActions.dashboardAlert", label: "Dashboard alert", extract: formatAlert },

  // progress
  { group: "progress", field: "weight", label: "Progress weight", extract: (s) => formatNumber(s.weight) },
  { group: "progress", field: "stageActions.completion", label: "Completion progress rule", extract: formatCompletion },

  // uploads
  { group: "uploads", field: "governance.documentCount", label: "Max document count", extract: (s) => formatNumber(s.governance?.documentCount) },
  { group: "uploads", field: "governance.documentMaxBytes", label: "Max document bytes", extract: (s) => formatNumber(s.governance?.documentMaxBytes) },
  { group: "uploads", field: "governance.audioCount", label: "Max audio count", extract: (s) => formatNumber(s.governance?.audioCount) },
  { group: "uploads", field: "governance.audioMaxBytes", label: "Max audio bytes", extract: (s) => formatNumber(s.governance?.audioMaxBytes) },
  { group: "uploads", field: "governance.recordingMaxSeconds", label: "Max recording seconds", extract: (s) => formatNumber(s.governance?.recordingMaxSeconds) },
  { group: "uploads", field: "governance.totalAudioMaxSeconds", label: "Max total audio seconds", extract: (s) => formatNumber(s.governance?.totalAudioMaxSeconds) },

  // folders
  { group: "folders", field: "folders.createDocuments", label: "Create documents folder", extract: (s) => formatBool(s.folders.createDocuments !== false) },
  { group: "folders", field: "folders.createAudio", label: "Create audio folder", extract: (s) => formatBool(s.folders.createAudio !== false) },
  { group: "folders", field: "folders.documents", label: "Documents folder template", extract: (s) => formatOptionalText(s.folders.documents) },
  { group: "folders", field: "folders.audio", label: "Audio folder template", extract: (s) => formatOptionalText(s.folders.audio) },
  { group: "folders", field: "fileSync.originals", label: "Sync originals target", extract: (s) => formatOptionalText(s.fileSync.originals) },
  { group: "folders", field: "fileSync.conversionStaging", label: "Sync staging target", extract: (s) => formatOptionalText(s.fileSync.conversionStaging) },
  { group: "folders", field: "fileSync.intakeDelivery", label: "Sync intake target", extract: (s) => formatOptionalText(s.fileSync.intakeDelivery) },
];

function stagesOf(definition: DiffableWorkflowDefinition): { stages: WorkflowStage[]; truncated: boolean } {
  // N-27az: when stagesExplicit is true, an empty stages array means zero parseable stages (do not derive from states).
  const list =
    definition.stages && (definition.stages.length > 0 || definition.stagesExplicit)
      ? [...definition.stages]
      : deriveStages(definition);
  if (list.length > MAX_STAGES) {
    return { stages: list.slice(0, MAX_STAGES), truncated: true };
  }
  return { stages: list, truncated: false };
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

/**
 * Pure phase-by-phase diff between two workflow definitions (format 1, 2, or 3).
 * Enforces the 500-char field cap and the 128 KiB serialized response cap (`truncated: true`).
 */
export function diffWorkflowDefinitions(
  fromDef: DiffableWorkflowDefinition,
  toDef: DiffableWorkflowDefinition,
  maxBytes: number = WORKFLOW_DIFF_MAX_BYTES,
): WorkflowVersionDiff {
  const fromResolved = stagesOf(fromDef);
  const toResolved = stagesOf(toDef);
  const fromStages = fromResolved.stages;
  const toStages = toResolved.stages;
  const stageListTruncated = fromResolved.truncated || toResolved.truncated;

  const fromByKey = new Map<string, { stage: WorkflowStage; index: number }>();
  fromStages.forEach((stage, index) => fromByKey.set(stage.key, { stage, index }));
  const toByKey = new Map<string, { stage: WorkflowStage; index: number }>();
  toStages.forEach((stage, index) => toByKey.set(stage.key, { stage, index }));

  const orderedKeys: string[] = [];
  const seen = new Set<string>();
  for (const stage of toStages) {
    if (!seen.has(stage.key)) {
      seen.add(stage.key);
      orderedKeys.push(stage.key);
    }
  }
  for (const stage of fromStages) {
    if (!seen.has(stage.key)) {
      seen.add(stage.key);
      orderedKeys.push(stage.key);
    }
  }

  const allStageDiffs: WorkflowStageDiff[] = [];
  const summary: WorkflowDiffSummary = {
    added: 0,
    removed: 0,
    changed: 0,
    reordered: 0,
    disabledChanged: 0,
    unchanged: 0,
  };

  for (const key of orderedKeys) {
    const before = fromByKey.get(key) ?? null;
    const after = toByKey.get(key) ?? null;

    if (!before && after) {
      const changes: WorkflowFieldChange[] = [];
      for (const item of STAGE_FIELD_ALLOWLIST) {
        const rawAfter = item.extract(after.stage);
        if (rawAfter !== null) {
          const cappedAfter = capField(rawAfter);
          changes.push({
            group: item.group,
            field: item.field,
            label: item.label,
            before: null,
            after: cappedAfter.value,
            ...(cappedAfter.truncated ? { afterTruncated: true } : {}),
          });
        }
      }
      summary.added += 1;
      allStageDiffs.push({
        stageKey: key,
        label: capText(after.stage.customerLabel) ?? key,
        kind: "added",
        fromIndex: null,
        toIndex: after.index,
        disabledChanged: after.stage.disabled === true,
        fromDisabled: false,
        toDisabled: after.stage.disabled === true,
        changes,
      });
      continue;
    }

    if (before && !after) {
      const changes: WorkflowFieldChange[] = [];
      for (const item of STAGE_FIELD_ALLOWLIST) {
        const rawBefore = item.extract(before.stage);
        if (rawBefore !== null) {
          const cappedBefore = capField(rawBefore);
          changes.push({
            group: item.group,
            field: item.field,
            label: item.label,
            before: cappedBefore.value,
            after: null,
            ...(cappedBefore.truncated ? { beforeTruncated: true } : {}),
          });
        }
      }
      summary.removed += 1;
      allStageDiffs.push({
        stageKey: key,
        label: capText(before.stage.customerLabel) ?? key,
        kind: "removed",
        fromIndex: before.index,
        toIndex: null,
        disabledChanged: false,
        fromDisabled: before.stage.disabled === true,
        toDisabled: false,
        changes,
      });
      continue;
    }

    if (before && after) {
      const changes: WorkflowFieldChange[] = [];
      for (const item of STAGE_FIELD_ALLOWLIST) {
        const rawBefore = item.extract(before.stage);
        const rawAfter = item.extract(after.stage);
        if (rawBefore !== rawAfter) {
          const cappedBefore = capField(rawBefore);
          const cappedAfter = capField(rawAfter);
          changes.push({
            group: item.group,
            field: item.field,
            label: item.label,
            before: cappedBefore.value,
            after: cappedAfter.value,
            ...(cappedBefore.truncated ? { beforeTruncated: true } : {}),
            ...(cappedAfter.truncated ? { afterTruncated: true } : {}),
          });
        }
      }
      const fromDisabled = before.stage.disabled === true;
      const toDisabled = after.stage.disabled === true;
      const disabledChanged = fromDisabled !== toDisabled;
      if (disabledChanged) summary.disabledChanged += 1;

      const moved = before.index !== after.index;
      let kind: WorkflowStageDiffKind;
      if (changes.length > 0) {
        kind = "changed";
        summary.changed += 1;
      } else if (moved) {
        kind = "reordered";
        summary.reordered += 1;
      } else {
        kind = "unchanged";
        summary.unchanged += 1;
      }

      allStageDiffs.push({
        stageKey: key,
        label: capText(after.stage.customerLabel) ?? key,
        kind,
        fromIndex: before.index,
        toIndex: after.index,
        disabledChanged,
        fromDisabled,
        toDisabled,
        changes,
      });
    }
  }

  const fullResult: WorkflowVersionDiff = { stages: allStageDiffs, summary, truncated: stageListTruncated };
  if (utf8ByteLength(JSON.stringify(fullResult)) <= maxBytes) {
    return fullResult;
  }

  // Enforce the hard serialized JSON response cap deterministically, keeping stage headers and as many changes as fit.
  const keptStages: WorkflowStageDiff[] = [];
  for (const stageDiff of allStageDiffs) {
    const candidateFull: WorkflowVersionDiff = { stages: [...keptStages, stageDiff], summary, truncated: true };
    if (utf8ByteLength(JSON.stringify(candidateFull)) <= maxBytes) {
      keptStages.push(stageDiff);
      continue;
    }
    const partialChanges: WorkflowFieldChange[] = [];
    for (const change of stageDiff.changes) {
      const candidatePartial: WorkflowVersionDiff = {
        stages: [
          ...keptStages,
          { ...stageDiff, changes: [...partialChanges, change], changesTruncated: true },
        ],
        summary,
        truncated: true,
      };
      if (utf8ByteLength(JSON.stringify(candidatePartial)) <= maxBytes) {
        partialChanges.push(change);
      } else {
        break;
      }
    }
    const partialStage: WorkflowStageDiff = {
      ...stageDiff,
      changes: partialChanges,
      ...(partialChanges.length < stageDiff.changes.length ? { changesTruncated: true } : {}),
    };
    const candidateWithPartial: WorkflowVersionDiff = {
      stages: [...keptStages, partialStage],
      summary,
      truncated: true,
    };
    if (utf8ByteLength(JSON.stringify(candidateWithPartial)) <= maxBytes) {
      keptStages.push(partialStage);
    }
    break;
  }

  return { stages: keptStages, summary, truncated: true };
}
