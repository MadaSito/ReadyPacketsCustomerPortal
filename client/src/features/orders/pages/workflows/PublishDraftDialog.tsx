/**
 * Increment 08 (D7): the one publish dialog for workflow drafts. Used by the designer's persistent header button
 * and by the Publish row action on /admin/workflows. Same server procedure and validation as before
 * (`orders.admin.workflows.drafts.publish`, step-up, optimistic version); no new permission.
 * After publishing it stays open on a confirmation that names the version and whether it is now the default
 * for new orders. Owner: UI foundation maintainer.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Upload } from "lucide-react";
import { useId, useMemo, useRef, useState } from "react";
import { findDisabledGatedStages, workflowStagesSchema } from "@shared/workflowStages";
import { errorMessage, safeError, useTRPC } from "@/lib/trpc";
import { Button, Callout, Checkbox, cn, Dialog, Field, NAVIGATION_FOCUS_HEADING_CLASS, PROGRAMMATIC_FOCUS_TARGET_CLASS, StepUpCancelledError, Textarea, useStepUp } from "@/ui";
import { errorsOf, type WorkflowIssue } from "./model";

export type PublishDefaultState = "already_default" | "not_default" | "unknown";

export interface PublishDraftTarget {
  publicId: string;
  name: string;
  rowVersion: number;
  /** The draft proposes a new workflow (not a new version of a published one). */
  newWorkflow: boolean;
  /**
   * Whether the target published workflow is already the default (`LD-27-16` / `S27-7`):
   * - `"already_default"`: omit the checkbox and state that new orders will use this version once published.
   * - `"not_default"`: show the checkbox with the standard default-stays-as-is copy.
   * - `"unknown"`: list is loading or unavailable; show neutral copy that is true in both cases.
   */
  defaultState?: PublishDefaultState;
  /** Optional prefilled change note (for example "Restored from version N"). */
  initialChangeNote?: string | null;
  /** Non-blocking warnings for customer-allowed transition labels matching /finish order|start phase/i (Q2). */
  customerLabelWarnings?: readonly string[];
  /** Increment 27 (H-27a.3 + N-27r): disabled phases carrying payment, policy acknowledgement, review_submission, or acceptance gates. */
  disabledGatedStages?: readonly { key: string; label: string; reasons?: readonly string[] }[];
}

export interface PublishResult {
  workflowPublicId: string;
  versionNumber: number;
  isDefault: boolean;
}

/** Reasons the Publish control is unavailable (empty = it may be used). Exported for tests and the designer. */
export function publishBlockers(input: { errorCount: number; busy?: boolean; nameMissing?: boolean; notPublishable?: boolean }): string[] {
  const reasons: string[] = [];
  if (input.errorCount > 0) reasons.push(`Fix ${input.errorCount} problem${input.errorCount === 1 ? "" : "s"} in the draft first.`);
  else if (input.notPublishable) reasons.push("Resolve the blocking issues in the draft first.");
  if (input.nameMissing) reasons.push("Enter a name for the workflow.");
  if (input.busy) reasons.push("Wait until saving finishes.");
  return reasons;
}

/** The confirmation sentence after publishing (exported for tests). */
export function publishedSummary(name: string, result: Pick<PublishResult, "versionNumber" | "isDefault">): { title: string; detail: string } {
  return {
    title: `Version ${result.versionNumber} of “${name}” is published.`,
    detail: result.isDefault
      ? "It is now the default workflow for new orders. Existing orders keep the version they started on."
      : "It is not the default workflow, so new orders keep using the current default. You can change that with “Set as default” on the Workflows list. Existing orders keep the version they started on.",
  };
}

export interface PublishDraftStageSummary {
  key: string;
  customerLabel?: string | null;
  staffLabel?: string | null;
}

function stageInfoForIssuePath(
  path: string,
  stages?: readonly PublishDraftStageSummary[],
): { phaseNumber: number; label: string } | null {
  if (!stages || stages.length === 0) return null;
  const match = /^stages(?:\.|\[)(\d+)\]?/.exec(path);
  if (!match) return null;
  const idx = Number(match[1]);
  const stage = stages[idx];
  if (!stage) return null;
  const name = stage.customerLabel?.trim() || stage.staffLabel?.trim() || stage.key;
  return { phaseNumber: idx + 1, label: `Phase ${idx + 1} (${name})` };
}

function formatBlockingIssueText(
  issue: WorkflowIssue,
  stages?: readonly PublishDraftStageSummary[],
): { text: string; phaseLabel: string | null } {
  const info = stageInfoForIssuePath(issue.path, stages);
  if (!info) return { text: issue.message, phaseLabel: null };
  // LD-27-17: server owns phase naming ("Phase N (Label): ..."); only add fallback prefix when this phase's own number is absent at the start.
  const startsWithPhaseNumber = new RegExp(`^Phase ${info.phaseNumber}\\b`).test(issue.message.trimStart());
  return {
    text: startsWithPhaseNumber ? issue.message : `${info.label}: ${issue.message}`,
    phaseLabel: info.label,
  };
}

export interface PublishDraftDialogProps {
  draft: PublishDraftTarget;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called once the server has published (before the confirmation is shown). */
  onPublished?: (result: PublishResult) => void;
  /** The server refused the draft as invalid; the caller may show the issues next to the fields. */
  onInvalid?: (issues: WorkflowIssue[]) => void;
  /** Optional phases list used to name affected phases in refused-publish summaries (S27-6). */
  stages?: readonly PublishDraftStageSummary[];
  /** Optional jump handler mirroring the Studio Validation panel "Show" button (S27-6). */
  onJumpToIssue?: (issue: WorkflowIssue) => void;
  /** Confirmation footer: an extra action (e.g. "View versions"). */
  confirmationAction?: (result: PublishResult) => React.ReactNode;
  /** Focus target when the dialog is cancelled (usually the opener). */
  returnFocusRef?: React.RefObject<HTMLElement | null>;
  /**
   * Focus target after a successful publish. The opener may disappear (a row action's draft leaves the drafts list),
   * so this must be persistent; defaults to the page's main landmark (`#main`, focusable with tabIndex -1).
   */
  publishedFocusTarget?: () => HTMLElement | null;
}

export function PublishDraftDialog({
  draft,
  open,
  onOpenChange,
  onPublished,
  onInvalid,
  stages,
  onJumpToIssue,
  confirmationAction,
  returnFocusRef,
  publishedFocusTarget,
}: PublishDraftDialogProps) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const stepUp = useStepUp();
  const publish = useMutation(trpc.orders.admin.workflows.drafts.publish.mutationOptions());
  const [makeDefault, setMakeDefault] = useState(false);
  const [changeNote, setChangeNote] = useState(() => draft.initialChangeNote ?? "");
  const [gatesAcked, setGatesAcked] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [blockingIssues, setBlockingIssues] = useState<WorkflowIssue[]>([]);
  const disabledGates = draft.disabledGatedStages ?? [];
  const needsGateAck = disabledGates.length > 0 && !gatesAcked;
  const [published, setPublished] = useState<PublishResult | null>(null);
  const confirmationRef = useRef<HTMLDivElement>(null);
  const blockingSummaryRef = useRef<HTMLDivElement>(null);
  const afterPublishFocus = useRef<HTMLElement | null>(null);
  const confirmationId = useId();

  // The drafts list is refreshed only when the confirmation closes: a row action's draft leaves that list once it
  // is published, and refreshing earlier would unmount the confirmation before it can be read.
  const finish = (next: boolean) => {
    if (!next && published) {
      // Resolve the persistent target now, before the list refetch can remove the opener.
      afterPublishFocus.current = publishedFocusTarget?.() ?? document.getElementById("main");
      void queryClient.invalidateQueries({ queryKey: trpc.orders.admin.workflows.drafts.list.queryKey() });
    }
    onOpenChange(next);
  };
  const close = () => finish(false);

  const effectiveDefaultState: PublishDefaultState = draft.newWorkflow ? "not_default" : (draft.defaultState ?? "unknown");

  const run = async () => {
    setProblem(null);
    setBlockingIssues([]);
    if (needsGateAck) {
      setProblem("Confirm that you want to publish with gated phases disabled.");
      return;
    }
    try {
      const payload = {
        draftId: draft.publicId,
        expectedVersion: draft.rowVersion,
        makeDefault: effectiveDefaultState === "already_default" ? false : makeDefault,
        ...(changeNote.trim() ? { changeNote: changeNote.trim() } : {}),
        ...(disabledGates.length > 0 ? { acknowledgedDisabledGates: disabledGates.map((g) => g.key) } : {}),
      };
      const result = await stepUp.run(
        () => publish.mutateAsync(payload),
        { reason: "Publishing a workflow changes how new orders move." },
      );
      // No toast: the focused confirmation below is the single announcement.
      setPublished(result);
      onPublished?.(result);
      void queryClient.invalidateQueries({ queryKey: trpc.orders.admin.workflows.list.queryKey() });
      // Move focus to the confirmation so it is read out (the publish button no longer exists).
      window.setTimeout(() => confirmationRef.current?.focus(), 0);
    } catch (err) {
      if (err instanceof StepUpCancelledError) return;
      // WORKFLOW_DRAFT_INVALID carries parallel arrays: messages, field paths and codes (all errors).
      const details = safeError(err)?.details as { issues?: unknown; issuePaths?: unknown; issueCodes?: unknown } | undefined;
      if (Array.isArray(details?.issues)) {
        const paths = Array.isArray(details.issuePaths) ? details.issuePaths : [];
        const codes = Array.isArray(details.issueCodes) ? details.issueCodes : [];
        const issues = details.issues.map((entry, i) => {
          if (entry && typeof entry === "object" && "message" in entry) {
            const obj = entry as { message?: unknown; path?: unknown; code?: unknown };
            return {
              severity: "error" as const,
              message: String(obj.message ?? ""),
              path: String(obj.path ?? paths[i] ?? ""),
              code: String(obj.code ?? codes[i] ?? ""),
            };
          }
          return {
            severity: "error" as const,
            message: String(entry),
            path: String(paths[i] ?? ""),
            code: String(codes[i] ?? ""),
          };
        });
        onInvalid?.(issues);
        setBlockingIssues(issues);
        const count = errorsOf(issues).length || issues.length;
        setProblem(`The draft has ${count} problem${count === 1 ? "" : "s"} to fix before it can be published.`);
        window.setTimeout(() => blockingSummaryRef.current?.focus(), 0);
        return;
      }
      setProblem(errorMessage(err, "The workflow could not be published. Please try again."));
    }
  };

  if (published) {
    const summary = publishedSummary(draft.name, published);
    return (
      <Dialog
        open={open}
        onOpenChange={finish}
        title="Workflow published"
        returnFocusRef={afterPublishFocus}
        footer={
          <>
            {confirmationAction?.(published)}
            <Button onClick={close}>Done</Button>
          </>
        }
      >
        <div ref={confirmationRef} tabIndex={-1} role="status" aria-labelledby={confirmationId} className={cn("flex items-start gap-3", NAVIGATION_FOCUS_HEADING_CLASS, "rounded-[var(--radius-control)]")} data-testid="workflow-published">
          <CheckCircle2 aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-success" />
          <div className="min-w-0 break-words">
            <p id={confirmationId} className="font-semibold text-ink">
              {summary.title}
            </p>
            <p className="mt-1 text-sm text-body">{summary.detail}</p>
          </div>
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (publish.isPending ? undefined : onOpenChange(next))}
      dismissible={!publish.isPending}
      title={`Publish “${draft.name}”?`}
      description={
        draft.newWorkflow
          ? "Publishing creates version 1 of this new workflow. Orders already in progress are not affected."
          : "Publishing creates a new version. Orders already in progress keep the version they started on."
      }
      returnFocusRef={returnFocusRef}
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={publish.isPending}>
            Cancel
          </Button>
          <Button leadingIcon={<Upload aria-hidden="true" />} loading={publish.isPending} disabled={needsGateAck} onClick={() => void run()} data-testid="publish-draft-confirm">
            Publish
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {problem ? (
          <div
            ref={blockingSummaryRef}
            tabIndex={-1}
            role={blockingIssues.length > 0 ? "region" : undefined}
            aria-label={blockingIssues.length > 0 ? "Blocking publish issues" : undefined}
            className={PROGRAMMATIC_FOCUS_TARGET_CLASS}
            data-testid="publish-blocking-summary"
          >
            {/* LD-27-19: omit live="assertive" when focus moves here so screen readers announce once, not twice. */}
            <Callout tone="danger" live={blockingIssues.length > 0 ? undefined : "assertive"}>
              <p>{problem}</p>
              {blockingIssues.length > 0 ? (
                <ul className="mt-2 grid gap-1.5 list-disc ps-5 text-sm">
                  {blockingIssues.map((issue, idx) => {
                    const { text } = formatBlockingIssueText(issue, stages);
                    const showLabel = `Show ${text.length > 90 ? `${text.slice(0, 90)}…` : text}`;
                    return (
                      <li key={`${issue.code}-${issue.path}-${idx}`} className="break-words">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span>{text}</span>
                          {onJumpToIssue ? (
                            <Button
                              size="sm"
                              variant="secondary"
                              className="min-h-11 min-w-11"
                              aria-label={showLabel}
                              onClick={() => {
                                onOpenChange(false);
                                onJumpToIssue(issue);
                              }}
                            >
                              Show
                            </Button>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              ) : null}
            </Callout>
          </div>
        ) : null}
        {draft.customerLabelWarnings && draft.customerLabelWarnings.length > 0 ? (
          <Callout tone="warning" title="Check customer-facing transition labels">
            <p>
              Avoid phrases like “Finish order” or “Start phase” on customer actions. You can still publish, or cancel to rename them first:
            </p>
            <ul className="mt-1 list-disc ps-5">
              {draft.customerLabelWarnings.map((item) => (
                <li key={item} className="break-words">{item}</li>
              ))}
            </ul>
          </Callout>
        ) : null}
        {disabledGates.length > 0 ? (
          <Callout tone="warning" title="Disabled phases with payment, policy, or review gates">
            <p>
              This draft disables the following gated {disabledGates.length === 1 ? "phase" : "phases"}. Orders created on this version will skip them:
            </p>
            <ul className="mt-1 list-disc ps-5">
              {disabledGates.map((g) => (
                <li key={g.key} className="break-words">
                  {g.label} ({g.key})
                  {g.reasons && g.reasons.length > 0 ? ` — ${g.reasons.join(", ")}` : ""}
                </li>
              ))}
            </ul>
            <div className="mt-3">
              <Checkbox
                label="I confirm publishing with these gated phases disabled"
                checked={gatesAcked}
                onCheckedChange={setGatesAcked}
                disabled={publish.isPending}
              />
            </div>
          </Callout>
        ) : null}
        {effectiveDefaultState === "already_default" ? (
          <p className="text-sm text-body" data-testid="publish-already-default-note">
            This workflow is already the default, so new orders will use this version once published.
          </p>
        ) : (
          <Checkbox
            label="Use for new orders (default workflow)"
            description={
              draft.newWorkflow
                ? "If you leave this off, new orders keep using the current default. You can choose it later with “Set as default” on the Workflows list."
                : effectiveDefaultState === "not_default"
                  ? "If you leave this off, the current default stays as it is. You can change it any time with “Set as default” on the Workflows list."
                  : "Turn this on to ensure new orders use this workflow once published. You can also manage the default on the Workflows list."
            }
            checked={makeDefault}
            onCheckedChange={setMakeDefault}
            disabled={publish.isPending}
          />
        )}
        <Field label="Change note (optional)" hint="Shown in the version list, for example why the change was made.">
          <Textarea value={changeNote} maxLength={500} rows={3} disabled={publish.isPending} onChange={(event) => setChangeNote(event.target.value)} />
        </Field>
      </div>
    </Dialog>
  );
}

/**
 * Publish row action for the /admin/workflows drafts table: shown only for drafts that validate (errorCount 0),
 * loads the draft definition when opened so disabled gated phases (`findDisabledGatedStages`) require explicit
 * acknowledgement just like publishing from the Studio (`L-27ac`).
 */
export function PublishDraftRowAction({ draft, publishedFocusTarget }: { draft: PublishDraftTarget & { errorCount: number }; publishedFocusTarget?: () => HTMLElement | null }) {
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const trpc = useTRPC();
  const needsFetch = open && draft.disabledGatedStages === undefined;
  const fullDraft = useQuery({
    ...trpc.orders.admin.workflows.drafts.get.queryOptions({ draftId: draft.publicId }),
    enabled: needsFetch,
  });

  const resolved = useMemo<{ target: PublishDraftTarget; stages: PublishDraftStageSummary[]; parseError: boolean }>(() => {
    if (draft.disabledGatedStages !== undefined) return { target: draft, stages: [], parseError: false };
    const loaded = fullDraft.data;
    if (!loaded) return { target: draft, stages: [], parseError: false };
    if (!loaded.definition) return { target: draft, stages: [], parseError: true };
    const def = loaded.definition;
    let parsedStages: ReturnType<typeof workflowStagesSchema.parse> = [];
    if (def.stages !== undefined) {
      if (!Array.isArray(def.stages)) {
        return { target: draft, stages: [], parseError: true };
      }
      if (def.stages.length > 0) {
        const parsed = workflowStagesSchema.safeParse(def.stages);
        if (!parsed.success) {
          return { target: draft, stages: [], parseError: true };
        }
        parsedStages = parsed.data;
      }
    }
    const gated = findDisabledGatedStages({
      stages: parsedStages,
      acceptanceGates: def.acceptanceGates,
    });
    return {
      target: {
        ...draft,
        rowVersion: loaded.rowVersion,
        disabledGatedStages: gated.map((g) => ({ key: g.key, label: g.label, reasons: g.reasons })),
      },
      stages: parsedStages.map((s) => ({ key: s.key, customerLabel: s.customerLabel, staffLabel: s.staffLabel })),
      parseError: false,
    };
  }, [draft, fullDraft.data]);

  if (draft.errorCount > 0) return null;
  return (
    <>
      <Button ref={opener} size="sm" variant="secondary" className="min-h-11 min-w-11" aria-label={`Publish draft ${draft.name}`} onClick={() => setOpen(true)} data-testid="publish-draft-row">
        Publish
      </Button>
      {open ? (
        needsFetch && fullDraft.isPending ? (
          <Dialog open onOpenChange={setOpen} title={`Publish “${draft.name}”?`} returnFocusRef={opener}>
            <p className="text-sm text-body" role="status">Checking draft gates before publishing…</p>
          </Dialog>
        ) : needsFetch && (fullDraft.error || !fullDraft.data?.definition || resolved.parseError) ? (
          <Dialog open onOpenChange={setOpen} title={`Publish “${draft.name}”?`} returnFocusRef={opener}>
            <Callout tone="danger" title="Could not check disabled phase gates">
              Open this draft in the Workflow Studio to review disabled phases and publish safely.
            </Callout>
          </Dialog>
        ) : (
          <PublishDraftDialog draft={resolved.target} stages={resolved.stages} open onOpenChange={setOpen} returnFocusRef={opener} publishedFocusTarget={publishedFocusTarget} />
        )
      ) : null}
    </>
  );
}
