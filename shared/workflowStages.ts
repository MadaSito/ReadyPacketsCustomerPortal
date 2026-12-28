/**
 * Increment 07 (D1) — format-3 workflow stages ("Phases" in the UI). Shared by the server (orders module validates
 * and compiles) and the client (phase editor). Data only: never code, scripts, URLs or secrets.
 *
 * Owner: orders maintainer. Consumers: UI foundation (A), audit (E), engagement (F), siem (G), files (I),
 * integrations (K), portable ops (L). Every field is additive; a definition without `stages` is format 1/2 and
 * shows derived stages (see `deriveStages`).
 */
import { z } from "zod";
import { DEFAULT_STAGE_FILE_SYNC, DEFAULT_STAGE_FOLDERS, stageFileSyncSchema, stageFoldersSchema } from "./orderStageFileSync.js";

export const MAX_STAGES = 20;
export const MAX_STAGE_STATUSES = 10;
export const STAGE_ACK_MESSAGE_MAX = 2000;
export const STAGE_MARKDOWN_MAX = 4000;
/** Increment 18 (R15): the optional plain-text body of "Your decision is needed". */
export const STAGE_DECISION_MESSAGE_MAX = 1000;
export const STAGE_ALERT_TEXT_MAX = 280;
export const STAGE_COMPLETION_DELAY_MAX_MINUTES = 43_200; // 30 days
export const STAGE_WEIGHT_MIN = 1;
export const STAGE_WEIGHT_MAX = 100;
export const STAGE_FOLDER_MAX = 400;
export const MAX_STAGE_TEMPLATE_QUESTIONS = 20;
export const STAGE_QUESTION_PROMPT_MAX = 2_000;

export const STAGE_ACTION_KEYS = ["uploadDocuments", "answerQuestions", "recordAudio", "uploadAudio", "teamFileReview"] as const;
export type StageActionKey = (typeof STAGE_ACTION_KEYS)[number];
export const STAGE_ACK_POLICIES = ["required", "optional", "none"] as const;
export type StageAckPolicy = (typeof STAGE_ACK_POLICIES)[number];
export const STAGE_PROGRESSIONS = ["next", "submit_lock"] as const;
export type StageProgression = (typeof STAGE_PROGRESSIONS)[number];
export const STAGE_ADMIN_TASKS = ["upload_team_document", "assign_questions", "review_submission", "run_automation"] as const;
export type StageAdminTask = (typeof STAGE_ADMIN_TASKS)[number];
/**
 * Increment 21 (R9): "customer" = the phase completes when the customer submits it (format 3 only, new versions).
 * Acceptance is the existing `review_submission` task: present = the team reviews and accepts, absent = accepted
 * automatically. "manual" keeps its earlier meaning (F2): a Next phase with a customer action may still be moved on
 * by the customer.
 */
export const STAGE_COMPLETES_ON = ["manual", "payment", "customer"] as const;
export type StageCompletesOn = (typeof STAGE_COMPLETES_ON)[number];
export const STAGE_ALERT_SEVERITIES = ["warning", "error", "critical"] as const;
export type StageAlertSeverity = (typeof STAGE_ALERT_SEVERITIES)[number];
/** Runtime state of a stage on one order (`order_stage_progress.state`; `locked_ahead` / `not_started` are derived, never stored). */
export const STAGE_RUN_STATES = ["open", "submitted", "in_review", "accepted", "reopened"] as const;
export type StageRunState = (typeof STAGE_RUN_STATES)[number];
/** Upload intents for phase binding (files maintainer, D8). */
export const STAGE_UPLOAD_INTENTS = ["document", "recording", "prerecorded_audio", "document_edit", "legacy"] as const;
export type StageUploadIntent = (typeof STAGE_UPLOAD_INTENTS)[number];

/** Shared markup rejection rule matching workflowTransfer.ts (`TEXT_MARKUP`) so every published workflow round-trips cleanly. */
export const WORKFLOW_MARKUP_RE = /<\s*[a-z!/?]/i;
export const WORKFLOW_MARKUP_MESSAGE = "Use plain text without HTML or XML tags (for example, <b> or <script>).";

/** Increment 27 (N-27bo): phase key and label bounds, shared by the schema and the plain issue sentences. */
export const STAGE_KEY_MIN = 2;
export const STAGE_KEY_MAX = 48;
export const STAGE_LABEL_MAX = 60;

export const stageKeySchema = z
  .string()
  .min(STAGE_KEY_MIN)
  .max(STAGE_KEY_MAX)
  .regex(/^[a-z][a-z0-9_]*$/, "Use lowercase letters, digits and underscores.");
const stageLabel = z
  .string()
  .trim()
  .min(1)
  .max(STAGE_LABEL_MAX)
  .transform((value) => value.normalize("NFC"));

/** Plain text (no markup), control characters stripped, NFC. `min` 0 allows an empty value. */
export function stagePlainText(max: number, min = 1) {
  return z
    .string()
    // eslint-disable-next-line no-control-regex -- stripping control characters is the point
    .transform((value) => value.normalize("NFC").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim())
    .pipe(
      z
        .string()
        .min(min)
        .max(max)
        .superRefine((value, ctx) => {
          if (WORKFLOW_MARKUP_RE.test(value)) {
            ctx.addIssue({ code: "custom", message: WORKFLOW_MARKUP_MESSAGE, params: { code: "TEXT_MARKUP" } });
          }
        }),
    );
}

const nullableInt = (min: number, max: number) => z.number().int().min(min).max(max).nullable().optional();

/** D8 per-phase upload governance. Null or absent = the platform limit; the tightest of platform, phase and task applies. */
export const stageGovernanceSchema = z.strictObject({
  documentCount: nullableInt(0, 200),
  documentMaxBytes: nullableInt(1, 5 * 1024 * 1024 * 1024),
  audioCount: nullableInt(0, 200),
  audioMaxBytes: nullableInt(1, 5 * 1024 * 1024 * 1024),
  recordingMaxSeconds: nullableInt(1, 4 * 3600),
  totalAudioMaxSeconds: nullableInt(1, 24 * 3600),
});
export type StageGovernance = z.output<typeof stageGovernanceSchema>;

/** D12 folders and file sync targets: owned by portable ops maintainer (shared/orderStageFileSync.ts); re-exported here. */
export { stageFileSyncSchema, stageFoldersSchema } from "./orderStageFileSync.js";
export type { StageFileSync, StageFileSyncPlan, StageFolders } from "./orderStageFileSync.js";

/** Increment 10 (D2.1): what the customer acknowledges. Absent = "message" (today's behaviour). */
export const STAGE_ACK_SOURCES = ["message", "policy", "both"] as const;
export type StageAckSource = (typeof STAGE_ACK_SOURCES)[number];
/** How the customer signs a phase policy. Absent = "checkbox". */
export const STAGE_ACK_SIGNATURES = ["checkbox", "typed_name"] as const;
export type StageAckSignature = (typeof STAGE_ACK_SIGNATURES)[number];
const STAGE_ACK_ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export const stageAcknowledgementSchema = z
  .strictObject({
    policy: z.enum(STAGE_ACK_POLICIES),
    /** Empty or absent = the portal's standard irreversible-lock warning. With "both" this is the note. */
    message: stagePlainText(STAGE_ACK_MESSAGE_MAX, 0).optional(),
    source: z.enum(STAGE_ACK_SOURCES).optional(),
    /** Public id of a policy-centre document (its published portal version is accepted at submit). */
    policyPublicId: z.string().regex(STAGE_ACK_ULID, "Choose a policy from the policy centre.").optional(),
    signatureMode: z.enum(STAGE_ACK_SIGNATURES).optional(),
  })
  .superRefine((ack, ctx) => {
    for (const issue of stageAcknowledgementIssues(ack)) ctx.addIssue({ code: "custom", path: issue.path, message: issue.message, params: { code: issue.code } });
  });
export type StageAcknowledgement = z.output<typeof stageAcknowledgementSchema>;

/** The effective source: absent = "message". */
export function stageAckSource(ack: { source?: StageAckSource | undefined }): StageAckSource {
  return ack.source ?? "message";
}
/** True when the acknowledgement includes a policy-centre document. */
export function stageAckHasPolicy(ack: { policy: StageAckPolicy; source?: StageAckSource | undefined }): boolean {
  return ack.policy !== "none" && stageAckSource(ack) !== "message";
}

/**
 * D2.1 field rules (paths relative to the acknowledgement): a policy source needs policy ≠ none and a
 * policyPublicId; policyPublicId / signatureMode are refused when the source is "message" or absent.
 */
export function stageAcknowledgementIssues(ack: {
  policy: StageAckPolicy;
  source?: StageAckSource | undefined;
  policyPublicId?: string | undefined;
  signatureMode?: StageAckSignature | undefined;
}): StageIssue[] {
  const issues: StageIssue[] = [];
  const source = stageAckSource(ack);
  if (source === "message") {
    if (ack.policyPublicId !== undefined)
      issues.push({ path: ["policyPublicId"], code: "STAGE_ACK_POLICY_NOT_USED", message: "A policy is only used when the customer acknowledges a policy." });
    if (ack.signatureMode !== undefined)
      issues.push({ path: ["signatureMode"], code: "STAGE_ACK_SIGNATURE_NOT_USED", message: "How the customer signs is only used with a policy." });
    return issues;
  }
  if (ack.policy === "none")
    issues.push({ path: ["source"], code: "STAGE_ACK_SOURCE_NEEDS_POLICY", message: "Choose Optional or Required before asking for a policy." });
  if (ack.policyPublicId === undefined)
    issues.push({ path: ["policyPublicId"], code: "STAGE_ACK_POLICY_REQUIRED", message: "Choose a policy from the policy centre." });
  return issues;
}

/** Safe Markdown source; rendered only by the shared safe renderer. Raw HTML is refused. */
export const stageContentSchema = z.strictObject({ markdown: stagePlainText(STAGE_MARKDOWN_MAX) });

const delayMinutes = z.number().int().min(0).max(STAGE_COMPLETION_DELAY_MAX_MINUTES).default(0);
export const stageCompletionSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("fixed"), percent: z.number().int().min(0).max(100), delayMinutes }),
  z.strictObject({ kind: z.literal("range"), min: z.number().int().min(0).max(100), max: z.number().int().min(0).max(100), delayMinutes }),
]);
export type StageCompletion = z.output<typeof stageCompletionSchema>;

/** D7 target keys: canonical production webhooks or a managed subscription. Never a URL. */
export const STAGE_WEBHOOK_TARGET = /^(production:P[1-4]01|subscription:[0-9A-HJKMNP-TV-Z]{26})$/;
export const stageActionsSchema = z.strictObject({
  emailTemplateKey: z.string().regex(/^[a-z][a-z0-9_.-]{1,79}$/).optional(),
  setStatusKey: stageKeySchema.optional(),
  completion: stageCompletionSchema.optional(),
  webhookTargetKey: z.string().regex(STAGE_WEBHOOK_TARGET).optional(),
  dashboardAlert: z.strictObject({ severity: z.enum(STAGE_ALERT_SEVERITIES), text: stagePlainText(STAGE_ALERT_TEXT_MAX) }).optional(),
});
export type StageActions = z.output<typeof stageActionsSchema>;

export const stageActionsEnabledSchema = z.strictObject({
  uploadDocuments: z.boolean().default(false),
  answerQuestions: z.boolean().default(false),
  recordAudio: z.boolean().default(false),
  uploadAudio: z.boolean().default(false),
  teamFileReview: z.boolean().default(false),
});

export const stageQuestionKeySchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,47}$/, "Use lowercase letters, digits, underscores or hyphens.");

/**
 * Increment 26 (L-26i / N-26a): bidirectional override and isolate controls refused on template prompts.
 * Implicit directional marks (LRM U+200E, RLM U+200F, ALM U+061C) are intentionally NOT in this range so
 * Hebrew and Arabic text works normally everywhere.
 */
const BIDI_OVERRIDES = /[\u202a-\u202e\u2066-\u2069]/u;

/**
 * Shared plain-text normalization for order questions (answers and ad-hoc prompts) and phase question templates:
 * NFC normalization, CRLF/CR → LF, trim, length `1..max`, rejects disallowed control characters
 * (`Cc` outside `\n`/`\t`). Rendered as plain text everywhere (markup is treated as literal text).
 * Does NOT reject bidirectional controls so customer answers and staff ad-hoc prompts stay identical to main (L-26i).
 */
export function normalizePlainQuestionText(text: string, max: number): string | null {
  const cleaned = text.normalize("NFC").replace(/\r\n?/gu, "\n").trim();
  if (
    cleaned.length < 1 ||
    cleaned.length > max ||
    /\p{Cc}/u.test(cleaned.replace(/[\n\t]/gu, ""))
  ) {
    return null;
  }
  return cleaned;
}

/**
 * Normalizes and validates a workflow phase question template prompt: applies `normalizePlainQuestionText`
 * (1..2000 chars, NFC, no disallowed control characters) and additionally refuses bidirectional override/isolate
 * characters (U+202A–U+202E, U+2066–U+2069). Rendered as plain text everywhere.
 */
export function normalizeStageQuestionPrompt(text: string): string | null {
  const cleaned = normalizePlainQuestionText(text, STAGE_QUESTION_PROMPT_MAX);
  if (cleaned === null || BIDI_OVERRIDES.test(cleaned) || WORKFLOW_MARKUP_RE.test(cleaned)) return null;
  return cleaned;
}

/** Increment 27 (S27-2, N-27bn): longest phase label shown inside an issue message, in graphemes. */
export const STAGE_ISSUE_LABEL_MAX = 40;
/** N-27bq: label candidates are cut to this many code points before they are checked, so cost is bounded. */
const STAGE_ISSUE_LABEL_SCAN = STAGE_ISSUE_LABEL_MAX * 4;

const LONE_SURROGATE = /\p{Cs}/u;
/** N-27dm: bidirectional marks (LRM, RLM, ALM) can reorder the text around a label; a label holding one is dropped. */
const BIDI_MARKS = /[\u200e\u200f\u061c]/u;

const graphemesOf = (text: string): string[] =>
  typeof Intl.Segmenter === "function"
    ? Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text), (part) => part.segment)
    : Array.from(text);

/**
 * Increment 27 (S27-2, N-27bn, N-27bq): the phase's label for an issue message, rendered as plain text. Customer
 * label, else staff label. Each candidate is cut to STAGE_ISSUE_LABEL_SCAN code points, whitespace collapsed, then
 * passed through `normalizeStageQuestionPrompt` (control, bidirectional override/isolate and markup characters make
 * it unusable; so do a lone surrogate and the marks U+200E, U+200F and U+061C, N-27cc, N-27dm), then capped at STAGE_ISSUE_LABEL_MAX graphemes with "…". Returns null when neither label is usable.
 */
export function phaseLabelForMessage(stage: unknown): string | null {
  if (!stage || typeof stage !== "object" || Array.isArray(stage)) return null;
  const record = stage as Record<string, unknown>;
  for (const candidate of [record.customerLabel, record.staffLabel]) {
    if (typeof candidate !== "string") continue;
    const codePoints = Array.from(candidate);
    const cut = codePoints.length > STAGE_ISSUE_LABEL_SCAN;
    const cleaned = normalizeStageQuestionPrompt((cut ? codePoints.slice(0, STAGE_ISSUE_LABEL_SCAN).join("") : candidate).replace(/\s+/gu, " "));
    // N-27cc: a lone surrogate is not plain text. N-27dm: nor is a bidirectional mark (with the overrides/isolates).
    if (cleaned === null || LONE_SURROGATE.test(cleaned) || BIDI_MARKS.test(cleaned)) continue;
    const parts = graphemesOf(cleaned);
    // A cut candidate may end inside a grapheme: drop its last part and always show the ellipsis.
    if (!cut && parts.length <= STAGE_ISSUE_LABEL_MAX) return cleaned;
    const body = parts.slice(0, Math.min(parts.length - 1, STAGE_ISSUE_LABEL_MAX - 1)).join("").trimEnd();
    // N-27cc: nothing left to show (one grapheme longer than the cut): try the next candidate, never a bare "…".
    if (!body) continue;
    return `${body}…`;
  }
  return null;
}

/** "Phase 3 (Review)" or "Phase 3": the 1-based position plus the checked, capped label when there is one. */
export function phaseName(index: number, stage: unknown): string {
  const label = phaseLabelForMessage(stage);
  return label ? `Phase ${index + 1} (${label})` : `Phase ${index + 1}`;
}

/**
 * N-27cd: the sentence after the phase prefix starts with a capital letter (sources stay as written). Only an ASCII
 * a-z first letter is changed; anything else (other scripts, "ß", digraphs, punctuation, digits) is left as written.
 */
const capitalFirst = (sentence: string): string => (/^[a-z]/u.test(sentence) ? sentence[0]!.toUpperCase() + sentence.slice(1) : sentence);

/**
 * One voice for every issue on a phase: "Phase N (Label): Sentence". The sentence never repeats the label; an ASCII
 * first letter is capitalised here, in one place (N-27cd).
 */
export const phaseIssueText = (index: number, stage: unknown, sentence: string): string => `${phaseName(index, stage)}: ${capitalFirst(sentence)}`;

/**
 * Increment 26 (L-26a, L-26g, L-26h, N-26g, N-26w): single shared strip helper used across draft save,
 * draft clone (`copyDraftId`), transfer export, and transfer import. Removes empty `questions: []` arrays
 * and default `true` values of `folders.createDocuments` / `folders.createAudio`.
 */
export function stripStageDefaults(stage: unknown): unknown {
  if (!stage || typeof stage !== "object" || Array.isArray(stage)) return stage;
  const rec = { ...(stage as Record<string, unknown>) };
  if (Object.hasOwn(rec, "questions") && Array.isArray(rec.questions) && rec.questions.length === 0) {
    delete rec.questions;
  }
  if (rec.disabled === false) {
    delete rec.disabled;
  }
  if (rec.folders && typeof rec.folders === "object" && !Array.isArray(rec.folders)) {
    const folders = { ...(rec.folders as Record<string, unknown>) };
    if (folders.createDocuments === true) delete folders.createDocuments;
    if (folders.createAudio === true) delete folders.createAudio;
    rec.folders = folders;
  }
  return rec;
}

export const stageQuestionTemplateSchema = z.strictObject({
  key: stageQuestionKeySchema,
  prompt: z
    .string()
    .transform((value, ctx) => {
      const cleaned = normalizePlainQuestionText(value, STAGE_QUESTION_PROMPT_MAX);
      if (cleaned === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Enter a plain-text question prompt (1 to ${STAGE_QUESTION_PROMPT_MAX.toLocaleString("en-US")} characters, without control characters).`,
        });
        return z.NEVER;
      }
      if (BIDI_OVERRIDES.test(cleaned)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Remove bidirectional override or isolate control characters (U+202A–U+202E, U+2066–U+2069) from the question prompt.",
        });
        return z.NEVER;
      }
      if (WORKFLOW_MARKUP_RE.test(cleaned)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: WORKFLOW_MARKUP_MESSAGE,
          params: { code: "TEXT_MARKUP" },
        });
        return z.NEVER;
      }
      return cleaned;
    }),
  required: z.boolean().default(false),
});
export type StageQuestionTemplate = z.output<typeof stageQuestionTemplateSchema>;

export const workflowStageSchema = z.strictObject({
  key: stageKeySchema,
  customerLabel: stageLabel,
  staffLabel: stageLabel,
  /** Statuses (catalogue keys, D2) that belong to this phase. Each status belongs to at most one phase. */
  statusKeys: z.array(stageKeySchema).min(1).max(MAX_STAGE_STATUSES),
  actions: stageActionsEnabledSchema,
  governance: stageGovernanceSchema.optional(),
  folders: stageFoldersSchema,
  fileSync: stageFileSyncSchema,
  acknowledgement: stageAcknowledgementSchema.default({ policy: "none" }),
  content: stageContentSchema.optional(),
  /**
   * Increment 18 (R15, R30): replaces the default body of "Your decision is needed" for this phase. Plain text only
   * (no markup, control characters stripped, NFC, line breaks kept), shown as text. Shared by designer save and
   * transfer import. Never used in e-mails, notifications, push, audit or SIEM.
   */
  decisionMessage: stagePlainText(STAGE_DECISION_MESSAGE_MAX).optional(),
  /**
   * Increment 26 (W4, L-26g): workflow-defined phase questions applied idempotently when the phase opens.
   * Omitted when absent or empty so existing definitions re-serialize byte-identically and never produce
   * a v5 file carrying `questions: []`.
   */
  questions: z
    .preprocess(
      (value) => (Array.isArray(value) && value.length === 0 ? undefined : value),
      z.array(stageQuestionTemplateSchema).max(MAX_STAGE_TEMPLATE_QUESTIONS).optional(),
    )
    .optional(),
  progression: z.enum(STAGE_PROGRESSIONS).default("next"),
  adminTasks: z.array(z.enum(STAGE_ADMIN_TASKS)).max(STAGE_ADMIN_TASKS.length).default([]),
  /** Empty or absent = nothing runs (D5 default). */
  stageActions: stageActionsSchema.optional(),
  completesOn: z.enum(STAGE_COMPLETES_ON).default("manual"),
  weight: z.number().int().min(STAGE_WEIGHT_MIN).max(STAGE_WEIGHT_MAX).default(1),
  /**
   * Increment 27 (H-27a): when true, this phase is absent from the published runtime (never skipped across an
   * untouched status graph). Omitted when false/absent so older definitions re-serialize byte-identically.
   */
  disabled: z.boolean().optional(),
});
export type WorkflowStage = z.output<typeof workflowStageSchema>;
export type WorkflowStageInput = z.input<typeof workflowStageSchema>;

export const workflowStagesSchema = z.array(workflowStageSchema).min(1).max(MAX_STAGES);

export interface StageIssue {
  path: (string | number)[];
  code: string;
  message: string;
}

/**
 * Cross-field rules for `stages[]` against the definition's status keys. Returns issues (empty = valid); the
 * server adds them to the definition's superRefine and the designer shows them at the field.
 */
export function validateStages(stages: readonly WorkflowStage[], statusKeys: ReadonlySet<string>, terminalKeys: ReadonlySet<string> = new Set()): StageIssue[] {
  const issues: StageIssue[] = [];
  const keys = new Set<string>();
  const owner = new Map<string, string>();
  let paymentStages = 0;
  stages.forEach((stage, index) => {
    const at = (...rest: (string | number)[]) => ["stages", index, ...rest];
    if (keys.has(stage.key)) issues.push({ path: at("key"), code: "STAGE_KEY_DUPLICATE", message: phaseIssueText(index, stage, `its key ${stage.key} is already used by another phase.`) });
    keys.add(stage.key);
    stage.statusKeys.forEach((statusKey, position) => {
      if (!statusKeys.has(statusKey))
        issues.push({ path: at("statusKeys", position), code: "STAGE_STATUS_UNKNOWN", message: phaseIssueText(index, stage, `status ${position + 1} is not in this workflow.`) });
      const taken = owner.get(statusKey);
      if (taken !== undefined && taken !== stage.key)
        issues.push({ path: at("statusKeys", position), code: "STAGE_STATUS_SHARED", message: phaseIssueText(index, stage, `a status can belong to one phase only (${statusKey} is also in ${taken}).`) });
      owner.set(statusKey, stage.key);
    });
    if (new Set(stage.statusKeys).size !== stage.statusKeys.length)
      issues.push({ path: at("statusKeys"), code: "STAGE_STATUS_DUPLICATE", message: phaseIssueText(index, stage, "it lists a status twice.") });
    if (new Set(stage.adminTasks).size !== stage.adminTasks.length)
      issues.push({ path: at("adminTasks"), code: "STAGE_TASK_DUPLICATE", message: phaseIssueText(index, stage, "it lists an administrator task twice.") });
    if (stage.questions && stage.questions.length > 0) {
      const seenQuestionKeys = new Set<string>();
      stage.questions.forEach((question, qIndex) => {
        if (seenQuestionKeys.has(question.key)) {
          issues.push({
            path: at("questions", qIndex, "key"),
            code: "STAGE_QUESTION_KEY_DUPLICATE",
            message: phaseIssueText(index, stage, `question key ${question.key} is used twice.`),
          });
        }
        seenQuestionKeys.add(question.key);
      });
      if (!stage.actions.answerQuestions) {
        issues.push({
          path: at("questions"),
          code: "STAGE_QUESTIONS_ACTION_OFF",
          message: phaseIssueText(index, stage, "turn on “Answer questions”, or remove its questions."),
        });
      }
    }
    const completion = stage.stageActions?.completion;
    if (completion?.kind === "range" && completion.min > completion.max)
      issues.push({ path: at("stageActions", "completion"), code: "STAGE_COMPLETION_RANGE", message: phaseIssueText(index, stage, "the lowest percentage must not be above the highest.") });
    const target = stage.stageActions?.setStatusKey;
    if (target !== undefined && !statusKeys.has(target))
      issues.push({ path: at("stageActions", "setStatusKey"), code: "STAGE_STATUS_UNKNOWN", message: phaseIssueText(index, stage, "the status update names a status that is not in this workflow.") });
    if (stage.completesOn === "payment") paymentStages += 1;
    if (stage.completesOn === "customer" && stageCustomerCompletionUnreachable(stage, terminalKeys))
      issues.push({
        path: at("completesOn"),
        code: "STAGE_CUSTOMER_COMPLETION_UNREACHABLE",
        message: phaseIssueText(index, stage, "it completes when the customer submits, so it needs something the customer can submit."),
      });
  });
  if (paymentStages > 1) issues.push({ path: ["stages"], code: "STAGE_PAYMENT_MULTIPLE", message: "Only one phase can complete on payment." });
  return issues;
}

/**
 * Increment 21 (R12): a "customer" phase is unreachable when the customer can never be in it while it is open, i.e.
 * every status of the phase is terminal (completed, canceled …).
 */
export function stageCustomerCompletionUnreachable(stage: Pick<WorkflowStage, "statusKeys">, terminalKeys: ReadonlySet<string>): boolean {
  return stage.statusKeys.every((key) => terminalKeys.has(key));
}

/**
 * Increment 21 (R12c): an automatically accepted "customer" phase that is not the last one needs a status change the
 * customer may make from the phase's LAST status into the next phase, or the order would stall after submit.
 */
export function stageAutoAcceptIssues(
  stages: readonly (Pick<WorkflowStage, "completesOn" | "adminTasks" | "statusKeys"> & Partial<Pick<WorkflowStage, "customerLabel" | "staffLabel">>)[],
  transitions: readonly { from: string; to: string; allowedBy: readonly string[] }[],
): StageIssue[] {
  const issues: StageIssue[] = [];
  stages.forEach((stage, index) => {
    const next = stages[index + 1];
    if (stage.completesOn !== "customer" || stage.adminTasks.includes("review_submission") || !next) return;
    const from = stage.statusKeys[stage.statusKeys.length - 1];
    const onward = transitions.some((t) => t.from === from && t.allowedBy.includes("customer") && next.statusKeys.includes(t.to));
    if (!onward)
      issues.push({
        path: ["stages", index, "completesOn"],
        code: "STAGE_AUTO_ACCEPT_NO_TRANSITION",
        message: phaseIssueText(index, stage, "automatic acceptance needs a status change the customer may make into the next phase."),
      });
  });
  return issues;
}

/** Increment 21 (R11): the customer's submission waits for the team when the phase has `review_submission`. */
export function stageTeamAccepts(stage: Pick<WorkflowStage, "adminTasks">): boolean {
  return stage.adminTasks.includes("review_submission");
}

/** Increment 21 (R10): phases the customer finishes with Submit (Submit and lock, or completes on customer submit). */
export function stageCustomerSubmits(stage: Pick<WorkflowStage, "progression" | "completesOn">): boolean {
  return stage.progression === "submit_lock" || stage.completesOn === "customer";
}

/** Minimal shape of a format 1/2 definition needed to derive stages (kept here so the client can preview). */
export interface DerivableDefinition {
  states: readonly { key: string; label: string; customerLabel: string; kind: string; phase?: string; requirements?: unknown }[];
  phases?: readonly { key: string; label: string }[];
}

/**
 * Derived stages for formats 1 and 2: format 2 gives one per phase group and one per loose status, in order of first
 * appearance in `states`; format 1 gives one per non-terminal status. Derived stages never lock, never run actions and have weight 1.
 */
export function deriveStages(definition: DerivableDefinition): WorkflowStage[] {
  const base = (key: string, customerLabel: string, staffLabel: string, statusKeys: string[]): WorkflowStage => ({
    key,
    customerLabel,
    staffLabel,
    statusKeys,
    actions: { uploadDocuments: false, answerQuestions: false, recordAudio: false, uploadAudio: false, teamFileReview: false },
    folders: { ...DEFAULT_STAGE_FOLDERS },
    fileSync: { ...DEFAULT_STAGE_FILE_SYNC },
    acknowledgement: { policy: "none" },
    progression: "next",
    adminTasks: [],
    completesOn: "manual",
    weight: 1,
  });
  const phases = definition.phases ?? [];
  if (phases.length > 0) {
    // Increment 19: stages follow the order in which their statuses FIRST APPEAR in `states` (the flow order).
    // A phase group is emitted once, at its first status, with all its statuses; a loose status (no phase, or an
    // unknown phase) is its own stage at its own position. Before this, loose statuses were appended after every
    // phase group, so an initial status without a phase was treated as the LAST stage (phases ahead shown as done,
    // progress counted them, and the final-phase label while phases followed). Keys, labels and statusKeys are unchanged; only
    // the order differs. Existing format-2 orders: stepper states and the next-phase label follow the new order at
    // once (computed per request); the stored progress percent is recomputed on the order's next event but is never
    // lowered there (recalculation keeps the higher value outside an administrator reopen), so a percent over-counted
    // by the old order stays as stored. Format-3 workflows converted from format 2 before this change keep the order
    // they were saved with until an administrator reorders their phases.
    const byKey = new Map(phases.map((phase) => [phase.key, phase] as const));
    const isLoose = (state: DerivableDefinition["states"][number]) => state.phase === undefined || !byKey.has(state.phase);
    const grouped = new Set(definition.states.filter((state) => !isLoose(state)).map((state) => state.phase!));
    // Design validation does not forbid a loose status key equal to a phase key. Lookups by stage key take the first
    // match, so such a definition keeps the earlier order (phase groups first) rather than flip which stage wins.
    if (definition.states.some((state) => isLoose(state) && grouped.has(state.key))) {
      const legacy: WorkflowStage[] = [];
      for (const phase of phases) {
        const statusKeys = definition.states.filter((state) => state.phase === phase.key).map((state) => state.key);
        if (statusKeys.length) legacy.push(base(phase.key, phase.label, phase.label, statusKeys));
      }
      for (const state of definition.states.filter(isLoose)) legacy.push(base(state.key, state.customerLabel, state.label, [state.key]));
      return legacy.slice(0, MAX_STAGES);
    }
    const out: WorkflowStage[] = [];
    const emitted = new Set<string>();
    for (const state of definition.states) {
      const phase = isLoose(state) ? undefined : byKey.get(state.phase!);
      if (!phase) {
        out.push(base(state.key, state.customerLabel, state.label, [state.key]));
        continue;
      }
      if (emitted.has(phase.key)) continue;
      emitted.add(phase.key);
      const statusKeys = definition.states.filter((candidate) => candidate.phase === phase.key).map((candidate) => candidate.key);
      out.push(base(phase.key, phase.label, phase.label, statusKeys));
    }
    return out.slice(0, MAX_STAGES);
  }
  return definition.states
    .filter((state) => state.kind !== "terminal" || /complet|deliver|done|closed/.test(state.key))
    .filter((state) => !/cancel/.test(state.key))
    .map((state) => base(state.key, state.customerLabel, state.label, [state.key]))
    .slice(0, MAX_STAGES);
}

/**
 * D3 progress for one order (pure; the server stores the result in `orders.progress_percent`).
 * Increment 07 lead ruling (QA on e8fe1ec): every phase counts by its weight — no "actionable" filter.
 * - `completedStageKeys`: stages whose runtime state is `accepted`, or that the order has moved past.
 * - derived = floor(doneWeight * 100 / totalWeight), capped at 99 until the status category is `done` (then 100),
 *   so the bar never shows 100 while work is still ahead.
 * - Shown = max(derived, explicit). Canceled handling stays with the caller.
 */
export function computeProgress(input: {
  stages: readonly (Pick<WorkflowStage, "key" | "weight"> & { disabled?: boolean })[];
  completedStageKeys: ReadonlySet<string>;
  statusCategory: "start" | "working" | "waiting" | "done" | "canceled" | null;
  explicitPercent: number | null;
}): { derived: number; shown: number } {
  const activeStages = input.stages.filter((stage) => stage.disabled !== true);
  const total = activeStages.reduce((sum, stage) => sum + stage.weight, 0);
  const done = activeStages.filter((stage) => input.completedStageKeys.has(stage.key)).reduce((sum, stage) => sum + stage.weight, 0);
  const derived = input.statusCategory === "done" ? 100 : total === 0 ? 0 : Math.min(99, Math.floor((done * 100) / total));
  const explicitCap = input.statusCategory === "done" ? 100 : 99;
  const explicit = input.explicitPercent === null ? 0 : Math.max(0, Math.min(explicitCap, Math.trunc(input.explicitPercent)));
  return { derived, shown: Math.max(derived, explicit) };
}

export interface DisabledStageValidationInput {
  stages: readonly WorkflowStage[];
  transitions: readonly { from: string; to: string }[];
  initialState?: string | null;
  terminalKeys?: ReadonlySet<string>;
}

/**
 * Increment 27 (H-27a.1, H-27a.2): pure blocking validation rules for `disabled: true` phases.
 * Disabled means absent from the published runtime (never skipped across an untouched status graph).
 */
export function validateDisabledStages(input: DisabledStageValidationInput): StageIssue[] {
  const { stages, transitions, initialState, terminalKeys = new Set<string>() } = input;
  const hasAnyDisabled = stages.some((stage) => stage.disabled === true);
  if (!hasAnyDisabled) return [];

  const issues: StageIssue[] = [];
  const disabledStatusOwner = new Map<string, { stage: WorkflowStage; index: number }>();
  const enabledStages: { stage: WorkflowStage; index: number }[] = [];

  stages.forEach((stage, index) => {
    if (stage.disabled === true) {
      for (const statusKey of stage.statusKeys) {
        disabledStatusOwner.set(statusKey, { stage, index });
      }
    } else {
      enabledStages.push({ stage, index });
    }
  });

  if (enabledStages.length === 0) {
    issues.push({
      path: ["stages"],
      code: "STAGE_ALL_DISABLED",
      message: "At least one phase must remain enabled before publishing.",
    });
    return issues;
  }

  if (initialState && disabledStatusOwner.has(initialState)) {
    const owner = disabledStatusOwner.get(initialState)!;
    issues.push({
      path: ["stages", owner.index, "disabled"],
      code: "STAGE_INITIAL_DISABLED",
      message: phaseIssueText(owner.index, owner.stage, `the initial status "${initialState}" belongs to this disabled phase. Choose another initial status or re-enable this phase.`),
    });
  }

  transitions.forEach((transition, tIndex) => {
    const owner = disabledStatusOwner.get(transition.to);
    if (owner) {
      issues.push({
        path: ["transitions", tIndex, "to"],
        code: "STAGE_TRANSITION_TO_DISABLED",
        message: `Transition from "${transition.from}" to "${transition.to}" targets a disabled phase: ${phaseName(owner.index, owner.stage)}.`,
      });
    }
  });

  stages.forEach((stage, sIndex) => {
    const target = stage.stageActions?.setStatusKey;
    if (!target) return;
    const owner = disabledStatusOwner.get(target);
    if (owner) {
      issues.push({
        path: ["stages", sIndex, "stageActions", "setStatusKey"],
        code: "STAGE_TARGET_DISABLED",
        message: phaseIssueText(sIndex, stage, `it sets status "${target}", which belongs to a disabled phase: ${phaseName(owner.index, owner.stage)}.`),
      });
    }
  });

  // Build both full adjacency (including disabled statuses) and open adjacency (non-disabled statuses only)
  // so STAGE_PATH_BROKEN_BY_DISABLED fires ONLY when disabling a phase actually severed a path that existed before.
  const fullAdj = new Map<string, Set<string>>();
  const openAdj = new Map<string, Set<string>>();
  for (const t of transitions) {
    let fullSet = fullAdj.get(t.from);
    if (!fullSet) {
      fullSet = new Set<string>();
      fullAdj.set(t.from, fullSet);
    }
    fullSet.add(t.to);
    if (disabledStatusOwner.has(t.from) || disabledStatusOwner.has(t.to)) continue;
    let openSet = openAdj.get(t.from);
    if (!openSet) {
      openSet = new Set<string>();
      openAdj.set(t.from, openSet);
    }
    openSet.add(t.to);
  }

  const canReachAny = (adj: ReadonlyMap<string, ReadonlySet<string>>, starts: readonly string[], targets: ReadonlySet<string>): boolean => {
    const visited = new Set<string>();
    const queue: string[] = [];
    for (const s of starts) {
      if (targets.has(s)) return true;
      if (!visited.has(s)) {
        visited.add(s);
        queue.push(s);
      }
    }
    while (queue.length > 0) {
      const curr = queue.shift()!;
      const nexts = adj.get(curr);
      if (!nexts) continue;
      for (const next of nexts) {
        if (targets.has(next)) return true;
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    return false;
  };

  const reportedBroken = new Set<number>();
  for (let i = 0; i < enabledStages.length - 1; i += 1) {
    const curr = enabledStages[i]!;
    const next = enabledStages[i + 1]!;
    if (curr.stage.statusKeys.length === 0 || next.stage.statusKeys.length === 0) continue;
    const currIsTerminal = curr.stage.statusKeys.every((k) => terminalKeys.has(k));
    if (currIsTerminal) continue;
    const nextTargets = new Set(next.stage.statusKeys);
    if (
      canReachAny(fullAdj, curr.stage.statusKeys, nextTargets) &&
      !canReachAny(openAdj, curr.stage.statusKeys, nextTargets)
    ) {
      reportedBroken.add(curr.index);
      issues.push({
        path: ["stages", curr.index, "statusKeys"],
        code: "STAGE_PATH_BROKEN_BY_DISABLED",
        message: phaseIssueText(curr.index, curr.stage, `it has no allowed status transition path to the next enabled phase, ${phaseName(next.index, next.stage)}.`),
      });
    }
  }

  for (const { stage, index } of enabledStages) {
    if (reportedBroken.has(index)) continue;
    if (stage.statusKeys.length === 0) continue;
    const isTerminal = stage.statusKeys.every((k) => terminalKeys.has(k));
    if (isTerminal) continue;
    const outgoing = transitions.filter((t) => stage.statusKeys.includes(t.from));
    if (outgoing.length > 0 && outgoing.every((t) => disabledStatusOwner.has(t.to))) {
      issues.push({
        path: ["stages", index, "statusKeys"],
        code: "STAGE_PATH_BROKEN_BY_DISABLED",
        message: phaseIssueText(index, stage, "it dead-ends because all of its outgoing transitions target disabled phases."),
      });
    }
  }

  return issues;
}

/**
 * Increment 27 (R12): visible Studio setting tabs in contract order.
 * Four primary tabs first (`content`, `questions`, `gates`, `actions`), followed by the remaining backed groups
 * (`progress`, `uploads`, `folders`). Unbacked groups (`ownership`; turnaround/SLA) are excluded.
 */
export const STUDIO_SETTING_GROUPS = [
  "content",
  "questions",
  "gates",
  "actions",
  "progress",
  "uploads",
  "folders",
] as const;
/** Number of primary tabs before the visual divider (R12: content, questions, gates, actions). */
export const STUDIO_PRIMARY_GROUP_COUNT = 4;
export type StudioSettingGroup = (typeof STUDIO_SETTING_GROUPS)[number];

export const STUDIO_SETTING_GROUP_LABELS: Record<StudioSettingGroup, string> = {
  content: "Content",
  questions: "Questions",
  gates: "Rules & gates",
  actions: "Actions",
  progress: "Progress",
  uploads: "Upload limits",
  folders: "Folders & sync",
};

/**
 * Increment 27 (H-27a.3): true when a disabled phase carries a payment trigger, policy acknowledgement,
 * or staff review gate that requires explicit administrator acknowledgement before publishing.
 */
export function isDisabledGatedStage(stage: Pick<WorkflowStage, "disabled" | "completesOn" | "acknowledgement" | "adminTasks">): boolean {
  if (stage.disabled !== true) return false;
  return (
    stage.completesOn === "payment" ||
    stageAckHasPolicy(stage.acknowledgement) ||
    stage.adminTasks.includes("review_submission")
  );
}

export interface DisabledGatedStageInfo {
  key: string;
  label: string;
  reasons: string[];
  acceptanceGateKeys: string[];
}

export interface DefinitionAcceptanceGateRef {
  key: string;
  policyPublicId?: string;
  point?: string | { stepKey?: string } | null;
}

/**
 * Increment 27 (H-27a.3 + N-27r): finds every disabled phase that carries a stage-level gate
 * (`completesOn === "payment"`, policy acknowledgement, or `review_submission`) OR owns a status
 * targeted by a definition-level `acceptanceGates[]` entry (`point.stepKey`).
 */
export function findDisabledGatedStages(definition: {
  stages?: readonly WorkflowStage[];
  acceptanceGates?: readonly DefinitionAcceptanceGateRef[];
}): DisabledGatedStageInfo[] {
  const stages = definition.stages ?? [];
  const gates = definition.acceptanceGates ?? [];
  const out: DisabledGatedStageInfo[] = [];

  for (const stage of stages) {
    if (stage.disabled !== true) continue;
    const statusSet = new Set(stage.statusKeys);
    const matchingGateKeys = gates
      .filter(
        (g) =>
          typeof g.point === "object" &&
          g.point !== null &&
          typeof g.point.stepKey === "string" &&
          statusSet.has(g.point.stepKey.trim()),
      )
      .map((g) => g.key);

    const reasons: string[] = [];
    if (stage.completesOn === "payment") reasons.push("payment completion");
    if (stageAckHasPolicy(stage.acknowledgement)) reasons.push("policy acknowledgement");
    if (stage.adminTasks.includes("review_submission")) reasons.push("staff review");
    if (matchingGateKeys.length > 0) {
      reasons.push(`acceptance gate${matchingGateKeys.length === 1 ? "" : "s"} (${matchingGateKeys.join(", ")})`);
    }

    if (reasons.length > 0) {
      out.push({
        key: stage.key,
        label: stage.customerLabel.trim() || stage.staffLabel.trim() || stage.key,
        reasons,
        acceptanceGateKeys: matchingGateKeys,
      });
    }
  }

  return out;
}

export interface ClonedStageResult {
  stage: WorkflowStage;
  clearedBindings: string[];
}

/** Matches `stageKeySchema` maximum length (48 chars: `/^[a-z][a-z0-9_]{0,47}$/`). */
export const STAGE_KEY_MAX_LENGTH = 48;
/** Matches `stageQuestionKeySchema` maximum length (48 chars: `/^[a-z0-9][a-z0-9_-]{0,47}$/`). */
export const STAGE_QUESTION_KEY_MAX_LENGTH = 48;

function uniqueCopyKey(baseKey: string, taken: ReadonlySet<string>): string {
  const sanitized = baseKey.replace(/[^a-z0-9_]/g, "_").replace(/^[^a-z]+/, "p") || "phase";
  const suffixBase = "_copy";
  const candidate1 = `${sanitized.slice(0, STAGE_KEY_MAX_LENGTH - suffixBase.length)}${suffixBase}`;
  if (!taken.has(candidate1)) return candidate1;
  for (let n = 2; ; n += 1) {
    const suffix = `_copy_${n}`;
    const candidate = `${sanitized.slice(0, Math.max(1, STAGE_KEY_MAX_LENGTH - suffix.length))}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function uniqueQuestionKey(baseKey: string, taken: Set<string>): string {
  const sanitized = baseKey.replace(/[^a-z0-9_-]/g, "_").replace(/^[^a-z0-9]+/, "q") || "q";
  for (let n = 1; ; n += 1) {
    const suffix = n === 1 ? "_copy" : `_copy_${n}`;
    const candidate = `${sanitized.slice(0, Math.max(1, STAGE_QUESTION_KEY_MAX_LENGTH - suffix.length))}${suffix}`;
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
}

function appendCopyLabel(label: string): string {
  const suffix = " (copy)";
  const trimmed = label.trim();
  const base = trimmed.length + suffix.length <= 60 ? trimmed : trimmed.slice(0, 60 - suffix.length).trimEnd();
  return `${base}${suffix}`;
}

/**
 * Increment 27 (C3, L-27b, N-27n): pure single-phase clone helper.
 * Regenerates stage & question keys, clears statuses, outbound actions, acknowledgement bindings,
 * folders/fileSync destinations, and resets `completesOn` to `"manual"` so nothing fires or cross-attaches.
 */
export function cloneWorkflowStage(
  source: WorkflowStage,
  existingStages: readonly WorkflowStage[],
  retiredKeys: Iterable<string> = [],
): ClonedStageResult {
  const takenStageKeys = new Set<string>([...existingStages.map((s) => s.key), ...retiredKeys]);
  const nextKey = uniqueCopyKey(source.key, takenStageKeys);

  const takenQuestionKeys = new Set<string>();
  for (const s of existingStages) {
    for (const q of s.questions ?? []) takenQuestionKeys.add(q.key);
  }
  const clonedQuestions =
    source.questions && source.questions.length > 0
      ? source.questions.map((q) => ({
          ...q,
          key: uniqueQuestionKey(q.key, takenQuestionKeys),
        }))
      : undefined;

  const clearedBindings: string[] = [];
  if (source.statusKeys.length > 0) clearedBindings.push("Assigned statuses (assign at least one status before publishing)");
  if (source.completesOn === "payment") clearedBindings.push("Payment completion trigger (reset to manual)");
  if (
    source.stageActions &&
    (source.stageActions.emailTemplateKey ||
      source.stageActions.setStatusKey ||
      source.stageActions.webhookTargetKey ||
      source.stageActions.dashboardAlert)
  ) {
    clearedBindings.push("Phase actions (email, status jump, webhook, dashboard alert)");
  }
  if (source.acknowledgement.policy !== "none") {
    clearedBindings.push("Customer acknowledgement & policy binding (reset to none)");
  }
  if (
    source.fileSync.originals ||
    source.fileSync.conversionStaging ||
    source.fileSync.intakeDelivery ||
    source.folders.createDocuments !== false ||
    source.folders.createAudio !== false
  ) {
    clearedBindings.push("Folder creation & file sync destinations (reset to safe defaults)");
  }

  const stage: WorkflowStage = {
    key: nextKey,
    customerLabel: appendCopyLabel(source.customerLabel),
    staffLabel: appendCopyLabel(source.staffLabel),
    statusKeys: [],
    actions: { ...source.actions },
    ...(source.governance ? { governance: { ...source.governance } } : {}),
    folders: {
      ...DEFAULT_STAGE_FOLDERS,
      createDocuments: false,
      createAudio: false,
    },
    fileSync: { ...DEFAULT_STAGE_FILE_SYNC },
    acknowledgement: { policy: "none" },
    ...(source.content ? { content: { ...source.content } } : {}),
    ...(source.decisionMessage ? { decisionMessage: source.decisionMessage } : {}),
    ...(clonedQuestions ? { questions: clonedQuestions } : {}),
    progression: source.progression,
    adminTasks: [...source.adminTasks],
    completesOn: "manual",
    weight: source.weight,
  };

  return { stage, clearedBindings };
}
