/**
 * D4 customer phase wizard — model (package E, audit maintainer; D2.5 policy acknowledgement: engagement maintainer).
 * Shapes follow server/modules/orders/API.md (`orders.stages.workspace`) and `compliance.acceptance.forPhase`.
 * The server decides everything; these helpers only present it.
 */
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@server/trpc/root";
import type { StageActionKey } from "@shared/workflowStages";
import type { OrderProgressStage } from "@/ui";

export type WizardWorkspace = inferRouterOutputs<AppRouter>["orders"]["stages"]["workspace"];
export type WizardStage = WizardWorkspace["stages"][number];
export type NextPhaseInfo = NonNullable<WizardWorkspace["next"]>;
export type StageState = WizardStage["state"];
export type AckPolicy = WizardStage["acknowledgement"]["policy"];
export type AckSource = WizardStage["acknowledgement"]["source"];
export type AckSignatureMode = NonNullable<WizardStage["acknowledgement"]["policyDocument"]>["signatureMode"];
export type AckPolicyDocument = NonNullable<WizardStage["acknowledgement"]["policyDocument"]>;
export type AckEvidence = NonNullable<WizardStage["acknowledgement"]["evidence"]>;

export interface StageAckInput {
  accepted: true;
  textSha256: string;
}

export interface StagePolicyAckInput {
  policyVersionId: string;
  textSha256: string;
  typedName?: string;
}

export interface PhasePolicyDetail {
  id: string;
  title: string;
  versionId: string;
  versionNumber: number;
  versionLabel: string;
  effectiveAt: string;
  contentFormat: "plain_text" | "safe_markdown";
  text: string;
  textSha256: string;
}

export interface PhasePolicyState {
  orderId?: string;
  stageKey?: string;
  phaseName?: string;
  required?: boolean;
  signatureMode: AckSignatureMode;
  expectedSignerName?: string | null;
  available: boolean;
  policy: PhasePolicyDetail | null;
  acceptance?: { receiptId: string; acceptedAt: string; versionNumber: number } | null;
}

/** The standard warning shown (and hashed by the server) when a phase has no acknowledgement message of its own. */
export const STANDARD_ACK_MESSAGE =
  "When you submit this phase it is locked. You can still read what you sent, but you cannot change it unless an administrator reopens the phase.";

/** Customer message when a required phase policy is unavailable in the policy centre (D2.3 / D2.5). */
export const POLICY_UNAVAILABLE_MESSAGE = "This phase cannot be submitted right now. Our team has been told.";

export const STATE_LABEL: Record<StageState, string> = {
  future: "Not open yet",
  open: "In progress",
  submitted: "Submitted",
  in_review: "In review",
  accepted: "Accepted",
  reopened: "Reopened",
};

/**
 * Stepper notes for future phases. Only reasons that add something to the item's state text ("Not started")
 * get a note; NOT_REACHED would only repeat it (lead QA ruling 2).
 */
export const FUTURE_REASON_LABEL: Partial<Record<NonNullable<WizardStage["futureReason"]>, string>> = {
  PREVIOUS_PHASE_OPEN: "Opens when the previous phase is complete",
};

/** Panel text when the current phase has nothing for the customer to do (lead QA ruling 3). */
export const WAITING_MESSAGE: Record<NonNullable<WizardStage["waitingOn"]>, string> = {
  payment: "This step completes when your payment is confirmed.",
  team: "Our team is working on this step. Nothing is needed from you right now.",
  status_action: "When you're ready, choose one of the options below.",
};

/** Shown under the payment message when no open invoice exists yet. */
export const INVOICE_PREPARING_MESSAGE = "Your invoice is being prepared.";

/** Panel heading, worded like OrderProgress ("Step n of m: label") so the step number and phase names don't clash. */
export function stepHeading(stage: WizardStage, total: number): string {
  return `Step ${stage.index + 1} of ${total}: ${stage.customerLabel}`;
}

/** Inline reason shown when Next / Submit is blocked by files that are selected but not uploaded (ruling 5). */
export function pendingUploadMessage(count: number): string {
  return count === 1
    ? "1 file is selected but not uploaded yet. Upload it or clear the selection."
    : `${count} files are selected but not uploaded yet. Upload them or clear the selection.`;
}

/** Order the actions appear in the panel, with the customer's wording. */
export const ACTION_ORDER: readonly { key: StageActionKey; title: string }[] = [
  { key: "answerQuestions", title: "Questions" },
  { key: "uploadDocuments", title: "Documents" },
  { key: "recordAudio", title: "Record audio" },
  { key: "uploadAudio", title: "Upload audio" },
  { key: "teamFileReview", title: "Files from our team" },
];

/** Customer-facing messages for the server's reason codes; unknown codes use the server's safe message. */
export const WIZARD_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  STAGE_NOT_OPEN: "This phase is not open for changes right now.",
  STAGE_LOCKED: "This phase is locked. An administrator can reopen it if something needs to change.",
  STAGE_NOT_FOUND: "This phase is no longer part of the order. The page has been refreshed.",
  ACK_REQUIRED: "Please confirm the acknowledgement before submitting.",
  ACK_POLICY_REQUIRED: "Please read and accept the policy before submitting.",
  ACK_TEXT_CHANGED: "The acknowledgement text changed. Please read it again and confirm.",
  POLICY_TEXT_CHANGED: "The policy was updated. Please read the current text and accept again.",
  POLICY_UNAVAILABLE: POLICY_UNAVAILABLE_MESSAGE,
  TYPED_NAME_REQUIRED: "Please type your full name to sign the policy.",
  STAGE_OWNER_ONLY: "Only the order's owner can submit this phase.",
  QUESTIONS_UNANSWERED: "Please answer every required question in this phase first.",
  REQUIREMENTS_UNMET: "Something required in this phase is still missing. Check the items above.",
  STALE_VERSION: "This order changed in the meantime. The page has been refreshed; please try again.",
  AGREEMENT_REQUIRED: "Please accept the agreement shown at the top of the page first.",
  POLICY_ACCEPTANCE_REQUIRED: "Please accept the required policy shown at the top of the page first.",
  STAGE_NOT_CUSTOMER_ACTIONABLE: "Nothing is needed from you in this phase. It moves on when our team or your payment completes it.",
  STAGE_SUBMIT_REQUIRED: "Submit this phase first.",
  STAGE_USE_STATUS_ACTION: "Use one of the actions below to continue, such as Approve or Request changes.",
  STAGE_REVIEW_PENDING: "Our team is still reviewing this phase. You can continue once they accept it.",
};

/** Codes after which the workspace (and any phase policy) should be read again. */
export const REFRESH_CODES: ReadonlySet<string> = new Set([
  "STALE_VERSION",
  "ACK_TEXT_CHANGED",
  "POLICY_TEXT_CHANGED",
  "POLICY_UNAVAILABLE",
  "STAGE_NOT_FOUND",
  "STAGE_NOT_OPEN",
  "STAGE_LOCKED",
  "STAGE_NOT_CUSTOMER_ACTIONABLE",
  "STAGE_USE_STATUS_ACTION",
  "STAGE_REVIEW_PENDING",
]);

/** Codes whose remediation belongs on the final step ("Review and accept"). */
export const ACCEPT_STEP_ERROR_CODES: ReadonlySet<string> = new Set([
  "ACK_REQUIRED",
  "ACK_POLICY_REQUIRED",
  "ACK_TEXT_CHANGED",
  "POLICY_TEXT_CHANGED",
  "POLICY_UNAVAILABLE",
  "TYPED_NAME_REQUIRED",
  "SIGNER_NAME_MISMATCH",
]);

/** Codes after which the customer's consent ticks and typed name must be cleared. */
export const CONSENT_RESET_CODES: ReadonlySet<string> = new Set([
  "ACK_TEXT_CHANGED",
  "POLICY_TEXT_CHANGED",
  "POLICY_UNAVAILABLE",
]);

export function wizardErrorMessage(reasonCode: string | undefined, safeMessage: string | undefined): string {
  if (reasonCode === "REQUIREMENTS_UNMET" && safeMessage?.trim()) return safeMessage.trim();
  return (reasonCode && WIZARD_ERROR_MESSAGES[reasonCode]) ?? safeMessage ?? "Something went wrong. Please try again.";
}

export interface UnmetRequirementsDetails {
  uploads: string[];
  documents: string[];
  acknowledgements: string[];
}

export interface RequirementItem {
  kind: "upload" | "document" | "acknowledgement";
  key: string;
  label: string;
  step?: WizardStepKey;
}

export interface PhaseRequirementsCatalog {
  uploads: ReadonlyArray<{
    key: string;
    label: string;
    kind?: "document" | "audio";
    taskKind?: "upload" | "record";
    minCount?: number;
    met?: boolean;
    waived?: boolean;
  }>;
  documents?: ReadonlyArray<{
    key: string;
    label: string;
    required?: boolean;
    met?: boolean;
    waived?: boolean;
  }>;
  acknowledgements: ReadonlyArray<{
    key: string;
    title: string;
    met?: boolean;
    waived?: boolean;
  }>;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** Extracts `REQUIREMENTS_UNMET` detail buckets (`uploads`, `documents`, `acknowledgements`) from a server safe error. */
export function parseUnmetRequirementsDetails(details: unknown): UnmetRequirementsDetails | null {
  if (!details || typeof details !== "object") return null;
  const record = details as Record<string, unknown>;
  const uploads = stringList(record.uploads);
  const documents = stringList(record.documents);
  const acknowledgements = stringList(record.acknowledgements);
  if (!uploads.length && !documents.length && !acknowledgements.length) return null;
  return { uploads, documents, acknowledgements };
}

function uploadStepFor(
  stage: Pick<WizardStage, "actions">,
  upload?: { kind?: "document" | "audio"; taskKind?: "upload" | "record" },
): WizardStepKey | undefined {
  const isAudio = upload?.kind === "audio" || upload?.taskKind === "record";
  const hasAudio = stage.actions.recordAudio || stage.actions.uploadAudio;
  if (isAudio) return hasAudio ? "audio" : stage.actions.uploadDocuments ? "documents" : undefined;
  if (stage.actions.uploadDocuments) return "documents";
  return hasAudio ? "audio" : undefined;
}

/** Maps `REQUIREMENTS_UNMET` details to plain-text labels and target wizard steps without inventing data. */
export function resolveUnmetRequirementItems(
  details: UnmetRequirementsDetails | null | undefined,
  stage: Pick<WizardStage, "actions">,
  catalog?: PhaseRequirementsCatalog | null,
): RequirementItem[] {
  if (!details) return [];
  const items: RequirementItem[] = [];
  for (const key of details.uploads) {
    const match = catalog?.uploads.find((u) => u.key === key);
    items.push({
      kind: "upload",
      key,
      label: match?.label?.trim() || key,
      step: uploadStepFor(stage, match),
    });
  }
  for (const key of details.documents) {
    const match = catalog?.documents?.find((d) => d.key === key);
    items.push({
      kind: "document",
      key,
      label: match?.label?.trim() || key,
      step: stage.actions.uploadDocuments ? "documents" : undefined,
    });
  }
  for (const key of details.acknowledgements) {
    const match = catalog?.acknowledgements.find((a) => a.key === key);
    items.push({
      kind: "acknowledgement",
      key,
      label: match?.title?.trim() || key,
      step: "review",
    });
  }
  return items;
}

/** Unmet required items already reported by `orders.requirements.forOrder` for the current phase. */
export function missingRequirementsFromCatalog(
  catalog: PhaseRequirementsCatalog | null | undefined,
  stage: Pick<WizardStage, "actions">,
): RequirementItem[] {
  if (!catalog) return [];
  const items: RequirementItem[] = [];
  for (const upload of catalog.uploads) {
    if (upload.met || upload.waived || (upload.minCount ?? 0) <= 0) continue;
    items.push({
      kind: "upload",
      key: upload.key,
      label: upload.label?.trim() || upload.key,
      step: uploadStepFor(stage, upload),
    });
  }
  for (const doc of catalog.documents ?? []) {
    if (!doc.required || doc.met || doc.waived) continue;
    items.push({
      kind: "document",
      key: doc.key,
      label: doc.label?.trim() || doc.key,
      step: stage.actions.uploadDocuments ? "documents" : undefined,
    });
  }
  for (const ack of catalog.acknowledgements) {
    if (ack.met || ack.waived) continue;
    items.push({
      kind: "acknowledgement",
      key: ack.key,
      label: ack.title?.trim() || ack.key,
      step: "review",
    });
  }
  return items;
}

export function currentStage(ws: WizardWorkspace): WizardStage | null {
  return ws.stages.find((s) => s.key === ws.currentStageKey) ?? null;
}

/** Stepper entries for `OrderProgress`: done / current / upcoming, with the reason a future phase is closed. */
export function progressStages(ws: WizardWorkspace): OrderProgressStage[] {
  return ws.stages.map((s) => ({
    key: s.key,
    label: s.customerLabel,
    state: s.key === ws.currentStageKey ? "current" : s.completed ? "done" : s.state === "future" ? "upcoming" : s.locked ? "locked" : "upcoming",
    note: s.state === "future" && s.futureReason ? FUTURE_REASON_LABEL[s.futureReason] : undefined,
  }));
}

/** May the customer work in this stage now (everything else is read-only)? */
export function isWritable(ws: WizardWorkspace, stage: WizardStage): boolean {
  return !ws.orderLocked && !ws.progress.canceled && stage.key === ws.currentStageKey && !stage.locked && (stage.state === "open" || stage.state === "reopened");
}

/** A short, customer-facing description of what changed between two reads of the workspace, or null. */
export function describeWorkspaceChange(before: WizardWorkspace, after: WizardWorkspace): string | null {
  if (before.version === after.version) return null;
  if (before.currentStageKey !== after.currentStageKey) {
    const now = currentStage(after);
    return now ? `This order was updated. The current phase is now ${now.customerLabel}.` : "This order was updated. All phases are complete.";
  }
  const was = currentStage(before);
  const now = currentStage(after);
  if (was && now && was.state !== now.state) return `This order was updated. ${now.customerLabel} is now ${STATE_LABEL[now.state].toLowerCase()}.`;
  return "This order was updated.";
}

export function enabledActions(stage: WizardStage): typeof ACTION_ORDER {
  return ACTION_ORDER.filter((a) => stage.actions[a.key]);
}

export function ackText(stage: WizardStage): string {
  return stage.acknowledgement.message?.trim() || STANDARD_ACK_MESSAGE;
}

/** Effective acknowledgement source; absent means `"message"` (backwards-compatible with pre-Increment 10 payloads). */
export function effectiveAckSource(ack: Pick<WizardStage["acknowledgement"], "source">): AckSource {
  return ack.source ?? "message";
}

/** True when the phase asks the customer to acknowledge a written note (source `"message"` or `"both"`). */
export function stageUsesNote(stage: Pick<WizardStage, "acknowledgement">): boolean {
  return stage.acknowledgement.policy !== "none" && effectiveAckSource(stage.acknowledgement) !== "policy";
}

/** True when the phase asks the customer to acknowledge a policy-centre document (source `"policy"` or `"both"`). */
export function stageUsesPolicy(stage: Pick<WizardStage, "acknowledgement">): boolean {
  return stage.acknowledgement.policy !== "none" && effectiveAckSource(stage.acknowledgement) !== "message";
}

/** Mirrors server `normalizeTypedName`: NFC, trimmed, inner whitespace collapsed, 2–120 code points, at least one letter, no control chars. */
export function normalizeTypedSignature(raw: string): string | null {
  const value = raw.normalize("NFC").replace(/\s+/gu, " ").trim();
  const length = [...value].length;
  if (length < 2 || length > 120) return null;
  if (/[\p{Cc}\p{Cf}]/u.test(value)) return null;
  if (!/\p{L}/u.test(value)) return null;
  return value;
}

/** Customer receipt href for an accepted order/phase policy. */
export function phaseReceiptHref(acceptancePublicId: string): string {
  return `/acceptance-receipts/${encodeURIComponent(acceptancePublicId)}`;
}

/* ------------------------------------------------------------------------------------------------------------
 * Increment 18 (R2, R8–R11): steps inside the current phase and phase-transition wording.
 * Steps appear in order: questions → upload documents → record or upload audio → one final step
 * ("Review and accept" when the phase asks for an acknowledgement, else "Review and submit").
 * ---------------------------------------------------------------------------------------------------------- */

/** Resolves the following phase for R9/R11 wording directly from server `workspace.next`. */
export function resolveNextPhase(workspace: WizardWorkspace, stage: WizardStage): NextPhaseInfo | null {
  return stage.key === workspace.currentStageKey ? workspace.next : null;
}

/** Q2: non-blocking warning pattern for customer-visible transition labels in workflow editor and publish dialog. */
export const CUSTOMER_TRANSITION_LABEL_WARNING_RE = /finish order|start phase/i;

/** S2a: hint shown under "Submit <stage.customerLabel>" when submitting completes the order. */
export const ORDER_COMPLETE_HINT = "This completes your order.";

export type ForwardWording = "complete" | "submit" | "continue" | null;

/**
 * Final-step button label and optional hint (O3 / N-28t).
 * Uses fixed client action verbs + verbatim server `stage.customerLabel` / `workspace.next.label`;
 * never derives phase digits from `stage.index` or `workspace.next.number`, and never renders "Finish order".
 */
export function finalPhaseAction(
  stageLabel: string,
  next: NextPhaseInfo | null,
  options?: { canSubmit?: boolean },
): { label: string; hint: string | null } {
  const name = stageLabel.trim() || "this phase";
  if (next === null) return { label: `Submit ${name}`, hint: ORDER_COMPLETE_HINT };
  if (next.opensImmediately && !options?.canSubmit) return { label: "Continue to the next phase", hint: null };
  const nextLabel = next.label.trim();
  return {
    label: `Submit ${name}`,
    hint: next.opensImmediately
      ? null
      : nextLabel
        ? `${nextLabel} opens after our team has reviewed this phase.`
        : "The next phase opens after our team has reviewed this phase.",
  };
}

/**
 * Format 1/2 derived-order final button label (O3 / N-28t):
 * - When the server marks the single transition as `forward: true`, uses system wording from `forwardWording`
 *   ("Continue to the next phase" for "continue", "Submit <stage.customerLabel>" for "submit" or "complete"), never the admin label.
 * - Otherwise uses the admin-written label when present, falling back to "Continue to the next phase" / "Submit <stage.customerLabel>".
 */
export function derivedPhaseActionLabel(
  actionLabel: string | null | undefined,
  hasNextPhase: boolean,
  stageLabel: string,
  options?: { forward?: boolean; forwardWording?: ForwardWording },
): string {
  const name = stageLabel.trim() || "this phase";
  const submitLabel = `Submit ${name}`;
  const systemLabel =
    options?.forwardWording === "continue"
      ? "Continue to the next phase"
      : options?.forwardWording === "submit" || options?.forwardWording === "complete"
        ? submitLabel
        : hasNextPhase
          ? "Continue to the next phase"
          : submitLabel;
  if (options?.forward) return systemLabel;
  const custom = actionLabel?.trim();
  if (custom) return custom;
  return systemLabel;
}

/** S2a hint for derived-order final button when the single forward transition targets a terminal non-cancel state. */
export function derivedPhaseActionHint(options?: { forward?: boolean; forwardWording?: ForwardWording }): string | null {
  return options?.forward && options.forwardWording === "complete" ? ORDER_COMPLETE_HINT : null;
}

/** Entry point wording for an open phase (O3 / N-28t / N-28v): fixed verb + current phase's customerLabel. */
export function openPhaseLabel(currentStageLabel: string): string {
  const name = currentStageLabel.trim() || "current phase";
  return `Open ${name}`;
}

export type WizardStepKey = "questions" | "documents" | "audio" | "review";

export const STEP_ORDER: readonly WizardStepKey[] = ["questions", "documents", "audio", "review"];

export const REVIEW_ACCEPT_TITLE = "Review and accept";

export const STEP_TITLE: Record<WizardStepKey, string> = {
  questions: "Questions",
  documents: "Upload documents",
  audio: "Record or upload audio",
  review: "Review and submit",
};

/** What one step needs, as far as the client can tell. `required` > 0 means Next waits until `provided` reaches it. */
export interface StepFacts {
  /** Accept: the phase asks for an acknowledgement (written note, policy document, or typed name). Other steps: the workflow asks for it and the customer may do it. */
  present: boolean;
  /** Accept: an acknowledgement must be ticked. Questions: unanswered required count. Uploads: minimum file count. */
  required: number;
  /** Accept: items completed. Questions: answered required. Uploads: files provided (current versions). */
  provided: number;
  /** Files selected or uploading but not finished; Next waits for them. */
  pending?: number;
  /** Explicit reason Next is blocked on this step (overrides default step message when set). */
  blockedReason?: string | null;
}

export interface StepInputs {
  accept: StepFacts;
  questions: StepFacts;
  documents: StepFacts;
  audio: StepFacts;
}

export interface WizardStep {
  key: WizardStepKey;
  title: string;
  /** Done for resuming and for the summary: required answers saved, at least the minimum (or one) file. */
  complete: boolean;
  /** Why Next or the final action is not available on this step, or null. */
  blockedReason: string | null;
}

/** "Step 2 of 4: Questions" — the heading of the shown step. */
export function stepTitle(step: WizardStep, index: number, total: number): string {
  return `Step ${index + 1} of ${total}: ${step.title}`;
}

function uploadBlock(facts: StepFacts, noun: "file" | "audio file"): string | null {
  if ((facts.pending ?? 0) > 0) return pendingUploadMessage(facts.pending ?? 0);
  const missing = facts.required - facts.provided;
  if (missing > 0) return missing === 1 ? `Upload 1 more ${noun} to continue.` : `Upload ${missing} more ${noun}s to continue.`;
  return null;
}

export function buildSteps(inputs: StepInputs): WizardStep[] {
  const steps: WizardStep[] = [];
  const { accept, questions, documents, audio } = inputs;
  if (questions.present) {
    const missing = Math.max(0, questions.required - questions.provided);
    steps.push({
      key: "questions", title: STEP_TITLE.questions, complete: missing === 0,
      blockedReason: missing === 0 ? null : missing === 1 ? "Answer the required question to continue." : `Answer the ${missing} required questions to continue.`,
    });
  }
  if (documents.present) {
    steps.push({ key: "documents", title: STEP_TITLE.documents, complete: documents.provided >= Math.max(1, documents.required) && !(documents.pending ?? 0), blockedReason: uploadBlock(documents, "file") });
  }
  if (audio.present) {
    steps.push({ key: "audio", title: STEP_TITLE.audio, complete: audio.provided >= Math.max(1, audio.required) && !(audio.pending ?? 0), blockedReason: uploadBlock(audio, "audio file") });
  }
  const reviewBlocked = accept.present
    ? (accept.blockedReason !== undefined
      ? accept.blockedReason
      : accept.provided >= accept.required
        ? null
        : "Tick the box to accept before you continue.")
    : null;
  steps.push({
    key: "review",
    title: accept.present ? REVIEW_ACCEPT_TITLE : STEP_TITLE.review,
    complete: false,
    blockedReason: reviewBlocked,
  });
  return steps;
}

/** Where to resume: the first step that is not done (the review step when everything before it is). */
export function resumeIndex(steps: readonly WizardStep[]): number {
  const index = steps.findIndex((s) => s.key !== "review" && !s.complete);
  return index === -1 ? steps.length - 1 : index;
}

/** Steps whose requirement is still open (they block the final Submit / Finish). Optional steps never block. */
export function openRequirements(steps: readonly WizardStep[]): WizardStep[] {
  return steps.filter((s) => s.key !== "review" && s.blockedReason !== null);
}

export type StepPolicyLike = {
  extensions: readonly string[];
  documentExtensions?: readonly string[];
  audioExtensions?: readonly string[];
};

const LEGACY_DOCUMENT_EXTENSIONS = new Set(["pdf", "png", "jpg", "jpeg", "docx"]);
const LEGACY_AUDIO_EXTENSIONS = new Set(["mp3", "m4a", "wav", "ogg", "webm", "mp4"]);

/** Server policy extensions for the step's kind ∩ (slot types when the slot restricts them). Empty means the step is not offered. */
export function stepExtensions(policy: StepPolicyLike, kind: "document" | "audio", slotTypes: readonly string[] = []): string[] {
  const norm = (e: string) => e.replace(/^\./, "").toLowerCase();
  const base = kind === "document"
    ? (policy.documentExtensions ?? policy.extensions.filter((e) => LEGACY_DOCUMENT_EXTENSIONS.has(norm(e))))
    : (policy.audioExtensions ?? policy.extensions.filter((e) => LEGACY_AUDIO_EXTENSIONS.has(norm(e))));
  const slotSet = new Set(slotTypes.map(norm));
  return base.filter((e) => slotSet.size === 0 || slotSet.has(norm(e)));
}

/** A key for the acceptance ticked in this browser tab (kept in memory), so returning to the phase resumes after "Review and accept". */
export function ackStorageKey(orderId: string, stageKey: string, textSha256: string | null): string {
  return `rp.wizard.ack.${orderId}.${stageKey}.${textSha256 ?? "none"}`;
}

/** Waiting screens: what happens next and the one useful action. */
export type WaitingKind = "payment" | "team" | "status_action" | "submitted" | "delivered" | "nothing" | "canceled";
