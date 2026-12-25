/**
 * D4 customer phase wizard — UI (package E, audit maintainer; D2.5 policy acknowledgement: engagement maintainer).
 * Pure view over `WizardWorkspace`: the container (`CustomerPhaseWizard`) supplies the workspace, `forPhase`
 * policy details, mutations and the action panels of other owners (questions: assurance; files: files maintainer).
 * The server enforces every rule; the client only shows them. Browser storage is never used.
 */
import { Upload } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { Link } from "wouter";
import type { StageActionKey } from "@shared/workflowStages";
import { SafePolicyText } from "@/lib/agreementGate";
import { safeError } from "@/lib/trpc";
import { Badge, Button, Callout, Card, Checkbox, DateTime, Dialog, Field, Input, OrderProgress, Skeleton, type Tone } from "@/ui";
import { StepWizard } from "./StepWizard";
import { WaitingScreen } from "./WaitingScreen";
import {
  ACCEPT_STEP_ERROR_CODES,
  CONSENT_RESET_CODES,
  POLICY_UNAVAILABLE_MESSAGE,
  STATE_LABEL,
  ackText,
  buildSteps,
  currentStage,
  effectiveAckSource,
  enabledActions,
  finalPhaseAction,
  isWritable,
  missingRequirementsFromCatalog,
  normalizeTypedSignature,
  openPhaseLabel,
  openRequirements,
  parseUnmetRequirementsDetails,
  pendingUploadMessage,
  phaseReceiptHref,
  progressStages,
  resolveNextPhase,
  resolveUnmetRequirementItems,
  resumeIndex,
  stageUsesNote,
  stageUsesPolicy,
  wizardErrorMessage,
  type AckSignatureMode,
  type PhasePolicyDetail,
  type PhasePolicyState,
  type PhaseRequirementsCatalog,
  type StageAckInput,
  type StagePolicyAckInput,
  type UnmetRequirementsDetails,
  type WaitingKind,
  type WizardStage,
  type WizardStepKey,
  type WizardWorkspace,
} from "./wizardModel";

/** A required question the customer has not answered yet (from `orders.questions.customerList`). */
export interface UnansweredQuestion { questionId: string; prompt: string }

const REOPENED_TEXT = "This phase was reopened. Make your changes, then continue.";
const TEXT_UPDATED_NOTICE = "The text to accept was updated. Please review the current version and accept it again.";

const STATE_TONE: Record<WizardStage["state"], Tone> = {
  future: "neutral", open: "info", submitted: "info", in_review: "info", accepted: "success", reopened: "warning",
};

/** Per-phase consent state held only in React memory; never written to browser storage or logs. */
interface PhaseConsentState {
  instanceKey: string;
  noteHash: string | null;
  noteTicked: boolean;
  policyKey: string | null;
  policyTicked: boolean;
  typedName: string;
}

function makeInstanceKey(orderId: string, stage: WizardStage): string {
  return `${orderId}:${stage.key}:${stage.state}:${stage.submittedAt ?? ""}`;
}

function makePolicyKey(policy: PhasePolicyDetail | null | undefined): string | null {
  return policy ? `${policy.versionId}:${policy.textSha256}` : null;
}

function resolveConsent(
  raw: PhaseConsentState | undefined,
  instanceKey: string,
  noteHash: string | null,
  policyKey: string | null,
): PhaseConsentState {
  if (!raw || raw.instanceKey !== instanceKey || raw.noteHash !== noteHash || raw.policyKey !== policyKey) {
    return { instanceKey, noteHash, noteTicked: false, policyKey, policyTicked: false, typedName: "" };
  }
  return raw;
}

/** Policy data is valid only when scoped to the exact `(orderId, stageKey)` being rendered (D2.8). */
function scopedPhasePolicy(phasePolicy: PhasePolicyState | null | undefined, orderId: string, stageKey: string): PhasePolicyState | null {
  if (!phasePolicy) return null;
  if (phasePolicy.orderId && phasePolicy.orderId !== orderId) return null;
  if (phasePolicy.stageKey && phasePolicy.stageKey !== stageKey) return null;
  return phasePolicy;
}

function stageConsentIdentity(
  workspace: WizardWorkspace,
  stage: WizardStage,
  phasePolicy: PhasePolicyState | null | undefined,
): { instanceKey: string; noteHash: string | null; policyKey: string | null } {
  const scoped = scopedPhasePolicy(phasePolicy, workspace.orderId, stage.key);
  return {
    instanceKey: makeInstanceKey(workspace.orderId, stage),
    noteHash: stageUsesNote(stage) ? stage.acknowledgement.textSha256 : null,
    policyKey: stageUsesPolicy(stage) ? makePolicyKey(scoped?.available ? scoped.policy : null) : null,
  };
}

export interface PhaseWizardProps {
  workspace: WizardWorkspace;
  /** Renders one enabled action inside the stage panel. `readOnly` is true for every non-writable stage. */
  renderAction: (action: StageActionKey, stage: WizardStage, readOnly: boolean) => ReactNode;
  /** Optional stage-level footer shown after the action panels on both open and locked stages (for example a phase ZIP download). */
  renderStageExtras?: (stage: WizardStage) => ReactNode;
  /** Optional "Files for this phase" block rendered inside the phase overview on every step and waiting screen (R3/R12). */
  renderPhaseOverviewFiles?: (stage: WizardStage) => ReactNode;
  /** Optional rich file rows for the final review step (R7: name, size, Download/Listen, Remove). */
  renderReviewFiles?: (kind: "documents" | "audio", stage: WizardStage) => ReactNode;
  /** Opens Order details -> Files and moves focus to its heading (R13). */
  allFilesHref?: string;
  onSeeAllFiles?: () => void;
  onNext: (stage: WizardStage) => Promise<void>;
  onSubmit: (stage: WizardStage, ack?: StageAckInput, policyAck?: StagePolicyAckInput) => Promise<void>;
  busy: boolean;
  /** Announced error from the last action (already mapped to a customer message). */
  error: string | null;
  /** Server reason code from the last failed action, when known. */
  errorCode?: string | null;
  /** Unmet requirement keys returned with `REQUIREMENTS_UNMET`, when present. */
  errorDetails?: UnmetRequirementsDetails | null;
  /** Incremented on each failed action so repeated identical errors still re-focus the alert. */
  errorToken?: number;
  /** Expected account name when `SIGNER_NAME_MISMATCH` was returned or provided by `forPhase`. */
  expectedSignerName?: string | null;
  /** Current phase policy details from `compliance.acceptance.forPhase`, scoped to `(orderId, stageKey)`. */
  phasePolicy?: PhasePolicyState | null;
  /** Current phase requirement definitions from `orders.requirements.forOrder`, when available. */
  phaseRequirements?: PhaseRequirementsCatalog | null;
  /** Files selected, uploading or with an unknown outcome in a phase, optionally for one kind (files maintainer's `onPendingChange`). */
  pendingUploads?: (stageKey: string, kind?: "document" | "audio") => number;
  /** Files the customer already uploaded in a phase (documents / audio), for the step state and the summary. */
  uploadCounts?: (stageKey: string) => { documents: number; audio: number; documentNames?: readonly string[]; audioNames?: readonly string[] };
  /** False while the data the steps depend on (questions, uploads, phase policy) is still loading; the steps resume once it is known. */
  factsReady?: (stage: WizardStage) => boolean;
  /** The single useful action on a waiting screen other than payment (for example the page's status actions). */
  waitingAction?: (kind: WaitingKind) => ReactNode;
  /** Shown when every phase is complete (for example "Download your deliverables"); a default message otherwise. */
  completion?: ReactNode;
  /** Required questions without a saved answer in a phase. */
  unansweredRequired?: (stage: WizardStage) => readonly UnansweredQuestion[];
  /** Questions configured or assigned to a phase (null when unknown). With 0 the Questions step is left out. */
  questionCount?: (stage: WizardStage) => number | null;
  /** Shown when the phase waits for payment: the pay-invoice link, or that the invoice is being prepared. */
  paymentAction?: ReactNode;
  /** Replaces the current phase's panel (derived workflows: the order-level wizard); earlier phases still open read-only. */
  currentBody?: ReactNode;
  /** Polite announcement of changes found when the workspace was read again. */
  announcement?: string | null;
  /** C1: external phase selection from the horizontal workspace stepper (opens that viewable phase). */
  requestedStageKey?: string | null;
  requestedStageToken?: number;
}

export function PhaseWizard({
  workspace,
  renderAction,
  renderStageExtras,
  renderPhaseOverviewFiles,
  renderReviewFiles,
  allFilesHref,
  onSeeAllFiles,
  onNext,
  onSubmit,
  busy,
  error,
  errorCode,
  errorDetails,
  errorToken,
  expectedSignerName,
  phasePolicy,
  phaseRequirements,
  pendingUploads,
  unansweredRequired,
  questionCount,
  uploadCounts,
  factsReady,
  paymentAction,
  waitingAction,
  completion,
  currentBody,
  announcement,
  requestedStageKey,
  requestedStageToken,
}: PhaseWizardProps) {
  const current = currentStage(workspace);
  const [viewKey, setViewKey] = useState<string | null>(() => {
    if (requestedStageKey && workspace.stages.some((s) => s.key === requestedStageKey && s.viewable)) {
      return requestedStageKey;
    }
    return null;
  });
  const [prevRequestedToken, setPrevRequestedToken] = useState(requestedStageToken);
  if (requestedStageToken !== prevRequestedToken) {
    setPrevRequestedToken(requestedStageToken);
    if (requestedStageKey) {
      const match = workspace.stages.find((s) => s.key === requestedStageKey && s.viewable);
      if (match) setViewKey(match.key);
    }
  }
  const [consents, setConsents] = useState<Record<string, PhaseConsentState>>({});
  const [pendingNotices, setPendingNotices] = useState<Record<string, boolean>>({});
  const [invalidationTokens, setInvalidationTokens] = useState<Record<string, number>>({});

  // Persist consent invalidation in parent state whenever note/policy identity changes or becomes unavailable,
  // even while viewing another phase, so A -> B -> A or A -> unavailable -> A can never resurrect prior ticks/signatures.
  let mutatedConsents: Record<string, PhaseConsentState> | null = null;
  const invalidatedStageKeys: string[] = [];
  const droppedNoticeKeys: string[] = [];
  for (const [stageKey, raw] of Object.entries(consents)) {
    const stageObj = workspace.stages.find((s) => s.key === stageKey);
    if (!stageObj || !isWritable(workspace, stageObj)) {
      mutatedConsents ??= { ...consents };
      delete mutatedConsents[stageKey];
      if (pendingNotices[stageKey]) droppedNoticeKeys.push(stageKey);
      continue;
    }
    const id = stageConsentIdentity(workspace, stageObj, phasePolicy);
    if (raw.instanceKey !== id.instanceKey || raw.noteHash !== id.noteHash || raw.policyKey !== id.policyKey) {
      const sameInstance = raw.instanceKey === id.instanceKey;
      const hadUserConsent = Boolean(raw.noteTicked || raw.policyTicked || raw.typedName.length > 0);
      mutatedConsents ??= { ...consents };
      delete mutatedConsents[stageKey];
      if (!sameInstance) {
        if (pendingNotices[stageKey]) droppedNoticeKeys.push(stageKey);
      } else if (hadUserConsent) {
        invalidatedStageKeys.push(stageKey);
      }
    }
  }
  if (mutatedConsents !== null) {
    setConsents(mutatedConsents);
  }
  if (invalidatedStageKeys.length > 0 || droppedNoticeKeys.length > 0) {
    const nextNotices = { ...pendingNotices };
    for (const k of droppedNoticeKeys) delete nextNotices[k];
    for (const k of invalidatedStageKeys) nextNotices[k] = true;
    setPendingNotices(nextNotices);
    if (invalidatedStageKeys.length > 0) {
      const nextTokens = { ...invalidationTokens };
      for (const k of invalidatedStageKeys) nextTokens[k] = (nextTokens[k] ?? 0) + 1;
      setInvalidationTokens(nextTokens);
    }
  }

  const wizardErrorSig = error ? `${errorCode ?? ""}:${error}` : null;
  const [seenWizardErrorSig, setSeenWizardErrorSig] = useState<string | null>(null);
  if (wizardErrorSig !== seenWizardErrorSig) {
    setSeenWizardErrorSig(wizardErrorSig);
    if (wizardErrorSig && errorCode && CONSENT_RESET_CODES.has(errorCode) && current) {
      if (current.key in consents) {
        const next = { ...consents };
        delete next[current.key];
        setConsents(next);
      }
      if (pendingNotices[current.key]) {
        const nextNotices = { ...pendingNotices };
        delete nextNotices[current.key];
        setPendingNotices(nextNotices);
      }
    }
  }
  /** Set when leaving the current phase would discard selected files (the panels unmount); bumps focus. */
  const [leaveBlock, setLeaveBlock] = useState(0);
  const [focusToken, setFocusToken] = useState(0);
  const doneRef = useRef<HTMLDivElement>(null);
  const show = (key: string | null) => { setViewKey(key); setFocusToken((n) => n + 1); };
  const after = (action: Promise<void>) => action.then(() => show(null));
  const viewed = workspace.stages.find((s) => s.key === viewKey && s.viewable) ?? current;
  useEffect(() => { if (focusToken && !viewed) doneRef.current?.focus(); }, [focusToken, viewed]);
  const headingId = useId();

  return (
    <section aria-labelledby={headingId} className="mb-6 flex min-w-0 flex-col gap-4">
      <h2 id={headingId} className="sr-only">Order phases</h2>
      <p role="status" aria-live="polite" className="sr-only">{announcement ?? ""}</p>
      <Card>
        <div className="p-4 sm:p-6">
          <OrderProgress
            percent={workspace.progress.percent}
            stages={progressStages(workspace)}
            currentIndex={workspace.progress.currentIndex}
            canceled={workspace.progress.canceled}
            onStageSelect={(key) => {
              const leaving = key !== workspace.currentStageKey && viewKey === null && current;
              if (leaving && (pendingUploads?.(current.key) ?? 0) > 0) { setLeaveBlock((n) => n + 1); return; }
              show(key === workspace.currentStageKey ? null : key);
            }}
          />
        </div>
      </Card>
      {workspace.progress.canceled ? (
        <Callout tone="info">This order was canceled. Progress is shown as it was; the phases can still be read.</Callout>
      ) : null}
      {currentBody && viewKey === null ? (
        currentBody
      ) : viewed ? (
        <StagePanel
          key={viewed.key}
          workspace={workspace}
          stage={viewed}
          isCurrent={viewed.key === workspace.currentStageKey}
          onBackToCurrent={current && viewed.key !== current.key ? () => show(null) : undefined}
          focusToken={focusToken}
          renderAction={renderAction}
          renderStageExtras={renderStageExtras}
          renderPhaseOverviewFiles={renderPhaseOverviewFiles}
          renderReviewFiles={renderReviewFiles}
          allFilesHref={allFilesHref}
          onSeeAllFiles={onSeeAllFiles}
          onNext={(s) => after(onNext(s))}
          onSubmit={(s, ack, policyAck) =>
            after(
              (policyAck ? onSubmit(s, ack, policyAck) : onSubmit(s, ack)).then(() => {
                setConsents((prev) => {
                  if (!(s.key in prev)) return prev;
                  const copy = { ...prev };
                  delete copy[s.key];
                  return copy;
                });
                setPendingNotices((prev) => {
                  if (!prev[s.key]) return prev;
                  const copy = { ...prev };
                  delete copy[s.key];
                  return copy;
                });
              }),
            )
          }
          busy={busy}
          error={error}
          errorCode={errorCode}
          errorDetails={errorDetails}
          errorToken={errorToken}
          expectedSignerName={expectedSignerName}
          phasePolicy={phasePolicy}
          phaseRequirements={phaseRequirements}
          consent={consents[viewed.key]}
          hasReloadNotice={Boolean(pendingNotices[viewed.key])}
          invalidationToken={invalidationTokens[viewed.key] ?? 0}
          onConsentChange={(next) => {
            setConsents((prev) => ({ ...prev, [viewed.key]: next }));
            setPendingNotices((prev) => {
              if (!prev[viewed.key]) return prev;
              const copy = { ...prev };
              delete copy[viewed.key];
              return copy;
            });
          }}
          pendingUploads={pendingUploads}
          unansweredRequired={unansweredRequired}
          questionCount={questionCount}
          uploadCounts={uploadCounts}
          factsReady={factsReady}
          paymentAction={paymentAction}
          waitingAction={waitingAction}
          leaveBlock={leaveBlock}
        />
      ) : (
        <div ref={doneRef} tabIndex={-1} className="outline-none">
          {completion ?? <Callout tone="success" title="All phases are complete">There is nothing more to do here. We'll let you know when your order moves on.</Callout>}
        </div>
      )}
    </section>
  );
}

function StagePanel({
  workspace,
  stage,
  isCurrent,
  onBackToCurrent,
  focusToken,
  renderAction,
  renderStageExtras,
  renderPhaseOverviewFiles,
  renderReviewFiles,
  allFilesHref,
  onSeeAllFiles,
  onNext,
  onSubmit,
  busy,
  error,
  errorCode,
  errorDetails,
  errorToken,
  expectedSignerName,
  phasePolicy,
  phaseRequirements,
  consent,
  hasReloadNotice,
  invalidationToken,
  onConsentChange,
  pendingUploads,
  unansweredRequired,
  questionCount,
  uploadCounts,
  factsReady,
  paymentAction,
  waitingAction,
  leaveBlock,
}: {
  workspace: WizardWorkspace;
  stage: WizardStage;
  isCurrent: boolean;
  onBackToCurrent?: () => void;
  focusToken: number;
  leaveBlock: number;
  consent: PhaseConsentState | undefined;
  hasReloadNotice: boolean;
  invalidationToken: number;
  onConsentChange: (next: PhaseConsentState) => void;
} & Omit<PhaseWizardProps, "workspace" | "announcement" | "completion" | "currentBody">) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (focusToken) headingRef.current?.focus(); }, [focusToken]);
  const writable = isWritable(workspace, stage);
  const actions = enabledActions(stage);
  const reopened = stage.state === "reopened" && writable;
  const working = writable && (stage.canNext || stage.canSubmit);
  const waiting = isCurrent && !working && stage.waitingOn ? stage.waitingOn : null;
  // Leaving the current phase from the stepper would discard selected files; the reason is shown and focused.
  const leaveRef = useRef<HTMLDivElement>(null);
  const seenLeave = useRef(leaveBlock);
  const [leaveShown, setLeaveShown] = useState(false);
  const [responseUploadOpen, setResponseUploadOpen] = useState(false);
  const responseUploadRef = useRef<HTMLDivElement>(null);
  const responseUploadTriggerRef = useRef<HTMLButtonElement>(null);
  const canUploadDocument = (stage as WizardStage & { canUploadDocument?: boolean }).canUploadDocument === true;
  const closeResponseUpload = () => {
    setResponseUploadOpen(false);
    requestAnimationFrame(() => responseUploadTriggerRef.current?.focus());
  };
  const toggleResponseUpload = () => {
    if (responseUploadOpen) {
      closeResponseUpload();
      return;
    }
    setResponseUploadOpen(true);
    requestAnimationFrame(() => responseUploadRef.current?.focus());
  };
  const pending = writable ? (pendingUploads?.(stage.key) ?? 0) : 0;
  useEffect(() => {
    if (leaveBlock === seenLeave.current) return;
    seenLeave.current = leaveBlock;
    setLeaveShown(true);
  }, [leaveBlock]);
  useEffect(() => { if (leaveShown) leaveRef.current?.focus(); }, [leaveShown, leaveBlock]);

  const evidence = !working && stage.state !== "reopened" ? (stage.acknowledgement.evidence ?? null) : null;
  const activeCurrent = currentStage(workspace);
  const backToCurrentText =
    activeCurrent && isWritable(workspace, activeCurrent)
      ? openPhaseLabel(activeCurrent.customerLabel)
      : "Back to the current phase";
  const overviewFiles = renderPhaseOverviewFiles
    ? renderPhaseOverviewFiles(stage)
    : stage.actions.teamFileReview
      ? (
        <div className="min-w-0">
          <h4 className="mb-2 text-sm font-semibold text-ink">Files from our team</h4>
          {renderAction("teamFileReview", stage, !writable)}
        </div>
      )
      : null;
  const filesInDecisionNotice = waiting === "status_action" && Boolean(overviewFiles);
  const hasPhaseOverview = Boolean(stage.contentMarkdown || (overviewFiles && !filesInDecisionNotice));
  const readOnlyActions = actions.filter((a) => a.key !== "teamFileReview");

  return (
    <Card>
      <div className="flex min-w-0 flex-col gap-4 p-4 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 ref={headingRef} tabIndex={-1} className="min-w-0 break-words text-lg font-semibold text-ink outline-none">
            {phaseHeading(stage, workspace.stages.length)}
          </h3>
          <Badge tone={STATE_TONE[stage.state]}>{STATE_LABEL[stage.state]}</Badge>
        </div>
        {onBackToCurrent ? (
          <div>
            <Button
              variant="link"
              onClick={onBackToCurrent}
              className="h-auto min-h-11 max-w-full whitespace-normal break-words text-left"
            >
              {backToCurrentText}
            </Button>
          </div>
        ) : null}
        {!isCurrent && stage.completed ? (
          <Callout tone="info">This phase is complete. You can read what you sent; an administrator can reopen it if something needs to change.</Callout>
        ) : null}
        {isCurrent && stage.locked && stage.state !== "accepted" ? (
          <Callout tone="info">
            You submitted this phase{stage.submittedAt ? <> on <DateTime value={stage.submittedAt} format="date" /></> : null}. It is locked while our team reviews it.
          </Callout>
        ) : null}
        {evidence ? (
          <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 break-words text-sm text-body [overflow-wrap:anywhere]">
            <span>
              You accepted {evidence.policyTitle ?? "Policy"}, version {evidence.versionNumber} on{" "}
              <DateTime value={evidence.acceptedAt} format="date" />
            </span>
            {evidence.acceptancePublicId ? (
              <Link
                href={phaseReceiptHref(evidence.acceptancePublicId)}
                className="font-medium text-action underline underline-offset-2"
              >
                View receipt
              </Link>
            ) : null}
          </p>
        ) : null}
        {stage.review?.outcome === "changes_requested" ? (
          <Callout tone="warning" title="Changes requested">
            {stage.review.note ? <p className="ph-no-capture whitespace-pre-line break-words" data-clarity-mask="true">{stage.review.note}</p> : <p>Our team asked for changes in this phase.</p>}
            {stage.reopenNeeded || stage.locked ? (
              <p className="mt-1">Our team will reopen this phase so you can make the changes. You don't need to do anything until then.</p>
            ) : null}
            {!stage.locked && reopened ? <p className="mt-1">Our team asked for changes. Update this phase and submit it again.</p> : null}
            {!stage.locked && canUploadDocument && waiting !== "status_action" ? (
              <div className="mt-3">
                <Button
                  ref={responseUploadTriggerRef}
                  size="sm"
                  variant="secondary"
                  leadingIcon={<Upload aria-hidden="true" />}
                  aria-expanded={responseUploadOpen}
                  onClick={toggleResponseUpload}
                >
                  Upload a response
                </Button>
              </div>
            ) : null}
          </Callout>
        ) : null}
        {stage.review?.outcome === "changes_requested" && !stage.locked && canUploadDocument && waiting !== "status_action" && responseUploadOpen ? (
          <section
            ref={responseUploadRef}
            tabIndex={-1}
            aria-label="Upload a response"
            className="flex min-w-0 flex-col gap-3 rounded-[var(--radius-control)] border border-line bg-surface p-4 outline-none"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-base font-semibold text-ink">Upload a response</h4>
              <Button size="sm" variant="ghost" onClick={closeResponseUpload}>
                Hide upload panel
              </Button>
            </div>
            {renderAction("uploadDocuments", stage, false)}
          </section>
        ) : null}
        {/* An earlier acceptance of a reopened phase belongs in the order history, not next to the reopened notice. */}
        {stage.review?.outcome === "accepted" && stage.state !== "reopened" ? <Callout tone="success">Our team accepted this phase.</Callout> : null}
        {reopened && stage.review?.outcome !== "changes_requested" ? <Callout tone="warning">{REOPENED_TEXT}</Callout> : null}
        {workspace.orderLocked ? <Callout tone="info">The order is locked, so nothing can be changed right now.</Callout> : null}
        {leaveShown && pending > 0 ? (
          <div ref={leaveRef} tabIndex={-1} className="outline-none">
            <Callout tone="warning">{pendingUploadMessage(pending)}</Callout>
          </div>
        ) : null}

        {hasPhaseOverview ? (
          <section
            aria-label="Phase overview"
            className="flex min-w-0 flex-col gap-4 rounded-[var(--radius-control)] border border-line bg-surface-subtle/50 p-4"
          >
            {stage.contentMarkdown ? (
              <div className="min-w-0 break-words">
                <h4 className="mb-2 text-sm font-semibold text-ink">Instructions</h4>
                <SafePolicyText bodyText={stage.contentMarkdown} format="safe_markdown" />
              </div>
            ) : null}
            {!filesInDecisionNotice ? overviewFiles : null}
          </section>
        ) : null}

        {working ? (
          factsReady && !factsReady(stage) ? (
            <div role="status" aria-label="Loading the steps of this phase"><Skeleton lines={4} /></div>
          ) : (
            <CurrentPhaseSteps
              workspace={workspace}
              stage={stage}
              renderAction={renderAction}
              renderStageExtras={renderStageExtras}
              renderReviewFiles={renderReviewFiles}
              onNext={onNext}
              onSubmit={onSubmit}
              busy={busy}
              error={error}
              errorCode={errorCode}
              errorDetails={errorDetails}
              errorToken={errorToken}
              expectedSignerName={expectedSignerName}
              phasePolicy={phasePolicy}
              phaseRequirements={phaseRequirements}
              consent={consent}
              hasReloadNotice={hasReloadNotice}
              invalidationToken={invalidationToken}
              onConsentChange={onConsentChange}
              pendingUploads={pendingUploads}
              unansweredRequired={unansweredRequired}
              questionCount={questionCount}
              uploadCounts={uploadCounts}
            />
          )
        ) : waiting ? (
          <>
            <WaitingScreen
              kind={waiting}
              headingLevel={4}
              nextLabel={nextPhaseLabel(workspace, stage)}
              decisionMessage={waiting === "status_action" ? stage.decisionMessage ?? null : null}
              files={filesInDecisionNotice ? overviewFiles : undefined}
              allFilesHref={waiting === "status_action" ? allFilesHref : undefined}
              onSeeAllFiles={waiting === "status_action" ? onSeeAllFiles : undefined}
              action={
                waiting === "payment" ? (
                  paymentAction
                ) : waiting === "status_action" && canUploadDocument ? (
                  <div className="flex flex-wrap items-center gap-2">
                    {waitingAction?.(waiting)}
                    <Button
                      ref={responseUploadTriggerRef}
                      variant="secondary"
                      leadingIcon={<Upload aria-hidden="true" />}
                      aria-expanded={responseUploadOpen}
                      onClick={toggleResponseUpload}
                    >
                      Upload a response
                    </Button>
                  </div>
                ) : (
                  waitingAction?.(waiting)
                )
              }
            />
            {waiting === "status_action" && canUploadDocument && responseUploadOpen ? (
              <section
                ref={responseUploadRef}
                tabIndex={-1}
                aria-label="Upload a response"
                className="flex min-w-0 flex-col gap-3 rounded-[var(--radius-control)] border border-line bg-surface p-4 outline-none"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h4 className="text-base font-semibold text-ink">Upload a response</h4>
                  <Button size="sm" variant="ghost" onClick={closeResponseUpload}>
                    Hide upload panel
                  </Button>
                </div>
                {renderAction("uploadDocuments", stage, false)}
              </section>
            ) : null}
            {error ? <Callout tone="danger" live="assertive">{error}</Callout> : null}
          </>
        ) : (
          <>
            {readOnlyActions.map((a) => (
              <div key={a.key} className="min-w-0 border-t border-line pt-4">
                {/* The questions panel brings its own heading (level 4, set by the container). */}
                {a.key === "answerQuestions" ? null : <h4 className="mb-2 text-base font-semibold text-ink">{a.title}</h4>}
                {renderAction(a.key, stage, true)}
              </div>
            ))}
            {renderStageExtras ? renderStageExtras(stage) : null}
            {error ? <Callout tone="danger" live="assertive">{error}</Callout> : null}
          </>
        )}
      </div>
    </Card>
  );
}

/** "Phase 2 of 3: Synthesis" — distinct from the steps inside a phase ("Step 1 of 4: Review and accept"). */
export function phaseHeading(stage: WizardStage, total: number): string {
  return `Phase ${stage.index + 1} of ${total}: ${stage.customerLabel}`;
}

/** The label of the phase after `stage`, for "what happens next". */
function nextPhaseLabel(workspace: WizardWorkspace, stage: WizardStage): string | null {
  return workspace.stages.find((s) => s.index === stage.index + 1)?.customerLabel ?? null;
}

interface AckEvaluation {
  usesNote: boolean;
  usesPolicy: boolean;
  policyAvailable: boolean;
  policyUnavailableRequired: boolean;
  policyDetail: PhasePolicyDetail | null;
  signatureMode: AckSignatureMode;
  needsTypedName: boolean;
  typedValid: string | null;
  acceptPresent: boolean;
  requiredCount: number;
  providedCount: number;
  blockedReason: string | null;
  anyAccepted: boolean;
}

function evaluateAcknowledgement(
  stage: WizardStage,
  scopedPolicy: PhasePolicyState | null,
  consent: PhaseConsentState,
): AckEvaluation {
  const ackPolicy = stage.acknowledgement.policy;
  const usesNote = stageUsesNote(stage);
  const usesPolicy = stageUsesPolicy(stage);
  const policyDetail = usesPolicy && scopedPolicy?.available && scopedPolicy.policy ? scopedPolicy.policy : null;
  const policyAvailable = policyDetail !== null;
  const policyUnavailableRequired = usesPolicy && ackPolicy === "required" && !policyAvailable;
  const signatureMode: AckSignatureMode =
    scopedPolicy?.signatureMode ?? stage.acknowledgement.policyDocument?.signatureMode ?? "checkbox";
  const typedValid = normalizeTypedSignature(consent.typedName);
  const needsTypedName = policyAvailable && signatureMode === "typed_name" && (ackPolicy === "required" || consent.policyTicked);

  // Optional + unavailable: the policy part is left out so the phase can still submit (D2.3).
  // Increment 18 (R2): instructions and team files live in the phase overview, so the final step is
  // titled "Review and accept" only when the phase asks for an interactive acknowledgement.
  const activePolicyPart = usesPolicy && (policyAvailable || ackPolicy === "required");
  const acceptPresent = usesNote || activePolicyPart;

  if (policyUnavailableRequired) {
    return {
      usesNote,
      usesPolicy,
      policyAvailable,
      policyUnavailableRequired,
      policyDetail,
      signatureMode,
      needsTypedName: false,
      typedValid,
      acceptPresent: true,
      requiredCount: 1,
      providedCount: 0,
      blockedReason: POLICY_UNAVAILABLE_MESSAGE,
      anyAccepted: false,
    };
  }

  let requiredCount = 0;
  let providedCount = 0;
  let missingBoxes = 0;

  if (ackPolicy === "required") {
    if (usesNote) {
      requiredCount += 1;
      if (consent.noteTicked) providedCount += 1;
      else missingBoxes += 1;
    }
    if (policyAvailable) {
      requiredCount += 1;
      if (consent.policyTicked) providedCount += 1;
      else missingBoxes += 1;
    }
  }

  let blockedReason: string | null = null;
  if (missingBoxes > 1) {
    blockedReason = "Tick both boxes to accept before you continue.";
  } else if (missingBoxes === 1) {
    blockedReason = "Tick the box to accept before you continue.";
  } else if (needsTypedName && !typedValid) {
    blockedReason = ackPolicy === "optional"
      ? "Type your full name to sign the optional policy, or untick its box."
      : "Type your full name to continue.";
  }

  const anyAccepted = (usesNote && consent.noteTicked) || (policyAvailable && consent.policyTicked && (!needsTypedName || Boolean(typedValid)));

  return {
    usesNote,
    usesPolicy,
    policyAvailable,
    policyUnavailableRequired,
    policyDetail,
    signatureMode,
    needsTypedName,
    typedValid,
    acceptPresent,
    requiredCount,
    providedCount,
    blockedReason,
    anyAccepted,
  };
}

/** The steps of the current, writable phase: accept → questions → documents → audio → review and submit. */
function CurrentPhaseSteps({
  workspace,
  stage,
  renderAction,
  renderStageExtras,
  renderReviewFiles,
  onNext,
  onSubmit,
  busy,
  error,
  errorCode,
  errorDetails,
  errorToken,
  expectedSignerName,
  phasePolicy,
  phaseRequirements,
  consent: rawConsent,
  hasReloadNotice,
  invalidationToken,
  onConsentChange,
  pendingUploads,
  unansweredRequired,
  questionCount,
  uploadCounts,
}: {
  workspace: WizardWorkspace;
  stage: WizardStage;
  consent: PhaseConsentState | undefined;
  hasReloadNotice: boolean;
  invalidationToken: number;
  onConsentChange: (next: PhaseConsentState) => void;
} & Pick<
  PhaseWizardProps,
  | "renderAction"
  | "renderStageExtras"
  | "renderReviewFiles"
  | "onNext"
  | "onSubmit"
  | "busy"
  | "error"
  | "errorCode"
  | "errorDetails"
  | "errorToken"
  | "expectedSignerName"
  | "phasePolicy"
  | "phaseRequirements"
  | "pendingUploads"
  | "unansweredRequired"
  | "questionCount"
  | "uploadCounts"
>) {
  const scoped = scopedPhasePolicy(phasePolicy, workspace.orderId, stage.key);
  const { instanceKey, noteHash, policyKey } = stageConsentIdentity(workspace, stage, phasePolicy);
  const consent = resolveConsent(rawConsent, instanceKey, noteHash, policyKey);

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [typedTouched, setTypedTouched] = useState(false);
  const [stepRequest, setStepRequest] = useState<{ key: WizardStepKey; token: number } | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [localErrorDetails, setLocalErrorDetails] = useState<UnmetRequirementsDetails | null>(null);
  const [localErrorToken, setLocalErrorToken] = useState(0);
  const summaryRef = useRef<HTMLDivElement>(null);
  const reloadNoticeRef = useRef<HTMLDivElement>(null);
  const noteCheckboxId = useId();
  const policyCheckboxId = useId();
  const typedInputId = useId();

  // Whenever note/policy identity changes or parent invalidates stored consent, close any open confirm modal,
  // clear touched state, and bring the user to the final "Review and accept" step when their prior consent was wiped.
  const [prevSnapshot, setPrevSnapshot] = useState({ instanceKey, noteHash, policyKey, invalidationToken });
  if (
    prevSnapshot.instanceKey !== instanceKey ||
    prevSnapshot.noteHash !== noteHash ||
    prevSnapshot.policyKey !== policyKey ||
    prevSnapshot.invalidationToken !== invalidationToken
  ) {
    const invalidated = prevSnapshot.invalidationToken !== invalidationToken;
    setPrevSnapshot({ instanceKey, noteHash, policyKey, invalidationToken });
    setTypedTouched(false);
    setConfirmOpen(false);
    if (invalidated) {
      setStepRequest((prev) => ({ key: "review", token: (prev?.token ?? 0) + 1 }));
    }
  }

  const evalAck = evaluateAcknowledgement(stage, scoped, consent);
  const showReloadNotice = hasReloadNotice && !error && !evalAck.policyUnavailableRequired;

  useEffect(() => {
    if (showReloadNotice) reloadNoticeRef.current?.focus();
  }, [showReloadNotice, invalidationToken]);

  // When a submit fails on an acknowledgement / changed-text code, clear touched state and reveal the final step.
  const currentErrorSignature = error ? `${errorCode ?? ""}:${error}` : null;
  const [seenErrorSig, setSeenErrorSig] = useState<string | null>(null);
  if (currentErrorSignature !== seenErrorSig) {
    setSeenErrorSig(currentErrorSignature);
    if (currentErrorSignature) {
      if (errorCode && CONSENT_RESET_CODES.has(errorCode)) {
        setTypedTouched(false);
      }
      if (errorCode && ACCEPT_STEP_ERROR_CODES.has(errorCode)) {
        setStepRequest((prev) => ({ key: "review", token: (prev?.token ?? 0) + 1 }));
      }
    }
  }

  // R4: acknowledgement error codes send the customer to the final step and focus the first invalid field.
  useEffect(() => {
    if (!error || !errorCode || !ACCEPT_STEP_ERROR_CODES.has(errorCode)) return;
    let targetId: string | null = null;
    if (errorCode === "ACK_REQUIRED" || (errorCode === "ACK_TEXT_CHANGED" && evalAck.usesNote)) {
      targetId = noteCheckboxId;
    } else if (errorCode === "ACK_POLICY_REQUIRED" || (errorCode === "POLICY_TEXT_CHANGED" && evalAck.policyAvailable)) {
      targetId = policyCheckboxId;
    } else if (errorCode === "TYPED_NAME_REQUIRED" || errorCode === "SIGNER_NAME_MISMATCH") {
      targetId = typedInputId;
    }
    if (targetId) {
      document.getElementById(targetId)?.focus();
    }
  }, [error, errorCode, evalAck.usesNote, evalAck.policyAvailable, noteCheckboxId, policyCheckboxId, typedInputId]);

  const unanswered = stage.actions.answerQuestions ? (unansweredRequired?.(stage) ?? []) : [];
  const counts = uploadCounts?.(stage.key) ?? { documents: 0, audio: 0 };
  const steps = buildSteps({
    accept: {
      present: evalAck.acceptPresent,
      required: evalAck.requiredCount,
      provided: evalAck.providedCount,
      blockedReason: evalAck.blockedReason,
    },
    questions: { present: stage.actions.answerQuestions && (questionCount?.(stage) ?? 1) > 0, required: unanswered.length, provided: 0 },
    documents: { present: stage.actions.uploadDocuments, required: 0, provided: counts.documents, pending: pendingUploads?.(stage.key, "document") ?? 0 },
    audio: { present: stage.actions.recordAudio || stage.actions.uploadAudio, required: 0, provided: counts.audio, pending: pendingUploads?.(stage.key, "audio") ?? 0 },
  });
  const [initialIndex] = useState(() => {
    if (hasReloadNotice) return steps.length - 1;
    return resumeIndex(steps);
  });
  const open = openRequirements(steps);
  const reviewStep = steps[steps.length - 1];
  const usesSubmit = stage.canSubmit;
  const locksPhase = stage.progression === "submit_lock";
  const nextPhase = resolveNextPhase(workspace, stage);
  const finalAction = finalPhaseAction(stage.customerLabel, nextPhase, { canSubmit: stage.canSubmit });

  const ackPayload: StageAckInput | undefined =
    evalAck.usesNote && consent.noteTicked && noteHash ? { accepted: true, textSha256: noteHash } : undefined;
  const policyAckPayload: StagePolicyAckInput | undefined =
    evalAck.policyDetail && consent.policyTicked && (!evalAck.needsTypedName || evalAck.typedValid)
      ? {
          policyVersionId: evalAck.policyDetail.versionId,
          textSha256: evalAck.policyDetail.textSha256,
          ...(evalAck.signatureMode === "typed_name" && evalAck.typedValid ? { typedName: evalAck.typedValid } : {}),
        }
      : undefined;

  const displayedExpectedName = expectedSignerName ?? scoped?.expectedSignerName ?? null;
  const primaryErrorStep = errorCode && ACCEPT_STEP_ERROR_CODES.has(errorCode) ? ("review" as const) : undefined;
  const preClickMissing = missingRequirementsFromCatalog(phaseRequirements, stage);

  const renderStep = (key: WizardStepKey): ReactNode => {
    switch (key) {
      case "questions":
        return renderAction("answerQuestions", stage, false);
      case "documents":
        return renderAction("uploadDocuments", stage, false);
      case "audio":
        return (
          <div className="flex min-w-0 flex-col gap-4">
            {stage.actions.recordAudio ? (
              <div className="min-w-0">
                {stage.actions.uploadAudio ? <h5 className="mb-2 text-sm font-semibold text-ink">Record audio</h5> : null}
                {renderAction("recordAudio", stage, false)}
              </div>
            ) : null}
            {stage.actions.uploadAudio ? (
              <div className="min-w-0">
                {stage.actions.recordAudio ? <h5 className="mb-2 text-sm font-semibold text-ink">Upload audio</h5> : null}
                {renderAction("uploadAudio", stage, false)}
              </div>
            ) : null}
          </div>
        );
      case "review":
        return (
          <div className="flex min-w-0 flex-col gap-4">
            {showReloadNotice ? (
              <div ref={reloadNoticeRef} tabIndex={-1} className="outline-none">
                <Callout tone="warning">{TEXT_UPDATED_NOTICE}</Callout>
              </div>
            ) : null}
            {steps.length > 1 ? (
              <ul className="grid min-w-0 gap-2" aria-label="What you provided">
                {steps.filter((s) => s.key !== "review").map((s) => (
                  <li key={s.key} className="min-w-0 rounded-[var(--radius-control)] border border-line p-3">
                    <div className="flex min-w-0 flex-col gap-0.5 sm:flex-row sm:justify-between sm:gap-3">
                      <span className="font-medium text-ink">{s.title}</span>
                      <span className="break-words text-sm text-body">
                        {summaryLine(s.key, s.complete, {
                          unanswered: unanswered.length,
                          documents: counts.documents,
                          audio: counts.audio,
                        })}
                      </span>
                    </div>
                    {s.key === "documents"
                      ? (renderReviewFiles ? renderReviewFiles("documents", stage) : <ReviewFileNames names={counts.documentNames} label={`${s.title}: files`} />)
                      : null}
                    {s.key === "audio"
                      ? (renderReviewFiles ? renderReviewFiles("audio", stage) : <ReviewFileNames names={counts.audioNames} label={`${s.title}: files`} />)
                      : null}
                  </li>
                ))}
              </ul>
            ) : null}
            {preClickMissing.length > 0 ? (
              <Callout tone="warning" title="Still needed before you continue">
                <ul className="ml-5 list-disc">
                  {preClickMissing.map((item) => (
                    <li key={`${item.kind}:${item.key}`} className="break-words">
                      {item.step && item.step !== "review" ? (
                        <Button
                          variant="link"
                          onClick={() => setStepRequest((prev) => ({ key: item.step!, token: (prev?.token ?? 0) + 1 }))}
                        >
                          {item.label}
                        </Button>
                      ) : (
                        item.label
                      )}
                    </li>
                  ))}
                </ul>
              </Callout>
            ) : null}
            {renderStageExtras ? renderStageExtras(stage) : null}
            {evalAck.acceptPresent ? (
              <PhaseAcknowledgementFields
                stage={stage}
                evalAck={evalAck}
                headingLevel={5}
                noteCheckboxId={noteCheckboxId}
                policyCheckboxId={policyCheckboxId}
                typedInputId={typedInputId}
                noteTicked={consent.noteTicked}
                onNoteTickedChange={(on) => {
                  onConsentChange({ ...consent, noteTicked: on });
                }}
                policyTicked={consent.policyTicked}
                onPolicyTickedChange={(on) => {
                  onConsentChange({ ...consent, policyTicked: on });
                }}
                typedName={consent.typedName}
                onTypedNameChange={(val) => {
                  onConsentChange({ ...consent, typedName: val });
                }}
                onTypedBlur={() => setTypedTouched(true)}
                expectedSignerName={displayedExpectedName}
                mismatchExpectedName={errorCode === "SIGNER_NAME_MISMATCH" ? displayedExpectedName : null}
                noteError={errorCode === "ACK_REQUIRED" && !consent.noteTicked ? "Please tick the box to confirm." : undefined}
                policyError={errorCode === "ACK_POLICY_REQUIRED" && !consent.policyTicked ? "Please tick the box to accept this policy." : undefined}
                typedError={
                  errorCode === "SIGNER_NAME_MISMATCH" && error
                    ? error
                    : (errorCode === "TYPED_NAME_REQUIRED" || typedTouched) && evalAck.needsTypedName && !evalAck.typedValid
                      ? "Enter your full name to sign."
                      : undefined
                }
              />
            ) : null}
            {locksPhase ? (
              <p className="text-sm text-body">
                When you submit, this phase is locked. You can still read what you sent; an administrator can reopen it if something needs to change.
              </p>
            ) : nextPhase?.opensImmediately ? (
              <p className="text-sm text-body">When you continue, the next phase opens right away.</p>
            ) : !finalAction.hint ? (
              <p className="text-sm text-body">When you submit, your order moves on.</p>
            ) : null}
          </div>
        );
    }
  };

  const finalDisabledReason = evalAck.policyUnavailableRequired
    ? POLICY_UNAVAILABLE_MESSAGE
    : open.length
      ? "Complete the steps marked Not done first."
      : (reviewStep?.blockedReason ?? null);

  const effectiveError = error ?? localError;
  const effectiveErrorDetails = error ? errorDetails : localErrorDetails;
  const effectiveErrorToken = (errorToken ?? 0) + localErrorToken;
  const unmetItems = resolveUnmetRequirementItems(effectiveErrorDetails, stage, phaseRequirements);

  const handleActionFailure = (cause: unknown) => {
    const safe = safeError(cause);
    const code = safe?.reasonCode;
    setLocalError(wizardErrorMessage(code, safe?.safeMessage));
    setLocalErrorDetails(code === "REQUIREMENTS_UNMET" ? parseUnmetRequirementsDetails(safe?.details) : null);
    setLocalErrorToken((n) => n + 1);
  };

  const handleNext = async () => {
    setLocalError(null);
    setLocalErrorDetails(null);
    try {
      await onNext(stage);
    } catch (cause) {
      handleActionFailure(cause);
    }
  };

  const handleConfirm = async () => {
    setLocalError(null);
    setLocalErrorDetails(null);
    try {
      await (policyAckPayload ? onSubmit(stage, ackPayload, policyAckPayload) : onSubmit(stage, ackPayload));
      setConfirmOpen(false);
    } catch (cause) {
      setConfirmOpen(false);
      handleActionFailure(cause);
    }
  };

  return (
    <>
      <StepWizard
        label={`Steps in ${stage.customerLabel}`}
        steps={steps}
        initialIndex={initialIndex}
        renderStep={renderStep}
        summaryRef={summaryRef}
        activeStepRequest={stepRequest}
        errorToken={effectiveErrorToken}
        errors={
          effectiveError
            ? [
                { message: effectiveError, ...(primaryErrorStep ? { step: primaryErrorStep } : {}) },
                ...unmetItems.map((item) => ({ message: item.label, ...(item.step ? { step: item.step } : {}) })),
                ...open.map((s) => ({ message: `${s.title}: ${s.blockedReason ?? ""}`, step: s.key })),
              ]
            : []
        }
        final={{
          label: finalAction.label,
          hint: finalAction.hint,
          busy,
          disabledReason: finalDisabledReason,
          run: () => (usesSubmit ? setConfirmOpen(true) : void handleNext()),
        }}
      />
      <SubmitConfirmDialog
        open={confirmOpen}
        stage={stage}
        actionLabel={finalAction.label}
        actionHint={finalAction.hint}
        busy={busy}
        returnFocusRef={summaryRef}
        onCancel={() => setConfirmOpen(false)}
        onConfirm={handleConfirm}
      />
    </>
  );
}

/** File names under a step in "Review and submit". */
function ReviewFileNames({ names, label }: { names?: readonly string[]; label: string }) {
  if (!names?.length) return null;
  return (
    <ul aria-label={label} className="mt-1 grid min-w-0 gap-0.5 text-sm text-body">
      {names.map((name, i) => <li key={`${i}:${name}`} className="min-w-0 [overflow-wrap:anywhere]">{name}</li>)}
    </ul>
  );
}

function summaryLine(
  key: WizardStepKey,
  complete: boolean,
  f: {
    unanswered: number;
    documents: number;
    audio: number;
  },
): string {
  const files = (n: number, noun: string) => (n === 0 ? `No ${noun}s uploaded yet` : n === 1 ? `1 ${noun} uploaded` : `${n} ${noun}s uploaded`);
  switch (key) {
    case "questions":
      return complete ? "All required questions answered" : f.unanswered === 1 ? "1 required question not answered" : `${f.unanswered} required questions not answered`;
    case "documents":
      return files(f.documents, "file");
    case "audio":
      return files(f.audio, "audio file");
    case "review":
      return "";
  }
}

/** Shared policy + note + typed-name fields rendered in "Review and accept" and in `AcknowledgementDialog`. */
function PhaseAcknowledgementFields({
  stage,
  evalAck,
  headingLevel,
  noteTicked,
  onNoteTickedChange,
  policyTicked,
  onPolicyTickedChange,
  typedName,
  onTypedNameChange,
  onTypedBlur,
  expectedSignerName,
  mismatchExpectedName,
  noteCheckboxId,
  policyCheckboxId,
  typedInputId,
  noteError,
  policyError,
  typedError,
}: {
  stage: WizardStage;
  evalAck: AckEvaluation;
  headingLevel: 3 | 5;
  noteTicked: boolean;
  onNoteTickedChange: (checked: boolean) => void;
  policyTicked: boolean;
  onPolicyTickedChange: (checked: boolean) => void;
  typedName: string;
  onTypedNameChange: (value: string) => void;
  onTypedBlur?: () => void;
  expectedSignerName?: string | null;
  mismatchExpectedName?: string | null;
  noteCheckboxId?: string;
  policyCheckboxId?: string;
  typedInputId?: string;
  noteError?: string;
  policyError?: string;
  typedError?: string;
}) {
  const autoId = useId().replace(/:/g, "");
  const ackPolicy = stage.acknowledgement.policy;
  const source = effectiveAckSource(stage.acknowledgement);
  const Heading = headingLevel === 3 ? "h3" : "h5";
  const policy = evalAck.policyDetail;

  if (ackPolicy === "none") return null;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {evalAck.policyUnavailableRequired ? (
        <Callout tone="warning">{POLICY_UNAVAILABLE_MESSAGE}</Callout>
      ) : null}

      {policy ? (
        <div className="flex min-w-0 flex-col gap-3">
          <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-2">
            <Heading className="min-w-0 break-words text-sm font-semibold text-ink [overflow-wrap:anywhere]">
              {policy.title}
            </Heading>
            <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted">
              <Badge tone="neutral">Version {policy.versionNumber}</Badge>
              <span className="break-words">
                Effective <DateTime value={policy.effectiveAt} format="date" />
              </span>
            </div>
          </div>

          <div
            role="region"
            aria-label={`${policy.title}, full text`}
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Allow keyboard scrolling of the bounded policy text (WCAG 2.1.1).
            tabIndex={0}
            className="max-h-72 min-w-0 overflow-y-auto rounded-[var(--radius-control)] border border-line bg-surface-sunken p-3 sm:p-4 [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
          >
            <SafePolicyText bodyText={policy.text} format={policy.contentFormat} />
          </div>

          <div className="min-w-0">
            <a
              href="/policies"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-11 min-w-0 items-center break-words text-sm font-medium text-action underline underline-offset-2 [overflow-wrap:anywhere]"
            >
              Open in Policies &amp; Agreements (opens in a new tab)
            </a>
          </div>

          <Checkbox
            id={policyCheckboxId ?? `ack-policy-${autoId}`}
            label={
              ackPolicy === "required"
                ? `I have read and accept ${policy.title}, version ${policy.versionNumber}`
                : `I have read and accept ${policy.title}, version ${policy.versionNumber} (optional)`
            }
            checked={policyTicked}
            onCheckedChange={(v) => onPolicyTickedChange(v === true)}
            required={ackPolicy === "required"}
            error={policyError}
          />
        </div>
      ) : null}

      {evalAck.usesNote && !evalAck.policyUnavailableRequired ? (
        <div className={`flex min-w-0 flex-col gap-2${source === "both" && policy ? " border-t border-line pt-3" : ""}`}>
          <p className="whitespace-pre-line break-words text-body [overflow-wrap:anywhere]">{ackText(stage)}</p>
          <Checkbox
            id={noteCheckboxId ?? `ack-note-${autoId}`}
            label={ackPolicy === "required" ? "I have read and accept this" : "I have read this (optional)"}
            checked={noteTicked}
            onCheckedChange={(v) => onNoteTickedChange(v === true)}
            required={ackPolicy === "required"}
            error={noteError}
          />
        </div>
      ) : null}

      {policy && evalAck.signatureMode === "typed_name" ? (
        <div className="flex min-w-0 flex-col gap-1.5">
          <Field
            id={typedInputId ?? `ack-name-${autoId}`}
            label="Type your full name"
            hint={
              expectedSignerName
                ? `Expected account name: ${expectedSignerName}. Your typed name is recorded with your acceptance.`
                : ackPolicy === "optional"
                  ? "Required if you tick the policy box above."
                  : "Your typed name is recorded with your acceptance."
            }
            required={ackPolicy === "required" || policyTicked}
            error={typedError}
          >
            <Input
              value={typedName}
              onChange={(e) => onTypedNameChange(e.target.value)}
              onBlur={onTypedBlur}
              autoComplete="name"
              maxLength={120}
              className="ph-no-capture"
              data-clarity-mask="true"
            />
          </Field>
          {mismatchExpectedName ? (
            <p className="min-w-0 break-words text-xs text-muted">
              Expected account name: <strong className="text-ink">{mismatchExpectedName}</strong>.{" "}
              <Link href="/account" className="font-medium text-action underline underline-offset-2">
                Update your profile name
              </Link>{" "}
              if your legal name has changed.
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Last step: confirm that Submit locks the phase (R9 wording). */
export function SubmitConfirmDialog({ open, stage, actionLabel, actionHint, busy, onCancel, onConfirm, returnFocusRef }: {
  open: boolean; stage: WizardStage; actionLabel?: string; actionHint?: string | null; busy: boolean; onCancel: () => void; onConfirm: () => Promise<void>;
  /** On close, focus this (the error summary after a failed submit) before the Submit opener. */
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  const label = actionLabel ?? `Submit ${stage.customerLabel.trim() || "this phase"}`;
  const locksPhase = stage.progression === "submit_lock";
  return (
    <Dialog
      open={open}
      returnFocusRef={returnFocusRef}
      onOpenChange={(next) => { if (!next && !busy) onCancel(); }}
      dismissible={!busy}
      title={`${label}?`}
      footer={
        <>
          <Button variant="secondary" onClick={onCancel} disabled={busy} className="min-h-11">Cancel</Button>
          <Button
            onClick={() => void onConfirm()}
            loading={busy}
            className="h-auto min-h-11 max-w-full whitespace-normal break-words text-center"
          >
            {label}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2">
        <p className="whitespace-pre-line break-words text-body">
          {locksPhase
            ? "After you submit, this phase is locked. You can still read what you sent, but you cannot change it unless an administrator reopens the phase."
            : "When you continue, your order moves on."}
        </p>
        {actionHint ? <p className="text-body">{actionHint}</p> : null}
      </div>
    </Dialog>
  );
}

/**
 * "Submit and lock" acknowledgement dialog (D2.5). Supports note, policy from the policy centre, or both,
 * required or optional, checkbox or typed-name signature, unavailable policy blocking, and changed-text reload
 * with consent reset and focus management. Browser storage is never used.
 */
export function AcknowledgementDialog({
  open,
  orderId,
  stage,
  phasePolicy,
  expectedSignerName,
  busy,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  orderId?: string;
  stage: WizardStage;
  phasePolicy?: PhasePolicyState | null;
  expectedSignerName?: string | null;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (ack: StageAckInput | undefined, policyAck?: StagePolicyAckInput) => Promise<void>;
}) {
  const ackPolicy = stage.acknowledgement.policy;
  const noteHash = stageUsesNote(stage) ? stage.acknowledgement.textSha256 : null;
  const scoped = orderId ? scopedPhasePolicy(phasePolicy, orderId, stage.key) : (phasePolicy ?? null);
  const policyKey = stageUsesPolicy(stage) ? makePolicyKey(scoped?.available ? scoped.policy : null) : null;

  const [noteTicked, setNoteTicked] = useState(false);
  const [policyTicked, setPolicyTicked] = useState(false);
  const [typedName, setTypedName] = useState("");
  const [noteError, setNoteError] = useState<string | null>(null);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [typedError, setTypedError] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [mismatchName, setMismatchName] = useState<string | null>(null);

  const baseId = useId().replace(/:/g, "");
  const noteCheckboxId = `ack-dlg-note-${baseId}`;
  const policyCheckboxId = `ack-dlg-policy-${baseId}`;
  const typedInputId = `ack-dlg-name-${baseId}`;
  const unavailableReasonId = `ack-dlg-unavail-${baseId}`;
  const bannerRef = useRef<HTMLDivElement>(null);

  const resetForm = () => {
    setNoteTicked(false);
    setPolicyTicked(false);
    setTypedName("");
    setNoteError(null);
    setPolicyError(null);
    setTypedError(null);
    setBannerError(null);
    setMismatchName(null);
  };

  // Reset consent and typed name whenever the dialog closes/reopens or the stage changes (D2.8).
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (!open) resetForm();
  }

  // Reset BOTH ticks and the typed name whenever the note hash or policy identity changes or becomes unavailable (D2.5 / D2.8).
  const [prevKeys, setPrevKeys] = useState({ orderId: orderId ?? "", stageKey: stage.key, noteHash, policyKey });
  if (
    prevKeys.orderId !== (orderId ?? "") ||
    prevKeys.stageKey !== stage.key ||
    prevKeys.noteHash !== noteHash ||
    prevKeys.policyKey !== policyKey
  ) {
    const prev = prevKeys;
    setPrevKeys({ orderId: orderId ?? "", stageKey: stage.key, noteHash, policyKey });
    if (prev.orderId !== (orderId ?? "") || prev.stageKey !== stage.key) {
      resetForm();
    } else {
      const hadInput = noteTicked || policyTicked || typedName.length > 0;
      setNoteTicked(false);
      setPolicyTicked(false);
      setTypedName("");
      setNoteError(null);
      setPolicyError(null);
      setTypedError(null);
      setMismatchName(null);
      if (open && hadInput) {
        setBannerError((current) => current ?? TEXT_UPDATED_NOTICE);
      }
    }
  }

  useEffect(() => {
    if (open && bannerError) bannerRef.current?.focus();
  }, [open, bannerError]);

  const evalAck = evaluateAcknowledgement(stage, scoped, {
    instanceKey: stage.key,
    noteHash,
    noteTicked,
    policyKey,
    policyTicked,
    typedName,
  });

  const cancel = () => {
    resetForm();
    onCancel();
  };

  const confirm = async () => {
    if (evalAck.policyUnavailableRequired) return;
    setNoteError(null);
    setPolicyError(null);
    setTypedError(null);
    setBannerError(null);
    setMismatchName(null);

    let firstInvalidId: string | null = null;
    if (ackPolicy === "required" && evalAck.policyAvailable && !policyTicked) {
      setPolicyError("Please tick the box to accept this policy.");
      firstInvalidId ??= policyCheckboxId;
    }
    if (ackPolicy === "required" && evalAck.usesNote && !noteTicked) {
      setNoteError("Please tick the box to confirm.");
      firstInvalidId ??= noteCheckboxId;
    }
    if (evalAck.needsTypedName && !evalAck.typedValid) {
      setTypedError("Enter your full name to sign.");
      firstInvalidId ??= typedInputId;
    }
    if (firstInvalidId) {
      document.getElementById(firstInvalidId)?.focus();
      return;
    }

    const ackPayload: StageAckInput | undefined =
      evalAck.usesNote && noteTicked && noteHash ? { accepted: true, textSha256: noteHash } : undefined;
    const policyAckPayload: StagePolicyAckInput | undefined =
      evalAck.policyDetail && policyTicked && (!evalAck.needsTypedName || evalAck.typedValid)
        ? {
            policyVersionId: evalAck.policyDetail.versionId,
            textSha256: evalAck.policyDetail.textSha256,
            ...(evalAck.signatureMode === "typed_name" && evalAck.typedValid ? { typedName: evalAck.typedValid } : {}),
          }
        : undefined;

    try {
      if (policyAckPayload) {
        await onConfirm(ackPayload, policyAckPayload);
      } else {
        await onConfirm(ackPayload);
      }
      resetForm();
    } catch (err) {
      const safe = safeError(err);
      const code = safe?.reasonCode;
      if (code && CONSENT_RESET_CODES.has(code)) {
        setNoteTicked(false);
        setPolicyTicked(false);
        setTypedName("");
      }
      if (
        code === "SIGNER_NAME_MISMATCH" &&
        safe?.details &&
        typeof (safe.details as { expectedName?: unknown }).expectedName === "string"
      ) {
        setMismatchName((safe.details as { expectedName: string }).expectedName);
      }
      const msg = wizardErrorMessage(code, safe?.safeMessage);
      if (code === "TYPED_NAME_REQUIRED") {
        setTypedError(msg);
        document.getElementById(typedInputId)?.focus();
      } else {
        setBannerError(msg);
      }
    }
  };

  const displayedExpected = mismatchName ?? expectedSignerName ?? scoped?.expectedSignerName ?? null;
  const fieldErrorAnnouncement = policyError ?? noteError ?? typedError ?? "";

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => { if (!next && !busy) cancel(); }}
      dismissible={!busy}
      title={`Submit and lock “${stage.customerLabel}”?`}
      description="After you submit, this phase is locked for changes."
      footer={
        <div className="flex w-full min-w-0 flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-end">
          {evalAck.policyUnavailableRequired ? (
            <p id={unavailableReasonId} className="min-w-0 break-words text-sm text-body sm:mr-auto">
              {POLICY_UNAVAILABLE_MESSAGE}
            </p>
          ) : null}
          <Button variant="secondary" onClick={cancel} disabled={busy}>Cancel</Button>
          <Button
            onClick={() => void confirm()}
            loading={busy}
            disabled={evalAck.policyUnavailableRequired}
            aria-describedby={evalAck.policyUnavailableRequired ? unavailableReasonId : undefined}
          >
            Submit and lock
          </Button>
        </div>
      }
    >
      <div className="flex min-w-0 flex-col gap-3">
        {bannerError ? (
          <div ref={bannerRef} tabIndex={-1} className="outline-none">
            <Callout tone="danger" live="assertive">{bannerError}</Callout>
          </div>
        ) : null}
        {ackPolicy === "none" || (!evalAck.usesNote && !evalAck.policyAvailable && !evalAck.policyUnavailableRequired) ? (
          <p className="whitespace-pre-line break-words text-body">{ackText(stage)}</p>
        ) : (
          <PhaseAcknowledgementFields
            stage={stage}
            evalAck={evalAck}
            headingLevel={3}
            noteTicked={noteTicked}
            onNoteTickedChange={(on) => { setNoteTicked(on); setNoteError(null); }}
            policyTicked={policyTicked}
            onPolicyTickedChange={(on) => { setPolicyTicked(on); setPolicyError(null); }}
            typedName={typedName}
            onTypedNameChange={(val) => { setTypedName(val); setTypedError(null); }}
            expectedSignerName={displayedExpected}
            mismatchExpectedName={mismatchName}
            noteCheckboxId={noteCheckboxId}
            policyCheckboxId={policyCheckboxId}
            typedInputId={typedInputId}
            noteError={noteError ?? undefined}
            policyError={policyError ?? undefined}
            typedError={typedError ?? undefined}
          />
        )}
        <p role="alert" className="sr-only">{fieldErrorAnnouncement}</p>
      </div>
    </Dialog>
  );
}
