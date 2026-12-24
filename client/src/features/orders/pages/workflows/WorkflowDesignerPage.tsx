/**
 * Workflow designer (/admin/workflows/drafts/:draftId). Owner: orders_engineer.
 * The wizard and the canvas are two views of ONE draft held here. Every save returns the server's issues; the
 * server is the only authority on validity and refuses to publish a draft with errors. Publishing needs step-up.
 * Increment 08 (D7): a persistent Publish button in the header on every tab and step (disabled with the reasons
 * listed next to it while the draft has errors) opens the shared PublishDraftDialog (change note, make default,
 * step-up, confirmation naming the version and whether it is the default). The review step's Publish opens it too.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Download, Eye, GitCompareArrows, Plus, RefreshCw, ShieldCheck, Trash2, Upload } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, useLocation, useParams, useSearch } from "wouter";
import { documentTitle } from "@/app/RouteFocus";
import { errorMessage, safeError, useTRPC } from "@/lib/trpc";
import {
  Badge,
  Breadcrumbs,
  Button,
  Callout,
  Card,
  ConfirmDialog,
  DataTable,
  DateTime,
  ErrorState,
  Field,
  FlowCanvas,
  IconButton,
  Input,
  PageHeader,
  Select,
  Skeleton,
  Tabs,
  useToast,
  Wizard,
  type FlowSelection,
} from "@/ui";
import type { PhaseStatusOption } from "@/ui/phases";
import { PHASE_FORM_SLOTS } from "@/app/slots";
import { deriveStages, findDisabledGatedStages, validateDisabledStages, type StudioSettingGroup, type WorkflowStage } from "@shared/workflowStages";
import { parseOrderStatusColor, resolveStatusColor, type OrderStatusColor } from "@shared/orderStatusCatalog";
import { stateColor, useCatalogColors } from "./catalogColors";
import { OrderStatusBadge } from "../../shared";
import { IssueList, StatusFields, TransitionNoticeFields, TransitionRouteFields, TransitionWhoFields } from "./fields";
import {
  ACTOR_LABEL,
  addState,
  edgeId,
  errorsOf,
  indexOfId,
  KIND_LABEL,
  moveState,
  newTransition,
  nodeId,
  positionOf,
  removeStateWithResolution,
  removeTransition,
  setPosition,
  stateLabel,
  stepOfIssue,
  updateState,
  updateTransition,
  WIZARD_STEPS,
  type DraftDefinition,
  type DraftState,
  type DraftTransition,
  type DraftView,
  type Layout,
  type StatusRemovalResolution,
  type WizardStepId,
  type WorkflowIssue,
} from "./model";
import { PublishDraftDialog, publishBlockers, type PublishDefaultState, type PublishResult } from "./PublishDraftDialog";
import { RemoveStatusDialog } from "./RemoveStatusDialog";
import { AcceptanceGatesEditor, PhasesEditor, RulesReviewSummary, StateRulesFields, StorageFolderEditor } from "./rulesFields";
import { CustomerPreviewModal } from "./studio/CustomerPreviewModal";
import { studioGroupForIssuePath } from "./studio/StudioValidationPanel";
import { findTaggedIssueElement, focusIssueTarget, resolveStudioIssueFocusTarget } from "./studio/issueFocus";
import { WorkflowStudioWorkspace } from "./studio/WorkflowStudioWorkspace";

export default function WorkflowDesignerPage() {
  const { draftId = "" } = useParams<{ draftId: string }>();
  const trpc = useTRPC();
  const [reloadNonce, setReloadNonce] = useState(0);
  const draft = useQuery({ ...trpc.orders.admin.workflows.drafts.get.queryOptions({ draftId }), refetchOnWindowFocus: false });
  const crumbs = <Breadcrumbs items={[{ label: "Workflows", href: "/admin/workflows" }, { label: draft.data ? `Draft: ${draft.data.name}` : "Draft" }]} />;
  if (draft.isPending)
    return (
      <>
        <PageHeader title="Workflow draft" breadcrumbs={crumbs} />
        <Skeleton lines={8} />
      </>
    );
  if (draft.error)
    return (
      <>
        <PageHeader title="Workflow draft" breadcrumbs={crumbs} />
        <ErrorState error={draft.error} onRetry={() => void draft.refetch()} />
      </>
    );
  // Keyed by draft + reloadNonce so reloading after a conflict replaces local state with the fresh server draft (L-27w).
  return (
    <DraftEditor
      key={`${draft.data.publicId}:${reloadNonce}`}
      initial={draft.data}
      breadcrumbs={crumbs}
      onReloadLatest={async () => {
        await draft.refetch();
        setReloadNonce((n) => n + 1);
      }}
    />
  );
}

type Editable = { name: string; definition: DraftDefinition; layout: Layout };

function DraftEditor({
  initial,
  breadcrumbs,
  onReloadLatest,
}: {
  initial: DraftView;
  breadcrumbs: React.ReactNode;
  onReloadLatest: () => Promise<void>;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [locationPath, navigate] = useLocation();
  const locationSearch = useSearch();
  const save = useMutation(trpc.orders.admin.workflows.drafts.save.mutationOptions());

  const [work, setWork] = useState<Editable>({ name: initial.name, definition: initial.definition, layout: initial.layout ?? { nodes: [] } });
  const [rowVersion, setRowVersion] = useState(initial.rowVersion);
  const [issues, setIssues] = useState<WorkflowIssue[]>(initial.issues);
  const [publishable, setPublishable] = useState(initial.publishable);
  const [dirty, setDirty] = useState(false);
  const edits = useRef(0);
  // Increment 07 QA: every draft opens on Phases (phases-first); a draft without phases shows how to start them.
  const [tab, setTab] = useState("phases");
  const [step, setStep] = useState<WizardStepId>("statuses");
  const [visited, setVisited] = useState<WizardStepId[]>([]);
  const [stepBlocked, setStepBlocked] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [reloadConfirmOpen, setReloadConfirmOpen] = useState(false);
  const [pendingNav, setPendingNav] = useState<{ href: string; anchor: HTMLAnchorElement } | null>(null);
  const bypassLeaveGuardRef = useRef(false);
  const [publishOpen, setPublishOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [findingsOpen, setFindingsOpen] = useState(false);
  const [validationOpen, setValidationOpen] = useState(() => (typeof window !== "undefined" ? window.innerWidth >= 1280 : false));
  const [validationFocusSeq, setValidationFocusSeq] = useState(0);
  const [lastSavedAt, setLastSavedAt] = useState<string | Date | null>(() => initial.updatedAt ?? null);
  const [lastEditorName, setLastEditorName] = useState<string | null>(() => initial.updatedByDisplayName ?? null);
  const [retiredStageKeys, setRetiredStageKeys] = useState<readonly string[]>(() => initial.retiredStageKeys ?? []);
  const [pendingRemovalIndex, setPendingRemovalIndex] = useState<number | null>(null);
  const [studioFocusRequest, setStudioFocusRequest] = useState<{ stageIndex: number; group: StudioSettingGroup; nonce: number } | null>(null);
  const [pendingJump, setPendingJump] = useState<{
    issue: WorkflowIssue;
    targetTab: "phases" | "wizard";
    targetStep?: WizardStepId;
    nonce: number;
  } | null>(null);
  const consumedJumpNonceRef = useRef<number | null>(null);
  const published = useRef<PublishResult | null>(null);
  const publishButton = useRef<HTMLButtonElement>(null);
  const saveButtonRef = useRef<HTMLButtonElement>(null);
  const previewButton = useRef<HTMLButtonElement>(null);
  const validationToggleButton = useRef<HTMLButtonElement>(null);
  const publishReasonId = useId();

  const focusMainHeading = () => {
    const h1 = document.getElementById("main")?.querySelector<HTMLElement>("h1") ?? document.querySelector<HTMLElement>("h1");
    if (h1) {
      if (!h1.hasAttribute("tabindex")) h1.setAttribute("tabindex", "-1");
      h1.focus({ preventScroll: false });
    }
  };

  useEffect(() => {
    document.title = documentTitle(work.name.trim() || "Workflow draft");
  }, [initial.publicId, work.name]);

  useEffect(() => {
    focusMainHeading();
  }, [initial.publicId]);

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    const onDocumentClick = (event: MouseEvent) => {
      if (bypassLeaveGuardRef.current) return;
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      const target = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
      if (!target) return;
      if (target.target === "_blank" || target.hasAttribute("download")) return;
      const href = target.getAttribute("href");
      if (!href || !href.startsWith("/") || href.startsWith("//")) return;
      let resolved: URL;
      try {
        resolved = new URL(href, window.location.origin);
      } catch {
        return;
      }
      if (resolved.origin !== window.location.origin) return;
      const currentSearch = locationSearch ? (locationSearch.startsWith("?") ? locationSearch : `?${locationSearch}`) : "";
      if (resolved.pathname === locationPath && resolved.search === currentSearch) return;
      event.preventDefault();
      event.stopPropagation();
      setPendingNav({ href: `${resolved.pathname}${resolved.search}${resolved.hash}`, anchor: target });
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    document.addEventListener("click", onDocumentClick, true);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      document.removeEventListener("click", onDocumentClick, true);
    };
  }, [dirty, locationPath, locationSearch]);

  const confirmRemoveStatus = (index: number, resolution: StatusRemovalResolution) => {
    const removedKey = work.definition.states[index]?.key ?? "";
    const unusedBefore =
      tab === "phases"
        ? Array.from(document.querySelectorAll<HTMLElement>("[data-wf-unused-remove]")).findIndex(
            (el) => el.getAttribute("data-wf-unused-remove") === removedKey,
          )
        : -1;
    edit((current) => ({ ...current, ...removeStateWithResolution(current.definition, current.layout, index, resolution) }));
    requestAnimationFrame(() => {
      if (tab === "phases") {
        const remaining = Array.from(document.querySelectorAll<HTMLElement>("[data-wf-unused-remove]"));
        const nextBtn = remaining.length > 0 ? remaining[Math.min(Math.max(0, unusedBefore), remaining.length - 1)] : null;
        if (nextBtn) {
          nextBtn.focus();
          return;
        }
        focusMainHeading();
        return;
      }
      if (tab === "wizard" && step === "statuses") {
        const remaining = Array.from(document.querySelectorAll<HTMLElement>("[data-wf-status-remove]"));
        const nextBtn = remaining.length > 0 ? remaining[Math.min(index, remaining.length - 1)] : null;
        if (nextBtn) {
          nextBtn.focus();
          return;
        }
        const addBtn = document.querySelector<HTMLElement>("[data-wf-add-status]");
        if (addBtn) {
          addBtn.focus();
          return;
        }
      }
      focusMainHeading();
    });
  };

  const edit = (next: (current: Editable) => Editable) => {
    edits.current += 1;
    setDirty(true);
    setStepBlocked(false);
    setWork(next);
  };
  const setDefinition = (definition: DraftDefinition) => edit((current) => ({ ...current, definition }));

  /** Saves the current draft; resolves to the server's issues, or null when the save failed (message shown). */
  const saveNow = async (): Promise<WorkflowIssue[] | null> => {
    const snapshot = work;
    const editMark = edits.current;
    setProblem(null);
    if (!snapshot.name.trim()) {
      setProblem("Enter a name for the workflow.");
      return null;
    }
    try {
      const result = await save.mutateAsync({ draftId: initial.publicId, expectedVersion: rowVersion, name: snapshot.name.trim(), definition: snapshot.definition, layout: snapshot.layout });
      setRowVersion(result.rowVersion);
      setIssues(result.issues);
      setPublishable(result.publishable);
      setConflict(false);
      setSaveFailed(false);
      setLastSavedAt(new Date().toISOString());
      if (result.updatedByDisplayName !== undefined) setLastEditorName(result.updatedByDisplayName);
      if (result.retiredStageKeys !== undefined) setRetiredStageKeys(result.retiredStageKeys);
      if (edits.current === editMark) setDirty(false);
      void queryClient.invalidateQueries({ queryKey: trpc.orders.admin.workflows.drafts.list.queryKey() });
      return result.issues;
    } catch (err) {
      // Exact server optimistic-concurrency code (`server/modules/orders/workflows.ts:264,688`: conflict("STALE_VERSION", ...)).
      const parsed = safeError(err);
      if (parsed?.reasonCode === "STALE_VERSION") {
        setConflict(true);
        setSaveFailed(false);
      } else {
        setSaveFailed(true);
      }
      setProblem(errorMessage(err, "The draft could not be saved. Please try again."));
      return null;
    }
  };

  const downloadLocalDraftJson = () => {
    const payload = JSON.stringify(
      {
        name: work.name,
        definition: work.definition,
        layout: work.layout,
        savedLocallyAt: new Date().toISOString(),
      },
      null,
      2,
    );
    const blob = new Blob([payload], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${initial.workflowKey || "workflow"}-draft-backup.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const reloadLatestDraft = async () => {
    setReloadConfirmOpen(false);
    setConflict(false);
    setSaveFailed(false);
    setProblem(null);
    await onReloadLatest();
  };

  const onValidateClick = async () => {
    const result = await saveNow();
    if (result !== null) {
      setValidationOpen(true);
      setValidationFocusSeq((n) => n + 1);
    }
  };

  const onSaveClick = async () => {
    const result = await saveNow();
    if (result) toast.show({ tone: "success", title: "Draft saved", description: errorsOf(result).length ? `${errorsOf(result).length} problem(s) still to fix before publishing.` : "Ready to publish." });
  };

  /** Saves pending edits first; opens the publish dialog only when the saved draft has no errors. */
  const openPublish = async () => {
    const saved = dirty ? await saveNow() : issues;
    if (!saved) return;
    if (errorsOf(saved).length) {
      setProblem("Fix the problems listed below before publishing.");
      setFindingsOpen(true);
      return;
    }
    setProblem(null);
    published.current = null;
    setPublishOpen(true);
  };
  const onPublishOpenChange = (open: boolean) => {
    setPublishOpen(open);
    // The draft no longer exists once published: continue on the workflow's versions.
    if (!open && published.current) navigate(`/admin/workflows/${published.current.workflowPublicId}/versions`);
  };

  const stages = useMemo(
    () => (work.definition.stages ?? []) as WorkflowStage[],
    [work.definition.stages],
  );

  const displayIssues = useMemo(() => {
    const seen = new Set<string>();
    const out: WorkflowIssue[] = [];
    for (const issue of issues) {
      const key = `${issue.code}\0${issue.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(formatIssueForDisplay(issue, work.definition));
    }
    // Live client-side preview of disabled-stage blocking errors (H-27a.1/2); server remains final authority on save/publish.
    if (stages.some((s) => s.disabled === true)) {
      const terminalKeys = new Set(work.definition.states.filter((s) => s.kind === "terminal").map((s) => s.key));
      const initialState = work.definition.states.find((s) => s.kind === "initial")?.key;
      const disabledIssues = validateDisabledStages({
        stages,
        transitions: work.definition.transitions,
        initialState,
        terminalKeys,
      });
      for (const di of disabledIssues) {
        const path = di.path.join(".");
        const key = `${di.code}\0${path}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ severity: "error", code: di.code, path, message: di.message });
      }
    }
    return out;
  }, [issues, work.definition, stages]);

  const disabledGatedStages = useMemo(
    () =>
      findDisabledGatedStages({
        stages,
        acceptanceGates: work.definition.acceptanceGates,
      }),
    [stages, work.definition.acceptanceGates],
  );
  const stepIndex = WIZARD_STEPS.findIndex((s) => s.id === step);
  const stepIssues = (id: WizardStepId) => (id === "review" ? displayIssues : displayIssues.filter((issue) => stepOfIssue(issue) === id));
  const goTo = (id: WizardStepId) => {
    setStepBlocked(false);
    setStep(id);
  };
  const onNext = async () => {
    if (step === "review") return void openPublish();
    const result = await saveNow();
    if (!result) return;
    if (errorsOf(result.filter((issue) => stepOfIssue(issue) === step)).length) {
      setStepBlocked(true);
      return;
    }
    setVisited((current) => (current.includes(step) ? current : [...current, step]));
    goTo(WIZARD_STEPS[stepIndex + 1]!.id);
  };

  /**
   * Increment 06 / Increment 26 D7 / Increment 27 LD-27-25: findings jump to the field. Opens the Phases tab for
   * `stages.*` issues or the wizard step that owns the problem, then consumes `pendingJump` in an effect once the
   * destination tab and step have rendered so focus never lands on a stale panel or unmounted control.
   */
  const jump = (issue: WorkflowIssue) => {
    setFindingsOpen(false);
    const isStageIssue = issue.path === "stages" || issue.path.startsWith("stages.");
    const nonce = Date.now() + Math.random();
    if (isStageIssue) {
      setTab("phases");
      const m = /^stages\.(\d+)\b/.exec(issue.path);
      if (m) {
        const stageIndex = Number(m[1]);
        const group = studioGroupForIssuePath(issue.path);
        setStudioFocusRequest({ stageIndex, group, nonce });
      }
      setPendingJump({ issue, targetTab: "phases", nonce });
    } else {
      const targetStep = stepOfIssue(issue);
      setTab("wizard");
      goTo(targetStep);
      setPendingJump({ issue, targetTab: "wizard", targetStep, nonce });
    }
  };

  useEffect(() => {
    if (!pendingJump || consumedJumpNonceRef.current === pendingJump.nonce) return;
    if (tab !== pendingJump.targetTab) return;
    if (pendingJump.targetTab === "wizard" && pendingJump.targetStep && step !== pendingJump.targetStep) return;

    const { issue, targetTab, nonce } = pendingJump;
    const isStageIssue = targetTab === "phases";
    const stageMatch = /^stages\.(\d+)\./.exec(issue.path);

    const applyFocus = (allowFallback: boolean): boolean => {
      if (isStageIssue && stageMatch) {
        const byDataPath = findTaggedIssueElement(issue.path);
        if (!byDataPath) {
          const toggle = document.querySelector<HTMLButtonElement>(`[data-phase-toggle-index="${stageMatch[1]}"]`);
          if (toggle && toggle.getAttribute("aria-expanded") === "false") {
            toggle.click();
            return false;
          }
        }
      }
      const target = resolveStudioIssueFocusTarget(issue.path, {
        fallbackMessage: issue.message,
        includeWizardFallbacks: !isStageIssue,
        allowStudioPanelFallback: isStageIssue && allowFallback,
      });
      return focusIssueTarget(target);
    };

    if (applyFocus(!isStageIssue)) {
      consumedJumpNonceRef.current = nonce;
      return;
    }

    let cancelled = false;
    const frame = requestAnimationFrame(() => {
      if (cancelled) return;
      applyFocus(true);
      consumedJumpNonceRef.current = nonce;
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [pendingJump, tab, step]);

  const busy = save.isPending;
  const saveButton = (
    <Button
      ref={saveButtonRef}
      variant="ghost"
      onClick={() => {
        void onSaveClick().finally(() => {
          window.setTimeout(() => {
            if (!document.activeElement || document.activeElement === document.body) {
              saveButtonRef.current?.focus();
            }
          }, 0);
        });
      }}
      loading={save.isPending}
      disabled={busy}
    >
      Save draft
    </Button>
  );
  const errorCount = errorsOf(displayIssues).length;
  const workflowsList = useQuery({
    ...trpc.orders.admin.workflows.list.queryOptions(),
    enabled: publishOpen && Boolean(initial.workflowPublicId),
  });
  const defaultState: PublishDefaultState = (() => {
    if (!initial.workflowPublicId) return "not_default";
    const target = workflowsList.data?.find((w) => w.publicId === initial.workflowPublicId);
    if (!target) return "unknown";
    return target.isDefault ? "already_default" : "not_default";
  })();
  const warningCount = displayIssues.length - errorCount;
  // Errors are known only after a save; with unsaved edits Publish saves first and re-checks.
  const blockers = publishBlockers({
    errorCount: dirty ? 0 : errorCount,
    notPublishable: !dirty && !publishable,
    busy,
    nameMissing: !work.name.trim(),
  });
  const headerActions = (
    <div className="flex max-w-full flex-col items-stretch gap-2 sm:items-end">
      <div className="flex flex-wrap items-center gap-2 sm:justify-end">
        {stages.length > 0 ? (
          <Button
            ref={previewButton}
            variant="secondary"
            leadingIcon={<Eye aria-hidden="true" />}
            onClick={() => setPreviewOpen(true)}
            data-testid="workflow-customer-preview"
          >
            Customer preview
          </Button>
        ) : null}
        {stages.length > 0 && tab === "phases" ? (
          <>
            <Button
              variant="secondary"
              leadingIcon={<ShieldCheck aria-hidden="true" />}
              loading={save.isPending}
              disabled={busy}
              onClick={() => void onValidateClick()}
              data-testid="workflow-validate"
            >
              Validate
            </Button>
            <Button
              ref={validationToggleButton}
              variant="secondary"
              aria-expanded={validationOpen}
              onClick={() => setValidationOpen((open) => !open)}
              data-testid="workflow-validation-toggle"
            >
              Validation{errorCount > 0 ? ` (${errorCount})` : ""}
            </Button>
          </>
        ) : null}
        {initial.workflowPublicId ? (
          <Link
            href={`/admin/workflows/${encodeURIComponent(initial.workflowPublicId)}/compare?draft=${encodeURIComponent(initial.publicId)}`}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-[var(--radius-control)] border border-line bg-surface-soft px-3 text-sm font-semibold text-ink hover:bg-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action"
          >
            <GitCompareArrows aria-hidden="true" className="size-4" />
            Compare with published
          </Link>
        ) : null}
        {saveButton}
        <Button
          ref={publishButton}
          leadingIcon={<Upload aria-hidden="true" />}
          disabled={blockers.length > 0}
          aria-describedby={blockers.length ? publishReasonId : undefined}
          onClick={() => void openPublish()}
          data-testid="workflow-publish"
        >
          Publish
        </Button>
      </div>
      {blockers.length ? (
        <div id={publishReasonId} className="max-w-xs text-sm text-body sm:text-right" data-testid="workflow-publish-reasons">
          <p className="font-medium text-ink">Publishing is not available yet:</p>
          <ul className="list-none">
            {blockers.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );

  return (
    <>
      <PageHeader
        title={work.name.trim() || "Untitled workflow"}
        breadcrumbs={breadcrumbs}
        description={
          initial.workflowPublicId
            ? initial.restoredFromVersionNumber
              ? `Draft of a new version (Restored from version ${initial.restoredFromVersionNumber}). Publishing creates a new version; existing orders keep theirs.`
              : `Draft of a new version${initial.baseVersionNumber ? ` (based on version ${initial.baseVersionNumber})` : ""}. Publishing creates a new version; existing orders keep theirs.`
            : "Draft of a new workflow. Nothing changes for orders until you publish."
        }
        meta={
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="neutral">{initial.workflowKey}</Badge>
            {save.isPending ? (
              <Badge tone="info">Saving…</Badge>
            ) : saveFailed && !conflict ? (
              <Button size="sm" variant="secondary" className="min-h-11 min-w-11" onClick={() => void onSaveClick()}>
                Save failed — retry
              </Button>
            ) : dirty ? (
              <Badge tone="warning">Unsaved changes</Badge>
            ) : (
              <Badge tone="neutral">Saved</Badge>
            )}
            {lastSavedAt ? (
              <span className="text-xs text-muted">
                Last saved <DateTime value={lastSavedAt} />
              </span>
            ) : null}
            <Badge tone="neutral">Last saved by: {lastEditorName?.trim() || "Administrator"}</Badge>
            {errorCount ? (
              <Button size="sm" variant="secondary" className="min-h-11 min-w-11" aria-expanded={findingsOpen} aria-controls="wf-findings" onClick={() => setFindingsOpen((open) => !open)}>
                <Badge tone="danger">{`${errorCount} to fix`}</Badge>
                <span>{findingsOpen ? "Hide problems" : "Show problems"}</span>
              </Button>
            ) : (
              <Badge tone="success">No problems</Badge>
            )}
            {warningCount ? <Badge tone="warning">{`${warningCount} warning${warningCount === 1 ? "" : "s"}`}</Badge> : null}
          </div>
        }
        actions={headerActions}
      />
      {publishOpen ? (
        <PublishDraftDialog
          draft={{
            publicId: initial.publicId,
            name: work.name.trim() || initial.name,
            rowVersion,
            newWorkflow: initial.workflowPublicId === null,
            defaultState,
            initialChangeNote: initial.restoredFromVersionNumber
              ? `Restored from version ${initial.restoredFromVersionNumber}`
              : undefined,
            customerLabelWarnings: work.definition.transitions
              .filter((t) => t.allowedBy.includes("customer") && /finish order|start phase/i.test(t.actionLabel ?? ""))
              .map((t) => `${stateLabel(work.definition, t.from)} to ${stateLabel(work.definition, t.to)}: “${t.actionLabel}”`),
            disabledGatedStages,
          }}
          stages={stages.map((s) => ({ key: s.key, customerLabel: s.customerLabel, staffLabel: s.staffLabel }))}
          onJumpToIssue={jump}
          open
          onOpenChange={onPublishOpenChange}
          returnFocusRef={publishButton}
          onPublished={(result) => {
            published.current = result;
          }}
          onInvalid={(next) => {
            setIssues(next);
            setPublishable(false);
          }}
        />
      ) : null}
      <div className="flex flex-col gap-6">
        <div id="wf-findings" hidden={!findingsOpen || displayIssues.length === 0}>
          {findingsOpen ? <IssueList issues={displayIssues} title={`Problems in this draft (${displayIssues.length}). Choose Show to go to each one.`} onJump={jump} /> : null}
        </div>
        {conflict ? (
          <Callout tone="warning" title="This draft was updated by another administrator" live="assertive">
            <p className="text-sm text-body">
              Your local edits are still intact and have not been overwritten. Download a local JSON copy before reloading the latest server revision.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button variant="secondary" leadingIcon={<Download aria-hidden="true" />} onClick={downloadLocalDraftJson}>
                Download local draft JSON
              </Button>
              <Button variant="secondary" leadingIcon={<RefreshCw aria-hidden="true" />} onClick={() => setReloadConfirmOpen(true)}>
                Reload latest server draft
              </Button>
            </div>
          </Callout>
        ) : null}
        {problem ? (
          <Callout tone="danger" live="assertive">
            {problem}
          </Callout>
        ) : null}
        <Field label="Workflow name" required>
          <Input value={work.name} maxLength={120} onChange={(event) => edit((current) => ({ ...current, name: event.target.value }))} className="max-w-xl" />
        </Field>
        <Tabs
          label="Designer view"
          value={tab}
          onValueChange={setTab}
          items={[
            {
              value: "phases",
              label: "Phases",
              content: (
                <PhasesView
                  definition={work.definition}
                  issues={displayIssues}
                  disabled={busy}
                  setDefinition={setDefinition}
                  onRequestRemoveStatus={setPendingRemovalIndex}
                  validationOpen={validationOpen}
                  onValidationOpenChange={setValidationOpen}
                  validationToggleRef={validationToggleButton}
                  validationFocusSeq={validationFocusSeq}
                  dirty={dirty}
                  retiredStageKeys={retiredStageKeys}
                  onJumpToNonStageIssue={jump}
                  focusRequest={studioFocusRequest}
                />
              ),
            },
            {
              value: "wizard",
              label: "Statuses wizard",
              content: (
                <div id="wf-wizard-root">
                  <Wizard
                    steps={WIZARD_STEPS.map((s) => ({ id: s.id, label: s.label }))}
                    current={step}
                    onNext={() => void onNext()}
                    onBack={stepIndex > 0 ? () => goTo(WIZARD_STEPS[stepIndex - 1]!.id) : undefined}
                    onStepSelect={(id) => goTo(id as WizardStepId)}
                    completed={visited}
                    nextLabel={step === "review" ? "Publish" : "Save and continue"}
                    nextDisabled={step === "review" && (busy || (!dirty && !publishable))}
                    busy={busy}
                    secondaryAction={step === "review" ? null : saveButton}
                  >
                    <StepBody
                      step={step}
                      work={work}
                      issues={displayIssues}
                      stepIssues={stepIssues(step)}
                      blocked={stepBlocked}
                      findingsOpen={findingsOpen}
                      edit={edit}
                      setDefinition={setDefinition}
                      newWorkflow={initial.workflowPublicId === null}
                      publishable={publishable && !dirty}
                      dirty={dirty}
                      onJump={jump}
                      onRequestRemoveStatus={setPendingRemovalIndex}
                    />
                  </Wizard>
                </div>
              ),
            },
            { value: "canvas", label: "Canvas", content: <CanvasView work={work} issues={displayIssues} findingsOpen={findingsOpen} edit={edit} setDefinition={setDefinition} onRequestRemoveStatus={setPendingRemovalIndex} /> },
          ]}
        />
      </div>
      <CustomerPreviewModal
        open={previewOpen}
        onOpenChange={setPreviewOpen}
        workflowName={work.name.trim() || initial.name}
        stages={stages}
        returnFocusRef={previewButton}
      />
      <ConfirmDialog
        open={reloadConfirmOpen}
        onOpenChange={setReloadConfirmOpen}
        title="Reload latest server draft?"
        description="Reloading replaces your unsaved edits in this browser tab with the newest version saved on the server."
        confirmLabel="Reload latest draft"
        destructive
        onConfirm={() => void reloadLatestDraft()}
      />
      <ConfirmDialog
        open={pendingNav !== null}
        onOpenChange={(open) => {
          if (!open) setPendingNav(null);
        }}
        title="Leave without saving?"
        description="You have unsaved changes in this workflow draft. Staying keeps your edits; discarding leaves without saving."
        confirmLabel="Discard and leave"
        cancelLabel="Stay on draft"
        destructive
        onConfirm={() => {
          const target = pendingNav;
          setPendingNav(null);
          setDirty(false);
          if (!target) return;
          if (target.anchor.isConnected) {
            bypassLeaveGuardRef.current = true;
            try {
              target.anchor.click();
            } finally {
              bypassLeaveGuardRef.current = false;
            }
          } else {
            navigate(target.href);
          }
        }}
      />
      <RemoveStatusDialog
        open={pendingRemovalIndex !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRemovalIndex(null);
        }}
        definition={work.definition}
        index={pendingRemovalIndex}
        onConfirm={confirmRemoveStatus}
      />
    </>
  );
}

/**
 * Increment 26 D7: enrich stage-question issues (such as TEXT_MARKUP on a prompt) with the phase name and
 * 1-based question number so administrators can locate the problem immediately in the findings list.
 */
export function formatIssueForDisplay(issue: WorkflowIssue, definition: DraftDefinition): WorkflowIssue {
  const match = /^stages\.(\d+)\.questions\.(\d+)\.prompt$/.exec(issue.path);
  if (!match) return issue;
  const stageIndex = Number(match[1]);
  const questionIndex = Number(match[2]);
  const stages = (definition.stages ?? []) as WorkflowStage[];
  const stage = stages[stageIndex];
  const phaseName = stage?.customerLabel?.trim() || stage?.staffLabel?.trim() || `Phase ${stageIndex + 1}`;
  const prefix = `Phase “${phaseName}”, Question ${questionIndex + 1}: `;
  if (issue.message.startsWith(prefix)) return issue;
  return { ...issue, message: `${prefix}${issue.message}` };
}

/**
 * Increment 07 QA: phases derived from the statuses (or their classic groups); the classic groups are removed in the
 * same step, since a draft may not use both (STAGES_WITH_PHASES). Exported for tests.
 */
export function startPhases(definition: DraftDefinition): DraftDefinition {
  const stages = deriveStages(definition);
  const { phases: _classic, ...rest } = definition;
  return { ...rest, states: definition.states.map(({ phase: _group, ...state }) => state), stages } as DraftDefinition;
}

type CatalogStatus = { key: string; staffLabel: string; customerLabel: string; tone: string; category: string; retired: boolean };

/**
 * Increment 07 QA: a phase that names a catalogue status the draft does not have adds that status to the draft
 * (labels and tone from the catalogue, no transitions). Publishing still reports it until it has transitions.
 * Exported for tests.
 */
export function addCatalogStatuses(definition: DraftDefinition, catalog: readonly CatalogStatus[]): { definition: DraftDefinition; added: string[] } {
  const have = new Set(definition.states.map((state) => state.key));
  const wanted = ((definition.stages ?? []) as { statusKeys?: string[] }[]).flatMap((stage) => stage.statusKeys ?? []);
  const added: string[] = [];
  const states = [...definition.states];
  for (const key of wanted) {
    if (have.has(key)) continue;
    const entry = catalog.find((item) => item.key === key && !item.retired);
    if (!entry) continue;
    have.add(key);
    added.push(key);
    const kind = entry.category === "done" || entry.category === "canceled" ? "terminal" : "active";
    states.push({ key, label: entry.staffLabel, customerLabel: entry.customerLabel, kind, tone: entry.tone } as DraftDefinition["states"][number]);
  }
  return { definition: added.length ? ({ ...definition, states } as DraftDefinition) : definition, added };
}

/** Increment 07 (D1): the phase editor (package A) over `definition.stages`; the server validates on save. */
function PhasesView(props: {
  definition: DraftDefinition;
  issues: WorkflowIssue[];
  disabled: boolean;
  setDefinition: (definition: DraftDefinition) => void;
  onRequestRemoveStatus: (index: number) => void;
  validationOpen: boolean;
  onValidationOpenChange: (open: boolean) => void;
  validationToggleRef?: React.RefObject<HTMLElement | null>;
  validationFocusSeq?: number;
  dirty?: boolean;
  retiredStageKeys?: readonly string[];
  onJumpToNonStageIssue?: (issue: WorkflowIssue) => void;
  focusRequest?: { stageIndex: number; group: StudioSettingGroup; nonce: number } | null;
}) {
  const {
    definition,
    issues,
    disabled,
    setDefinition,
    onRequestRemoveStatus,
    validationOpen,
    onValidationOpenChange,
    validationToggleRef,
    validationFocusSeq = 0,
    dirty = false,
    retiredStageKeys = [],
    onJumpToNonStageIssue,
    focusRequest,
  } = props;
  const trpc = useTRPC();
  const catalog = useQuery(trpc.orders.statusCatalog.list.queryOptions({ includeRetired: true }, { retry: false, staleTime: 60_000 }));
  const stages = (definition.stages ?? []) as WorkflowStage[];
  // This workflow's statuses first, with this workflow's labels; then catalogue statuses the workflow does not have
  // yet. Ticking one of those adds it to the draft (see addCatalogStatuses), so saving never fails on it.
  const catalogItems = catalog.data ?? [];
  const catalogByKey = new Map(catalogItems.map((entry) => [entry.key, entry]));
  const used = new Set(definition.states.map((state) => state.key));
  const statusOptions: PhaseStatusOption[] = [
    ...definition.states
      .filter((state) => state.key.trim())
      .map((state) => {
        const entry = catalogByKey.get(state.key);
        return {
          key: state.key,
          label: state.label.trim() || entry?.staffLabel || state.key,
          tone: state.tone,
          color: resolveStatusColor(parseOrderStatusColor((state as { color?: string | null }).color), parseOrderStatusColor(entry?.color)),
          ...(entry ? { category: entry.category, retired: entry.retired } : {}),
        };
      }),
    ...catalogItems
      .filter((entry) => !entry.retired && !used.has(entry.key))
      .map((entry) => ({ key: entry.key, label: `${entry.staffLabel} (not in this workflow yet)`, category: entry.category, tone: entry.tone, color: parseOrderStatusColor(entry.color) })),
  ];
  const [added, setAdded] = useState<string[]>([]);
  const setStages = (next: WorkflowStage[]) => {
    const result = addCatalogStatuses({ ...definition, stages: next } as DraftDefinition, catalogItems);
    if (result.added.length) setAdded((prior) => [...prior, ...result.added.filter((key) => !prior.includes(key))]);
    setDefinition(result.definition);
  };
  const addedLabels = added.filter((key) => used.has(key)).map((key) => definition.states.find((state) => state.key === key)?.label || key);
  if (!stages.length)
    return (
      <Card>
        <div className="flex flex-col gap-3">
          <h2
            id="studio-phases-heading"
            data-issue-path="stages"
            tabIndex={-1}
            className="text-lg font-semibold text-ink outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action"
          >
            Phases
          </h2>
          <p className="text-body">
            This draft has no phases yet. Customers then see progress by status, as before. Start phases from the statuses below,
            then review each phase before you publish. Existing orders keep the version they started with.
          </p>
          <div>
            <Button variant="secondary" disabled={disabled || definition.states.length === 0} onClick={() => setDefinition(startPhases(definition))}>
              Start phases from statuses
            </Button>
          </div>
        </div>
      </Card>
    );
  const stagedKeys = new Set(stages.flatMap((stage) => stage.statusKeys));
  const unusedStates = definition.states
    .map((state, index) => ({ state, index }))
    .filter(({ state }) => state.key.trim() && !stagedKeys.has(state.key));

  return (
    <div className="flex flex-col gap-3">
      <div aria-live="polite">
        {addedLabels.length ? (
          <Callout tone="info">{`${addedLabels.join(", ")}: added to this workflow's statuses. Add its transitions in the Statuses wizard.`}</Callout>
        ) : null}
      </div>
      <WorkflowStudioWorkspace
        stages={stages}
        onStagesChange={setStages}
        statusOptions={statusOptions}
        workflowStatusKeys={definition.states.map((state) => state.key)}
        issues={issues}
        validationOpen={validationOpen}
        onValidationOpenChange={onValidationOpenChange}
        validationToggleRef={validationToggleRef}
        validationFocusSeq={validationFocusSeq}
        dirty={dirty}
        retiredStageKeys={retiredStageKeys}
        slots={PHASE_FORM_SLOTS}
        disabled={disabled}
        onJumpToNonStageIssue={onJumpToNonStageIssue}
        focusRequest={focusRequest}
      />
      {unusedStates.length > 0 ? (
        <Card title="Statuses not used in any phase" headingLevel={2}>
          <p className="text-body">
            These statuses are still in this workflow draft, even though no phase uses them. You can remove them from the workflow in one step.
          </p>
          <ul className="mt-3 divide-y divide-line">
            {unusedStates.map(({ state, index }) => (
              <li key={`${state.key}-${index}`} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <OrderStatusBadge label={state.label.trim() || state.key} tone={state.tone} />
                  <span className="font-mono text-xs text-muted">{state.key}</span>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={disabled}
                  data-wf-unused-remove={state.key}
                  onClick={() => onRequestRemoveStatus(index)}
                >
                  <Trash2 aria-hidden="true" className="size-4" />
                  Remove from workflow
                  <span className="sr-only">{`: ${state.label.trim() || state.key}`}</span>
                </Button>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
    </div>
  );
}

interface StepBodyProps {
  step: WizardStepId;
  work: Editable;
  issues: WorkflowIssue[];
  stepIssues: WorkflowIssue[];
  blocked: boolean;
  findingsOpen: boolean;
  edit: (next: (current: Editable) => Editable) => void;
  setDefinition: (definition: DraftDefinition) => void;
  /** Increment 07.2: the draft proposes a new workflow (not a new version of a published one). */
  newWorkflow: boolean;
  publishable: boolean;
  dirty: boolean;
  onJump?: (issue: WorkflowIssue) => void;
  onRequestRemoveStatus: (index: number) => void;
}

function StepBody(props: StepBodyProps) {
  const { step, work, issues, stepIssues, blocked, findingsOpen, edit, setDefinition } = props;
  const { definition } = work;
  const intro: Record<WizardStepId, string> = {
    statuses: "The steps an order goes through. Exactly one is where orders start; at least one is final.",
    transitions: "Which moves are possible. Every status except a final one needs a way out.",
    who: "Who may make each move. The server enforces this for every request.",
    notices: "Whether the customer is told about each move, and whether the person moving it must write a note.",
    rules: "Optional. List what must be uploaded or accepted before an order can leave a status. Workflows without phases can also group statuses so a group locks when the order leaves it. Publishing these rules needs the workflow rules setting turned on in Settings.",
    review: "Check the summary, then publish. Orders already in progress keep the version they started on.",
  };
  const problemsTitle = blocked ? "Fix these problems to continue" : "Problems found when the draft was last saved";
  const problems =
    step === "review" || (findingsOpen && !blocked) || stepIssues.length === 0 ? null : (
      <div
        id="wf-step-problems"
        role="group"
        aria-label={problemsTitle}
        tabIndex={-1}
        className="rounded-[var(--radius-control)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action"
      >
        <IssueList
          issues={stepIssues}
          live={blocked}
          title={problemsTitle}
          onJump={props.onJump}
        />
      </div>
    );
  const noTransitions = definition.transitions.length === 0 && step !== "statuses" && step !== "transitions" && step !== "rules" && step !== "review";

  return (
    <div className="flex flex-col gap-5">
      <p className="text-body">{intro[step]}</p>
      {problems}
      {noTransitions ? <Callout tone="info">Add transitions in the Transitions step first.</Callout> : null}

      {step === "statuses" ? (
        <>
          <ol className="flex flex-col gap-4">
            {definition.states.map((state, index) => (
              <li key={index}>
                <fieldset className="rounded-[var(--radius-card)] border border-line p-4">
                  <legend className="px-1 text-sm font-semibold text-ink">{`Status ${index + 1}: ${state.label.trim() || "(no label)"}`}</legend>
                  <StatusFields state={state} index={index} issues={issues} onChange={(patch) => edit((current) => ({ ...current, ...updateState(current.definition, current.layout, index, patch) }))} />
                  <div className="mt-3 flex flex-wrap gap-2">
                    <IconButton label={`Move ${state.label || `status ${index + 1}`} up`} icon={<ArrowUp aria-hidden="true" />} size="sm" variant="ghost" disabled={index === 0} onClick={() => setDefinition(moveState(definition, index, -1))} />
                    <IconButton label={`Move ${state.label || `status ${index + 1}`} down`} icon={<ArrowDown aria-hidden="true" />} size="sm" variant="ghost" disabled={index === definition.states.length - 1} onClick={() => setDefinition(moveState(definition, index, 1))} />
                    <Button size="sm" variant="ghost" data-wf-status-remove={state.key} onClick={() => props.onRequestRemoveStatus(index)}>
                      <Trash2 aria-hidden="true" className="size-4" />
                      Remove{" "}
                      <span className="sr-only">{state.label || `status ${index + 1}`}</span>
                    </Button>
                  </div>
                </fieldset>
              </li>
            ))}
          </ol>
          <div>
            <Button variant="secondary" data-wf-add-status="" disabled={definition.states.length >= 30} onClick={() => edit((current) => { const added = addState(current.definition, current.layout); return { ...current, definition: added.definition, layout: added.layout }; })}>
              <Plus aria-hidden="true" className="size-4" />
              Add status
            </Button>
          </div>
        </>
      ) : null}

      {step === "transitions" ? (
        <>
          {definition.transitions.length === 0 ? <p className="text-body">No transitions yet.</p> : null}
          <ol className="flex flex-col gap-4">
            {definition.transitions.map((transition, index) => (
              <li key={index}>
                <fieldset className="rounded-[var(--radius-card)] border border-line p-4">
                  <legend className="px-1 text-sm font-semibold text-ink">{`Transition ${index + 1}: ${stateLabel(definition, transition.from)} to ${stateLabel(definition, transition.to)}`}</legend>
                  <TransitionRouteFields definition={definition} transition={transition} index={index} issues={issues} onChange={(patch) => setDefinition(updateTransition(definition, index, patch))} />
                  <div className="mt-3">
                    <Button size="sm" variant="ghost" aria-label={`Remove transition ${index + 1}`} onClick={() => setDefinition(removeTransition(definition, index))}>
                      <Trash2 aria-hidden="true" className="size-4" />
                      Remove
                    </Button>
                  </div>
                </fieldset>
              </li>
            ))}
          </ol>
          <div>
            <Button
              variant="secondary"
              disabled={definition.transitions.length >= 200}
              onClick={() => setDefinition({ ...definition, transitions: [...definition.transitions, newTransition(definition.states[0]?.key ?? "", definition.states[1]?.key ?? "")] })}
            >
              <Plus aria-hidden="true" className="size-4" />
              Add transition
            </Button>
          </div>
        </>
      ) : null}

      {step === "who" ? (
        <ol className="flex flex-col gap-4">
          {definition.transitions.map((transition, index) => (
            <li key={index} className="rounded-[var(--radius-card)] border border-line p-4">
              <TransitionWhoFields definition={definition} transition={transition} index={index} issues={issues} onChange={(patch) => setDefinition(updateTransition(definition, index, patch))} />
            </li>
          ))}
        </ol>
      ) : null}

      {step === "notices" ? (
        <ol className="flex flex-col gap-4">
          {definition.transitions.map((transition, index) => (
            <li key={index} className="rounded-[var(--radius-card)] border border-line p-4">
              <TransitionNoticeFields definition={definition} transition={transition} index={index} issues={issues} onChange={(patch) => setDefinition(updateTransition(definition, index, patch))} />
            </li>
          ))}
        </ol>
      ) : null}

      {step === "rules" ? (
        <>
          {definition.stages?.length ? (
            <Callout tone="info">This workflow uses phases, so status groups and their locks are set on the Phases tab. The requirements below still apply to each status.</Callout>
          ) : (
            <PhasesEditor definition={definition} issues={issues} onChange={setDefinition} />
          )}
          <AcceptanceGatesEditor definition={definition} issues={issues} onChange={setDefinition} />
          <StorageFolderEditor definition={definition} issues={issues} onChange={setDefinition} />
          <ol className="flex flex-col gap-4">
            {definition.states.map((state, index) => (
              <li key={index}>
                <fieldset className="rounded-[var(--radius-card)] border border-line p-4">
                  <legend className="px-1 text-sm font-semibold text-ink">{`Status ${index + 1}: ${state.label.trim() || "(no label)"}`}</legend>
                  <StateRulesFields definition={definition} state={state} index={index} issues={issues} onChange={(patch) => edit((current) => ({ ...current, ...updateState(current.definition, current.layout, index, patch) }))} />
                </fieldset>
              </li>
            ))}
          </ol>
        </>
      ) : null}

      {step === "review" ? <ReviewStep {...props} /> : null}
    </div>
  );
}

function ReviewStep({ work, issues, newWorkflow, publishable, dirty, onJump }: StepBodyProps) {
  const { definition } = work;
  const catalogColors = useCatalogColors();
  const reviewProblemsTitle = errorsOf(issues).length
    ? "Fix these problems before publishing"
    : "Warnings (publishing is still allowed)";
  return (
    <>
      {issues.length > 0 ? (
        <div
          id="wf-review-problems"
          role="group"
          aria-label={reviewProblemsTitle}
          tabIndex={-1}
          className="rounded-[var(--radius-card)] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action"
        >
          <IssueList issues={issues} title={reviewProblemsTitle} onJump={onJump} />
        </div>
      ) : null}
      {publishable ? <Callout tone="success">The draft has no problems and is ready to publish.</Callout> : null}
      {dirty ? <Callout tone="info">You have unsaved changes. Publishing saves them first.</Callout> : null}
      <p className="text-sm text-body">Publish opens a short dialog to add a change note and choose whether this becomes the default workflow for new orders.</p>
      <DefinitionTables definition={definition} catalogColors={catalogColors} />
      <RulesReviewSummary definition={definition} />
      {/* Increment 07.2: say where the default lives, so it can be found later. */}
      <p className="text-sm text-body">
        {newWorkflow
          ? "A draft must be published before it can be the default. You can make this new workflow the default in the publish dialog, or publish now and choose it later."
          : "A draft must be published before it can be the default."}{" "}
        You can change the default workflow any time with “Set as default” on the Workflows list.
      </p>
    </>
  );
}

export function DefinitionTables({ definition, caption = "", catalogColors }: { definition: { states: DraftState[] | readonly DraftState[]; transitions: readonly (Omit<DraftTransition, "actionLabel"> & { actionLabel?: string | undefined })[] }; caption?: string; catalogColors?: ReadonlyMap<string, OrderStatusColor | null> }) {
  const label = (key: string) => definition.states.find((state) => state.key === key)?.label || key;
  return (
    <div className="grid gap-6 xl:grid-cols-2">
      <DataTable
        caption={`Statuses${caption}`}
        showCaption
        rows={[...definition.states]}
        rowKey={(state) => `${state.key}-${definition.states.indexOf(state)}`}
        columns={[
          { key: "label", header: "Status", primary: true, cell: (state) => <OrderStatusBadge label={state.label || "(no label)"} tone={state.tone} color={stateColor(state, catalogColors)} /> },
          { key: "customer", header: "Customers see", cell: (state) => state.customerLabel },
          { key: "kind", header: "Stage", cell: (state) => KIND_LABEL[state.kind] ?? state.kind },
          { key: "key", header: "Key", hideOnMobile: true, cell: (state) => <code className="font-mono text-sm">{state.key}</code> },
        ]}
      />
      <DataTable
        caption={`Transitions${caption}`}
        showCaption
        rows={[...definition.transitions]}
        rowKey={(t) => `${t.from}-${t.to}-${definition.transitions.indexOf(t)}`}
        empty="No transitions."
        columns={[
          { key: "move", header: "Move", primary: true, cell: (t) => `${label(t.from)} to ${label(t.to)}` },
          { key: "who", header: "Who may move", cell: (t) => t.allowedBy.map((actor) => ACTOR_LABEL[actor] ?? actor).join(", ") || "Nobody" },
          { key: "notify", header: "Customer notified", cell: (t) => (t.notifyCustomer ? "Yes" : "No") },
          { key: "note", header: "Note required", hideOnMobile: true, cell: (t) => (t.requiresNote ? "Yes" : "No") },
        ]}
      />
    </div>
  );
}

/* ------------------------------------------------------------------ canvas */

export function toCanvas(definition: { states: readonly DraftState[]; transitions: readonly { from: string; to: string }[] }, layout: Layout, catalogColors?: ReadonlyMap<string, OrderStatusColor | null>) {
  const indexByKey = new Map<string, number>();
  definition.states.forEach((state, index) => {
    if (state.key && !indexByKey.has(state.key)) indexByKey.set(state.key, index);
  });
  const nodes = definition.states.map((state, index) => ({
    id: nodeId(index),
    label: state.label.trim() || state.key || `Status ${index + 1}`,
    sublabel: state.customerLabel && state.customerLabel !== state.label ? `Customers see: ${state.customerLabel}` : undefined,
    kind: KIND_LABEL[state.kind] ?? "Status",
    tone: state.tone,
    statusColor: stateColor(state, catalogColors),
    ...positionOf(layout, state.key, index),
  }));
  const edges = definition.transitions.flatMap((transition, index) => {
    const from = indexByKey.get(transition.from);
    const to = indexByKey.get(transition.to);
    return from === undefined || to === undefined ? [] : [{ id: edgeId(index), from: nodeId(from), to: nodeId(to), label: `Transition ${index + 1}` }];
  });
  return { nodes, edges };
}

function CanvasView({
  work,
  issues,
  findingsOpen,
  edit,
  setDefinition,
  onRequestRemoveStatus,
}: {
  work: Editable;
  issues: WorkflowIssue[];
  findingsOpen: boolean;
  edit: StepBodyProps["edit"];
  setDefinition: (definition: DraftDefinition) => void;
  onRequestRemoveStatus: (index: number) => void;
}) {
  const { definition, layout } = work;
  const [selected, setSelected] = useState<FlowSelection>(null);
  const [connect, setConnect] = useState({ from: "", to: "" });
  const catalogColors = useCatalogColors();
  const graph = useMemo(() => toCanvas(definition, layout, catalogColors), [definition, layout, catalogColors]);
  const keyOf = (id: string) => definition.states[indexOfId(id)]?.key ?? "";

  const addTransition = (from: string, to: string) => {
    if (!from || !to) return;
    setDefinition({ ...definition, transitions: [...definition.transitions, newTransition(from, to)] });
    setSelected({ type: "edge", id: edgeId(definition.transitions.length) });
  };
  const remove = (selection: NonNullable<FlowSelection>) => {
    const index = indexOfId(selection.id);
    if (selection.type === "node") {
      onRequestRemoveStatus(index);
      return;
    }
    setDefinition(removeTransition(definition, index));
    setSelected(null);
  };

  const selectedState = selected?.type === "node" ? definition.states[indexOfId(selected.id)] : undefined;
  const selectedTransition = selected?.type === "edge" ? definition.transitions[indexOfId(selected.id)] : undefined;
  const stateOptions = definition.states.filter((state) => state.key.trim()).map((state) => ({ value: state.key, label: state.label.trim() || state.key }));
  const unplaced = definition.transitions.length - graph.edges.length;

  return (
    <div className="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
      <div className="flex min-w-0 flex-col gap-3">
        <FlowCanvas
          label="Workflow canvas"
          height="lg"
          nodes={graph.nodes}
          edges={graph.edges}
          selected={selected}
          onSelect={setSelected}
          onMove={(id, x, y) => {
            const key = keyOf(id);
            if (key) edit((current) => ({ ...current, layout: setPosition(current.layout, key, x, y) }));
          }}
          onArrange={(positions) =>
            edit((current) => ({
              ...current,
              layout: Object.entries(positions).reduce((next, [id, at]) => {
                const key = current.definition.states[indexOfId(id)]?.key ?? "";
                return key ? setPosition(next, key, at.x, at.y) : next;
              }, current.layout),
            }))
          }
          onConnect={(from, to) => addTransition(keyOf(from), keyOf(to))}
          onDelete={remove}
        />
        {unplaced > 0 ? <Callout tone="warning">{`${unplaced} transition(s) point to a status that does not exist and are not drawn. Fix them in the Transitions step.`}</Callout> : null}
        {!findingsOpen ? <IssueList issues={issues} title="Problems found when the draft was last saved" /> : null}
      </div>
      <aside aria-label="Properties" className="flex min-w-0 flex-col gap-4">
        {selectedState && selected ? (
          <Card title={`Status: ${selectedState.label || "(no label)"}`} headingLevel={2}>
            <div className="flex flex-col gap-4">
              <StatusFields state={selectedState} index={indexOfId(selected.id)} issues={issues} onChange={(patch) => edit((current) => ({ ...current, ...updateState(current.definition, current.layout, indexOfId(selected.id), patch) }))} />
              <StateRulesFields definition={definition} state={selectedState} index={indexOfId(selected.id)} issues={issues} onChange={(patch) => edit((current) => ({ ...current, ...updateState(current.definition, current.layout, indexOfId(selected.id), patch) }))} />
              <Button variant="danger" size="sm" onClick={() => remove(selected)}>
                Remove status
              </Button>
            </div>
          </Card>
        ) : null}
        {selectedTransition && selected ? (
          <Card title={`Transition: ${stateLabel(definition, selectedTransition.from)} to ${stateLabel(definition, selectedTransition.to)}`} headingLevel={2}>
            <div className="flex flex-col gap-4">
              {(() => {
                const index = indexOfId(selected.id);
                const change = (patch: Partial<DraftTransition>) => setDefinition(updateTransition(definition, index, patch));
                const common = { definition, transition: selectedTransition, index, issues, onChange: change };
                return (
                  <>
                    <TransitionRouteFields {...common} />
                    <TransitionWhoFields {...common} />
                    <TransitionNoticeFields {...common} />
                  </>
                );
              })()}
              <Button variant="danger" size="sm" onClick={() => remove(selected)}>
                Remove transition
              </Button>
            </div>
          </Card>
        ) : null}
        {!selectedState && !selectedTransition ? (
          <Card title="Properties" headingLevel={2}>
            <p className="text-body">Select a status or a transition on the canvas to edit it here. You can also use the forms below instead of dragging.</p>
          </Card>
        ) : null}
        {definition.stages?.length ? null : (
          <Card title="Status groups (older workflows)" headingLevel={2}>
            <PhasesEditor definition={definition} issues={issues} onChange={setDefinition} />
          </Card>
        )}
        <Card title="Acceptance and storage" headingLevel={2}>
          <div className="flex flex-col gap-4">
            <AcceptanceGatesEditor definition={definition} issues={issues} onChange={setDefinition} />
            <StorageFolderEditor definition={definition} issues={issues} onChange={setDefinition} />
          </div>
        </Card>
        <Card title="Add" headingLevel={2}>
          <div className="flex flex-col gap-4">
            <Button
              variant="secondary"
              disabled={definition.states.length >= 30}
              onClick={() => {
                const added = addState(definition, layout);
                edit((current) => ({ ...current, definition: added.definition, layout: added.layout }));
                setSelected({ type: "node", id: nodeId(added.index) });
              }}
            >
              <Plus aria-hidden="true" className="size-4" />
              Add status
            </Button>
            <fieldset className="flex flex-col gap-3">
              <legend className="mb-1 text-sm font-medium text-ink">Add a transition</legend>
              <Field label="From">
                <Select value={connect.from} placeholder="Choose a status" options={stateOptions} onChange={(event) => setConnect((c) => ({ ...c, from: event.target.value }))} />
              </Field>
              <Field label="To">
                <Select value={connect.to} placeholder="Choose a status" options={stateOptions} onChange={(event) => setConnect((c) => ({ ...c, to: event.target.value }))} />
              </Field>
              <Button
                variant="secondary"
                disabled={!connect.from || !connect.to || definition.transitions.length >= 200}
                onClick={() => {
                  addTransition(connect.from, connect.to);
                  setConnect({ from: "", to: "" });
                }}
              >
                Add transition
              </Button>
            </fieldset>
          </div>
        </Card>
      </aside>
    </div>
  );
}
