/**
 * Console workflows (/admin/workflows). Owner: orders maintainer.
 * Lists workflows and open drafts; starts drafts (ReadyPackets phases, standard, blank, copy) that the designer edits.
 * Increment 07 QA: while the DEFAULT workflow's current version has no phases, a dismissible notice offers "add" and
 * "convert" drafts (an open phase-less draft of the default is converted in place only after a confirm naming it). Publishing happens
 * in the designer and always creates a new version; orders stay bound to the version they started on.
 * Increment 07.2: a summary of the default workflow for new orders, and "Set as default" on each published
 * workflow (confirm dialog, step-up; the server switches the single default in one audited transaction).
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, ChevronDown, ChevronRight, Copy, RotateCcw, Trash2, Workflow } from "lucide-react";
import { useRef, useState, type Ref, type RefObject } from "react";
import { Link, useLocation } from "wouter";
import { errorMessage, safeError, useTRPC } from "@/lib/trpc";
import { Badge, Button, Callout, Card, ConfirmDialog, DataTable, DateTime, Dialog, EmptyState, ErrorState, Field, Input, PageHeader, Select, Skeleton, StepUpCancelledError, useStepUp, useToast } from "@/ui";
import { OrderStatusBadge } from "../shared";
import { stateColor, useCatalogColors } from "./workflows/catalogColors";
import { CloneWorkflowDialog, type CloneWorkflowSource } from "./workflows/CloneWorkflowDialog";
import { PublishDraftRowAction } from "./workflows/PublishDraftDialog";
import { keyFromLabel, type DraftListRow, type WorkflowListRow } from "./workflows/model";
import { TemplateLibraryChooser, type DraftTemplateSource } from "./workflows/studio/TemplateLibraryChooser";
import { useWorkflowTransfer } from "./workflows/useWorkflowTransfer";

export default function AdminWorkflowsPage() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const toast = useToast();
  const stepUp = useStepUp();
  const [, navigate] = useLocation();
  const workflows = useQuery(trpc.orders.admin.workflows.list.queryOptions());
  const catalogColors = useCatalogColors();
  const drafts = useQuery(trpc.orders.admin.workflows.drafts.list.queryOptions());
  const install = useMutation(trpc.orders.admin.workflows.installStandard.mutationOptions());
  const createDraft = useMutation(trpc.orders.admin.workflows.drafts.create.mutationOptions());
  const [creating, setCreating] = useState(false);
  const [cloning, setCloning] = useState<CloneWorkflowSource | null>(null);
  const [discarding, setDiscarding] = useState<DraftListRow | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [noticeDismissed, setNoticeDismissed] = useState(() => phasesNoticeDismissed);
  const addPhases = useMutation(trpc.orders.admin.workflows.phases.addStandard.mutationOptions());
  const convertDefault = useMutation(trpc.orders.admin.workflows.phases.convertDefault.mutationOptions());
  const [convertAsk, setConvertAsk] = useState<{ draftId: string; draftName: string } | null>(null);
  const [makingDefault, setMakingDefault] = useState<WorkflowListRow | null>(null);
  const [archiving, setArchiving] = useState<WorkflowListRow | null>(null);
  const [restoring, setRestoring] = useState<WorkflowListRow | null>(null);
  const [deleting, setDeleting] = useState<WorkflowListRow | null>(null);
  const [archivedOpen, setArchivedOpen] = useState(false);
  // Where focus goes when the "Set as default" dialog closes: the clicked button on cancel, the summary on success
  // (the new default's button disappears).
  const defaultFocus = useRef<HTMLElement | null>(null);
  const archiveFocus = useRef<HTMLElement | null>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);
  const deleteFocus = useRef<HTMLElement | null>(null);
  const discardFocus = useRef<HTMLElement | null>(null);
  const summaryRef = useRef<HTMLParagraphElement>(null);

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: trpc.orders.admin.workflows.list.queryKey() }),
      queryClient.invalidateQueries({ queryKey: trpc.orders.admin.workflows.drafts.list.queryKey() }),
    ]);
  const transfer = useWorkflowTransfer(workflows.data ?? [], drafts.data ?? [], () => void refresh());

  const installStandard = async () => {
    setProblem(null);
    try {
      const result = await stepUp.run(() => install.mutateAsync(), { reason: "Installing the standard workflow." });
      toast.show({ tone: "success", title: result.installed ? "Standard workflow installed" : "The standard workflow was already installed" });
      await refresh();
    } catch (err) {
      if (!(err instanceof StepUpCancelledError)) setProblem(errorMessage(err));
    }
  };

  const edit = async (wf: WorkflowListRow) => {
    setProblem(null);
    if (wf.draftPublicId) return navigate(`/admin/workflows/drafts/${wf.draftPublicId}`);
    if (!wf.currentVersionPublicId) return setProblem("This workflow has no published version to start from.");
    try {
      const draft = await createDraft.mutateAsync({ from: "copy", copyVersionId: wf.currentVersionPublicId, workflowId: wf.publicId });
      await refresh();
      navigate(`/admin/workflows/drafts/${draft.publicId}`);
    } catch (err) {
      const existing = (safeError(err)?.details as { draftId?: unknown } | undefined)?.draftId;
      if (typeof existing === "string") return navigate(`/admin/workflows/drafts/${existing}`);
      setProblem(errorMessage(err));
    }
  };

  const openPhases = (draftId: string) => navigate(`/admin/workflows/drafts/${draftId}`);
  const startPhases = async (kind: "add" | "convert") => {
    setProblem(null);
    try {
      if (kind === "add") {
        const result = await addPhases.mutateAsync();
        toast.show({ tone: result.created ? "success" : "info", title: result.created ? "Phases draft started" : "Opening the existing phases draft" });
        await refresh();
        return openPhases(result.draftId);
      }
      const result = await convertDefault.mutateAsync({});
      // An open draft of the default without phases is only converted after an explicit confirm naming it.
      if (result.outcome === "needs_confirm") return setConvertAsk({ draftId: result.draftId, draftName: result.draftName });
      toast.show({
        tone: result.outcome === "created" ? "success" : "info",
        title: result.outcome === "created" ? `Started a phases draft of ${result.draftName}` : `Opened the draft “${result.draftName}”: it already has phases`,
      });
      await refresh();
      openPhases(result.draftId);
    } catch (err) {
      setProblem(errorMessage(err));
    }
  };
  const convertInPlace = async (draftId: string) => {
    const result = await convertDefault.mutateAsync({ convertDraftId: draftId });
    toast.show({ tone: "success", title: `Converted the draft “${result.draftName}” to phases` });
    await refresh();
    openPhases(result.draftId);
  };
  const dismissNotice = () => {
    phasesNoticeDismissed = true;
    setNoticeDismissed(true);
  };

  const header = (
    <PageHeader
      title="Workflows"
      description="Order statuses and who may move an order between them. Publishing creates a new version; existing orders keep theirs. Use Statuses and colours to change the labels and badge colours shared by every workflow."
      actions={
        workflows.data ? (
          <>
            <Button asChild variant="secondary">
              <Link href="/admin/workflows/statuses">Statuses and colours</Link>
            </Button>
            <Button onClick={() => setCreating(true)}>New workflow</Button>
            {transfer.importAction}
          </>
        ) : null
      }
    />
  );
  if (workflows.isPending)
    return (
      <>
        {header}
        <Skeleton lines={6} />
      </>
    );
  if (workflows.error)
    return (
      <>
        {header}
        <ErrorState error={workflows.error} onRetry={() => void workflows.refetch()} />
      </>
    );
  const rows = workflows.data;
  const activeRows = rows.filter((wf) => !wf.archivedAt);
  const archivedRows = rows.filter((wf) => Boolean(wf.archivedAt));
  const draftRows = drafts.data ?? [];
  const defaultWorkflow = activeRows.find((wf) => wf.isDefault && wf.currentVersionPublicId) ?? null;
  // Lead QA (8): keyed on the default workflow, so new orders can't silently keep using a phase-less default.
  const showPhasesNotice = !noticeDismissed && defaultWorkflow !== null && (defaultWorkflow.definition?.stages?.length ?? 0) === 0;
  return (
    <>
      {header}
      <div className="flex flex-col gap-6">
        {transfer.toolbar}
        {problem ? (
          <Callout tone="danger" live="assertive">
            {problem}
          </Callout>
        ) : null}
        <DefaultWorkflowSummary ref={summaryRef} workflow={defaultWorkflow} />
        {showPhasesNotice ? (
          <section aria-labelledby="phases-notice-title" className="flex flex-col gap-3 rounded-[var(--radius-card)] border border-line bg-surface p-4 sm:p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <h2 id="phases-notice-title" className="text-lg font-semibold text-ink">
                Your default workflow does not use phases yet
              </h2>
              <Button size="sm" variant="ghost" className="min-h-11 min-w-11" aria-label="Dismiss the phases notice" onClick={dismissNotice}>
                Dismiss
              </Button>
            </div>
            <p className="max-w-3xl text-body">
              Phases group statuses into the steps a customer recognises, such as payment, intake, review and delivery. Customers see a progress bar, each phase can ask for uploads or answers, and staff
              review and accept each phase. Both choices below only start a draft: nothing changes for orders until you publish, and existing orders keep the version they started on.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button loading={addPhases.isPending} disabled={convertDefault.isPending} onClick={() => void startPhases("add")}>
                Add the ReadyPackets phases workflow
              </Button>
              {defaultWorkflow ? (
                <Button variant="secondary" loading={convertDefault.isPending} disabled={addPhases.isPending} onClick={() => void startPhases("convert")}>
                  {`Convert ${defaultWorkflow.name} to phases`}
                </Button>
              ) : null}
            </div>
          </section>
        ) : null}
        {activeRows.length === 0 ? (
          <EmptyState
            icon={Workflow}
            title="No workflow installed yet"
            description="Install the standard workflow (Submitted, In review, Waiting on customer, Completed, Cancelled) now, or design your own with New workflow."
            action={
              <Button loading={install.isPending} onClick={() => void installStandard()}>
                Install the standard workflow now
              </Button>
            }
          />
        ) : (
          <div className="grid gap-4 lg:grid-cols-2">
            {activeRows.map((wf) => (
              <Card
                key={wf.publicId}
                as="article"
                title={wf.name}
                description={`${wf.workflowKey} · version ${wf.versionNumber}`}
                actions={wf.isDefault ? <Badge tone="brand">Default</Badge> : null}
                footer={
                  <div className="flex flex-wrap items-center gap-2">
                    {wf.isDefault ? null : wf.currentVersionPublicId ? (
                      <Button
                        size="sm"
                        className="min-h-11 min-w-11"
                        aria-label={`Set as default: ${wf.name}`}
                        onClick={(event) => {
                          defaultFocus.current = event.currentTarget;
                          setMakingDefault(wf);
                        }}
                      >
                        Set as default
                      </Button>
                    ) : null}
                    <Button size="sm" variant="secondary" className="min-h-11 min-w-11" aria-label={`${wf.draftPublicId ? "Continue draft" : "Edit"} ${wf.name}`} loading={createDraft.isPending && createDraft.variables?.workflowId === wf.publicId} onClick={() => void edit(wf)}>
                      {wf.draftPublicId ? "Continue draft" : "Edit"}
                    </Button>
                    {wf.currentVersionPublicId ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        className="min-h-11 min-w-11"
                        leadingIcon={<Copy aria-hidden="true" />}
                        aria-label={`Clone ${wf.name}`}
                        onClick={() =>
                          setCloning({
                            kind: "workflow",
                            workflowPublicId: wf.publicId,
                            workflowName: wf.name,
                            defaultVersionPublicId: wf.currentVersionPublicId!,
                          })
                        }
                      >
                        Clone
                      </Button>
                    ) : null}
                    <Link href={`/admin/workflows/${wf.publicId}/versions`} aria-label={`Versions of ${wf.name}`} className="inline-flex min-h-11 items-center px-1 text-sm font-semibold text-link underline-offset-2 hover:underline">
                      Versions
                    </Link>
                    {wf.versionNumber >= 2 ? (
                      <Link
                        href={`/admin/workflows/${wf.publicId}/versions#compare`}
                        aria-label={`Compare versions of ${wf.name}`}
                        className="inline-flex min-h-11 items-center px-1 text-sm font-semibold text-link underline-offset-2 hover:underline"
                      >
                        Compare versions
                      </Link>
                    ) : null}
                    {transfer.exportAction(wf.workflowKey, wf.name)}
                    {!wf.isDefault && wf.currentVersionPublicId ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="min-h-11 min-w-11"
                        leadingIcon={<Archive aria-hidden="true" />}
                        aria-label={`Archive ${wf.name}`}
                        onClick={(event) => {
                          archiveFocus.current = event.currentTarget;
                          setArchiving(wf);
                        }}
                      >
                        Archive
                      </Button>
                    ) : null}
                  </div>
                }
              >
                <div className="grid min-w-0 gap-3">
                  {transfer.selectionControl(wf.workflowKey, wf.name)}
                  {wf.isDefault ? (
                    <p className="text-sm text-body">New orders use this workflow (version {wf.versionNumber}).</p>
                  ) : !wf.currentVersionPublicId ? (
                    <p className="text-sm text-body">Publish a version before this workflow can be the default.</p>
                  ) : null}
                  {wf.definition ? (
                    <ul aria-label={`Statuses in ${wf.name}`} className="flex flex-wrap gap-2">
                      {wf.definition.states.map((state) => (
                        <li key={state.key}>
                          <OrderStatusBadge label={state.label} tone={state.tone} color={stateColor(state, catalogColors)} />
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-body">No published version.</p>
                  )}
                </div>
              </Card>
            ))}
          </div>
        )}
        <p id="drafts-default-hint" className="-mb-3 max-w-3xl text-sm text-body">
          A draft must be published before it can be the default workflow. A draft for a new workflow can be made the default when you publish it, and you can change the default any time
          with “Set as default” on a published workflow above.
        </p>
        <DataTable
          caption="Drafts"
          showCaption
          rows={draftRows}
          rowKey={(draft) => draft.publicId}
          empty={drafts.isPending ? "Loading drafts…" : "No drafts. Edit a workflow or start a new one. Publish a draft before making it the default."}
          columns={[
            {
              key: "name",
              header: "Draft",
              primary: true,
              cell: (draft) => (
                <div className="grid min-w-0 gap-3">
                  <Link href={`/admin/workflows/drafts/${draft.publicId}`} className="inline-flex min-h-11 items-center font-semibold text-link underline-offset-2 hover:underline">
                    {draft.name}
                  </Link>
                  {draft.workflowPublicId === null ? transfer.selectionControl(draft.workflowKey, draft.name) : null}
                </div>
              ),
            },
            { key: "kind", header: "For", cell: (draft) => (draft.workflowPublicId ? `New version of ${draft.workflowKey}` : `New workflow ${draft.workflowKey}`) },
            {
              key: "issues",
              header: "Problems",
              cell: (draft) =>
                draft.errorCount ? <Badge tone="danger">{`${draft.errorCount} to fix`}</Badge> : draft.warningCount ? <Badge tone="warning">{`${draft.warningCount} warning${draft.warningCount === 1 ? "" : "s"}`}</Badge> : <Badge tone="success">Ready</Badge>,
            },
            { key: "updated", header: "Last saved", hideOnMobile: true, cell: (draft) => <DateTime value={draft.updatedAt} /> },
          ]}
          rowActions={(draft) => (
            <div className="flex flex-wrap gap-2 md:justify-end">
              <PublishDraftRowAction
                draft={{
                  publicId: draft.publicId,
                  name: draft.name,
                  rowVersion: draft.rowVersion,
                  errorCount: draft.errorCount,
                  newWorkflow: draft.workflowPublicId === null,
                  defaultState: (() => {
                    if (draft.workflowPublicId === null) return "not_default";
                    const target = rows.find((w) => w.publicId === draft.workflowPublicId);
                    if (!target) return "unknown";
                    return target.isDefault ? "already_default" : "not_default";
                  })(),
                }}
              />
              <Button
                size="sm"
                variant="secondary"
                className="min-h-11 min-w-11"
                leadingIcon={<Copy aria-hidden="true" />}
                aria-label={`Clone draft ${draft.name}`}
                onClick={() => setCloning({ kind: "draft", draftPublicId: draft.publicId, draftName: draft.name })}
              >
                Clone
              </Button>
              {draft.workflowPublicId === null ? transfer.exportAction(draft.workflowKey, draft.name) : null}
              <Button
                size="sm"
                variant="ghost"
                className="min-h-11 min-w-11"
                aria-label={`Discard draft ${draft.name}`}
                onClick={() => {
                  discardFocus.current = null;
                  setDiscarding(draft);
                }}
              >
                Discard
              </Button>
            </div>
          )}
        />
        {archivedRows.length > 0 ? (
          <section aria-labelledby="archived-workflows-heading" className="rounded-[var(--radius-card)] border border-line bg-surface p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id="archived-workflows-heading" className="text-base font-semibold text-ink">
                <button
                  type="button"
                  aria-expanded={archivedOpen}
                  aria-controls="archived-workflows-panel"
                  className="inline-flex min-h-11 items-center gap-2 rounded-md px-1 text-left font-semibold text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                  onClick={() => setArchivedOpen((open) => !open)}
                >
                  {archivedOpen ? <ChevronDown className="h-4 w-4 shrink-0" aria-hidden="true" /> : <ChevronRight className="h-4 w-4 shrink-0" aria-hidden="true" />}
                  <span>{`Archived workflows (${archivedRows.length})`}</span>
                </button>
              </h2>
            </div>
            {archivedOpen ? (
              <div id="archived-workflows-panel" className="mt-4 grid gap-4 lg:grid-cols-2">
                {archivedRows.map((wf) => {
                  const hasOrders = (wf.orderCount ?? 0) > 0;
                  const countText = `${wf.orderCount} ${wf.orderCount === 1 ? "order" : "orders"}`;
                  const blockedId = `delete-blocked-${wf.publicId}`;
                  return (
                    <Card
                      key={wf.publicId}
                      as="article"
                      title={wf.name}
                      description={`${wf.workflowKey} · version ${wf.versionNumber}`}
                      actions={<Badge tone="neutral">Archived</Badge>}
                      footer={
                        <div className="flex flex-col gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <Button
                              size="sm"
                              variant="secondary"
                              className="min-h-11 min-w-11"
                              leadingIcon={<RotateCcw aria-hidden="true" />}
                              aria-label={`Restore ${wf.name}`}
                              onClick={(event) => {
                                restoreFocus.current = event.currentTarget;
                                setRestoring(wf);
                              }}
                            >
                              Restore
                            </Button>
                            {wf.currentVersionPublicId ? (
                              <Button
                                size="sm"
                                variant="secondary"
                                className="min-h-11 min-w-11"
                                leadingIcon={<Copy aria-hidden="true" />}
                                aria-label={`Clone ${wf.name}`}
                                onClick={() =>
                                  setCloning({
                                    kind: "workflow",
                                    workflowPublicId: wf.publicId,
                                    workflowName: wf.name,
                                    defaultVersionPublicId: wf.currentVersionPublicId!,
                                  })
                                }
                              >
                                Clone
                              </Button>
                            ) : null}
                            <Link
                              href={`/admin/workflows/${wf.publicId}/versions`}
                              aria-label={`Versions of ${wf.name}`}
                              className="inline-flex min-h-11 items-center px-1 text-sm font-semibold text-link underline-offset-2 hover:underline"
                            >
                              Versions
                            </Link>
                            <Button
                              size="sm"
                              variant="danger"
                              className="min-h-11 min-w-11"
                              leadingIcon={<Trash2 aria-hidden="true" />}
                              aria-label={`Delete permanently: ${wf.name}`}
                              aria-describedby={hasOrders ? blockedId : undefined}
                              disabled={hasOrders}
                              onClick={(event) => {
                                deleteFocus.current = event.currentTarget;
                                setDeleting(wf);
                              }}
                            >
                              Delete permanently
                            </Button>
                          </div>
                          {hasOrders ? (
                            <p id={blockedId} className="text-xs text-muted [overflow-wrap:anywhere]">
                              {`Cannot delete permanently while ${countText} ${wf.orderCount === 1 ? "uses" : "use"} this workflow.`}
                            </p>
                          ) : null}
                        </div>
                      }
                    >
                      <div className="grid min-w-0 gap-1 text-sm text-body">
                        <p className="[overflow-wrap:anywhere]">
                          <span className="font-medium text-ink">Archived:</span> {wf.archivedAt ? <DateTime value={wf.archivedAt} /> : "—"}
                        </p>
                        <p className="[overflow-wrap:anywhere]">
                          <span className="font-medium text-ink">Orders:</span> {countText}
                        </p>
                      </div>
                    </Card>
                  );
                })}
              </div>
            ) : null}
          </section>
        ) : null}
      </div>
      {creating ? <NewWorkflowDialog workflows={rows} onClose={() => setCreating(false)} onCreated={(id) => void refresh().then(() => navigate(`/admin/workflows/drafts/${id}`))} /> : null}
      <CloneWorkflowDialog source={cloning} onClose={() => setCloning(null)} onCloned={(id) => void refresh().then(() => navigate(`/admin/workflows/drafts/${id}`))} />
      {convertAsk ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => (open ? undefined : setConvertAsk(null))}
          title={`Convert the draft “${convertAsk.draftName}” to phases?`}
          description="This draft has no phases yet. Converting it groups its statuses into phases and removes the older status groups. The draft stays unpublished and orders are not affected."
          confirmLabel="Convert draft"
          onConfirm={async () => {
            try {
              await convertInPlace(convertAsk.draftId);
              setConvertAsk(null);
            } catch (err) {
              setProblem(errorMessage(err));
              setConvertAsk(null);
            }
          }}
        />
      ) : null}
      {makingDefault ? (
        <SetDefaultDialog
          workflow={makingDefault}
          current={defaultWorkflow}
          returnFocus={defaultFocus}
          onSuccess={() => {
            defaultFocus.current = summaryRef.current;
          }}
          onClose={() => setMakingDefault(null)}
          onDone={() => refresh()}
        />
      ) : null}
      {archiving ? (
        <ArchiveWorkflowDialog
          workflow={archiving}
          returnFocus={archiveFocus}
          onSuccess={() => {
            archiveFocus.current = summaryRef.current;
          }}
          onClose={() => setArchiving(null)}
          onDone={() => refresh()}
        />
      ) : null}
      {restoring ? (
        <RestoreWorkflowDialog
          workflow={restoring}
          returnFocus={restoreFocus}
          onSuccess={() => {
            restoreFocus.current = summaryRef.current;
          }}
          onClose={() => setRestoring(null)}
          onDone={() => refresh()}
        />
      ) : null}
      {deleting ? (
        <DeleteWorkflowDialog
          workflow={deleting}
          returnFocus={deleteFocus}
          onSuccess={() => {
            deleteFocus.current = summaryRef.current;
          }}
          onClose={() => setDeleting(null)}
          onDone={() => refresh()}
        />
      ) : null}
      <DiscardDialog
        draft={discarding}
        returnFocusRef={discardFocus}
        onSuccess={() => {
          discardFocus.current = summaryRef.current;
        }}
        onClose={() => setDiscarding(null)}
        onDone={() => void refresh()}
      />
      {transfer.dialog}
    </>
  );
}

/** Increment 07.2: "Default workflow for new orders: <name> (version N)". Focus target after a default change. */
function DefaultWorkflowSummary({ workflow, ref }: { workflow: WorkflowListRow | null; ref: Ref<HTMLParagraphElement> }) {
  return (
    <p ref={ref} tabIndex={-1} className="rounded-[var(--radius-card)] border border-line bg-surface p-4 text-body outline-none rp-forced-border">
      {workflow ? (
        <>
          <span className="font-semibold text-ink">Default workflow for new orders:</span> <span className="break-words">{`${workflow.name} (version ${workflow.versionNumber})`}</span>
          <span className="mt-1 block text-sm">Change it with “Set as default” on another published workflow. Existing orders keep the version they started with.</span>
        </>
      ) : (
        <>
          <span className="font-semibold text-ink">Default workflow for new orders:</span> none published yet. The standard workflow is installed with the first order.
        </>
      )}
    </p>
  );
}

/**
 * Confirms making `workflow` the default. Copy matches the server: every new order (customer wizard, cart checkout,
 * staff-created, API) binds to the default's current published version when it is created; there is no per-product or
 * per-package workflow; existing orders keep their version.
 */
function SetDefaultDialog({
  workflow,
  current,
  returnFocus,
  onSuccess,
  onClose,
  onDone,
}: {
  workflow: WorkflowListRow;
  current: WorkflowListRow | null;
  returnFocus: RefObject<HTMLElement | null>;
  onSuccess: () => void;
  onClose: () => void;
  onDone: () => Promise<unknown>;
}) {
  const trpc = useTRPC();
  const toast = useToast();
  const stepUp = useStepUp();
  const setDefault = useMutation(trpc.orders.admin.workflows.setDefault.mutationOptions());
  const [problem, setProblem] = useState<string | null>(null);
  const busy = setDefault.isPending;
  const confirm = async () => {
    setProblem(null);
    try {
      const result = await stepUp.run(() => setDefault.mutateAsync({ workflowId: workflow.publicId }), { reason: "Changing the default workflow changes how new orders move." });
      toast.show(
        result.changed
          ? { tone: "success", title: `${result.name} is now the default workflow`, description: `New orders use version ${result.versionNumber}. Existing orders are unchanged.` }
          : { tone: "info", title: `${result.name} was already the default workflow` },
      );
      await onDone();
      onSuccess();
      onClose();
    } catch (err) {
      if (err instanceof StepUpCancelledError) return;
      setProblem(errorMessage(err, "The default workflow could not be changed. Please try again."));
    }
  };
  return (
    <Dialog
      open
      size="md"
      dismissible={!busy}
      returnFocusRef={returnFocus}
      onOpenChange={(open) => (open || busy ? undefined : onClose())}
      title={`Make “${workflow.name}” the default workflow?`}
      description="This changes which workflow new orders use."
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button loading={busy} onClick={() => void confirm()}>
            Set as default
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-body">
        {problem ? (
          <Callout tone="danger" live="assertive">
            {problem}
          </Callout>
        ) : null}
        <ul className="flex list-disc flex-col gap-2 pl-5">
          <li>
            {`Orders created after this use “${workflow.name}”, version ${workflow.versionNumber} (its latest published version). If you publish a newer version later, new orders use that one.`}
          </li>
          <li>This applies to every new order: orders customers place, cart checkout, orders staff create for a customer, and orders created through the API.</li>
          <li>Existing orders keep the workflow version they started with.</li>
          <li>Workflows are not chosen per product or package, so nothing else needs changing.</li>
        </ul>
        {current ? <p className="text-sm">{`Current default: ${current.name} (version ${current.versionNumber}). You can switch back any time.`}</p> : null}
      </div>
    </Dialog>
  );
}

/** Increment 28.7 (R2, R8, A7): confirms archiving a published non-default workflow with step-up verification. */
function ArchiveWorkflowDialog({
  workflow,
  returnFocus,
  onSuccess,
  onClose,
  onDone,
}: {
  workflow: WorkflowListRow;
  returnFocus: RefObject<HTMLElement | null>;
  onSuccess: () => void;
  onClose: () => void;
  onDone: () => Promise<unknown>;
}) {
  const trpc = useTRPC();
  const toast = useToast();
  const stepUp = useStepUp();
  const archive = useMutation(trpc.orders.admin.workflows.archive.mutationOptions());
  const [problem, setProblem] = useState<string | null>(null);
  const busy = archive.isPending;
  const confirm = async () => {
    setProblem(null);
    try {
      const result = await stepUp.run(
        () => archive.mutateAsync({ workflowId: workflow.publicId, expectedVersion: workflow.rowVersion }),
        { reason: "Archiving a workflow removes it from active use." },
      );
      toast.show({
        tone: "success",
        title: `${result.name} archived`,
        description: "Existing orders are unaffected and no new order will use it.",
      });
      await onDone();
      onSuccess();
      onClose();
    } catch (err) {
      if (err instanceof StepUpCancelledError) return;
      setProblem(errorMessage(err, "The workflow could not be archived. Please try again."));
    }
  };
  return (
    <Dialog
      open
      size="md"
      dismissible={!busy}
      returnFocusRef={returnFocus}
      onOpenChange={(open) => (open || busy ? undefined : onClose())}
      title={`Archive “${workflow.name}”?`}
      description="Existing orders are unaffected and no new order will use it."
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button loading={busy} onClick={() => void confirm()}>
            Archive workflow
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-body">
        {problem ? (
          <Callout tone="danger" live="assertive">
            {problem}
          </Callout>
        ) : null}
        <p>
          Existing orders on this workflow are unaffected and keep working as before. No new order will use this workflow, and it cannot be edited, published, exported, or set as the default while archived.
        </p>
        <p className="text-sm text-muted">You can restore it at any time from the Archived workflows section.</p>
      </div>
    </Dialog>
  );
}

/** Increment 28.7 (R4, R8, A7): confirms restoring an archived workflow to active status (never default). */
function RestoreWorkflowDialog({
  workflow,
  returnFocus,
  onSuccess,
  onClose,
  onDone,
}: {
  workflow: WorkflowListRow;
  returnFocus: RefObject<HTMLElement | null>;
  onSuccess: () => void;
  onClose: () => void;
  onDone: () => Promise<unknown>;
}) {
  const trpc = useTRPC();
  const toast = useToast();
  const stepUp = useStepUp();
  const restore = useMutation(trpc.orders.admin.workflows.restore.mutationOptions());
  const [problem, setProblem] = useState<string | null>(null);
  const busy = restore.isPending;
  const confirm = async () => {
    setProblem(null);
    try {
      const result = await stepUp.run(
        () => restore.mutateAsync({ workflowId: workflow.publicId, expectedVersion: workflow.rowVersion }),
        { reason: "Restoring an archived workflow returns it to active workflows." },
      );
      toast.show({
        tone: "success",
        title: `${result.name} restored`,
        description: "It is back in active workflows and is not the default.",
      });
      await onDone();
      onSuccess();
      onClose();
    } catch (err) {
      if (err instanceof StepUpCancelledError) return;
      setProblem(errorMessage(err, "The workflow could not be restored. Please try again."));
    }
  };
  return (
    <Dialog
      open
      size="md"
      dismissible={!busy}
      returnFocusRef={returnFocus}
      onOpenChange={(open) => (open || busy ? undefined : onClose())}
      title={`Restore “${workflow.name}”?`}
      description="This returns the workflow to active workflows."
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button loading={busy} onClick={() => void confirm()}>
            Restore workflow
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-body">
        {problem ? (
          <Callout tone="danger" live="assertive">
            {problem}
          </Callout>
        ) : null}
        <p>
          Restoring moves “{workflow.name}” back to the active workflows list. It does not become the default workflow; existing orders are unchanged.
        </p>
      </div>
    </Dialog>
  );
}

/** Increment 28.7 (R5, R8, A7, A9): permanently deletes an archived workflow with zero usage after typing its name. */
function DeleteWorkflowDialog({
  workflow,
  returnFocus,
  onSuccess,
  onClose,
  onDone,
}: {
  workflow: WorkflowListRow;
  returnFocus: RefObject<HTMLElement | null>;
  onSuccess: () => void;
  onClose: () => void;
  onDone: () => Promise<unknown>;
}) {
  const trpc = useTRPC();
  const toast = useToast();
  const stepUp = useStepUp();
  const remove = useMutation(trpc.orders.admin.workflows.deletePermanently.mutationOptions());
  const [confirmation, setConfirmation] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const busy = remove.isPending;
  const matches = confirmation.trim() === workflow.name.trim();
  const confirm = async () => {
    if (!matches || busy) return;
    setProblem(null);
    try {
      const result = await stepUp.run(
        () => remove.mutateAsync({ workflowId: workflow.publicId, expectedVersion: workflow.rowVersion, confirmation }),
        { reason: "Permanently deleting an archived workflow cannot be undone." },
      );
      toast.show({
        tone: "success",
        title: `${result.name} deleted permanently`,
      });
      await onDone();
      onSuccess();
      onClose();
    } catch (err) {
      if (err instanceof StepUpCancelledError) return;
      setProblem(errorMessage(err, "The workflow could not be deleted. Please try again."));
    }
  };
  return (
    <Dialog
      open
      size="md"
      dismissible={!busy}
      initialFocusRef={inputRef}
      returnFocusRef={returnFocus}
      onOpenChange={(open) => (open || busy ? undefined : onClose())}
      title={`Delete “${workflow.name}” permanently?`}
      description="This permanently removes the workflow and cannot be undone."
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" loading={busy} disabled={!matches || busy} onClick={() => void confirm()}>
            Delete permanently
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-body">
        {problem ? (
          <Callout tone="danger" live="assertive">
            {problem}
          </Callout>
        ) : null}
        <p>
          This permanently deletes “{workflow.name}”, all of its versions and layouts, and any production auto-queue entry for it. It is only allowed when no orders, related records, or automation rules reference this workflow.
        </p>
        <Field label={`Type “${workflow.name}” to confirm`} required>
          <Input
            ref={inputRef}
            value={confirmation}
            disabled={busy}
            autoComplete="off"
            onChange={(event) => setConfirmation(event.currentTarget.value)}
          />
        </Field>
      </div>
    </Dialog>
  );
}

/** No browser storage for portal data (lint rule): a dismissal lasts until the page is reloaded. */
let phasesNoticeDismissed = false;
/** Tests only. */
export function resetPhasesNoticeForTests() {
  phasesNoticeDismissed = false;
}

function NewWorkflowDialog({ workflows, onClose, onCreated }: { workflows: WorkflowListRow[]; onClose: () => void; onCreated: (draftId: string) => void }) {
  const trpc = useTRPC();
  const create = useMutation(trpc.orders.admin.workflows.drafts.create.mutationOptions());
  const copyable = workflows.filter((wf) => wf.currentVersionPublicId);
  const [name, setName] = useState("");
  const [key, setKey] = useState("");
  const [keyTouched, setKeyTouched] = useState(false);
  const [from, setFrom] = useState<DraftTemplateSource>("phases");
  const [copyFrom, setCopyFrom] = useState(copyable[0]?.currentVersionPublicId ?? "");
  const [errors, setErrors] = useState<{ name?: string; key?: string; copy?: string; form?: string }>({});
  const taken = new Set(workflows.map((wf) => wf.workflowKey));

  const submit = async () => {
    const next: typeof errors = {};
    if (!name.trim()) next.name = "Enter a name.";
    if (!/^[a-z][a-z0-9_]{1,47}$/.test(key)) next.key = "Use 2 to 48 lowercase letters, digits or underscores, starting with a letter.";
    else if (taken.has(key)) next.key = "A workflow with this key already exists.";
    if (from === "copy" && !copyFrom) next.copy = "Choose the workflow to copy.";
    setErrors(next);
    if (Object.keys(next).length) return;
    try {
      const draft = await create.mutateAsync({ from, workflowKey: key, name: name.trim(), ...(from === "copy" ? { copyVersionId: copyFrom } : {}) });
      onClose();
      onCreated(draft.publicId);
    } catch (err) {
      const code = safeError(err)?.reasonCode;
      setErrors(code === "WORKFLOW_KEY_TAKEN" ? { key: errorMessage(err) } : { form: errorMessage(err) });
    }
  };

  return (
    <Dialog
      open
      size="md"
      onOpenChange={(open) => (open ? undefined : onClose())}
      title="New workflow"
      description="This starts a draft. Nothing changes for orders until you publish it."
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={create.isPending}>
            Cancel
          </Button>
          <Button loading={create.isPending} onClick={() => void submit()}>
            Create draft
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {errors.form ? (
          <Callout tone="danger" live="assertive">
            {errors.form}
          </Callout>
        ) : null}
        <Field label="Name" required error={errors.name}>
          <Input
            value={name}
            maxLength={120}
            onChange={(event) => {
              setName(event.target.value);
              if (!keyTouched) setKey(keyFromLabel(event.target.value, taken));
            }}
          />
        </Field>
        <Field label="Key" required hint="Lowercase letters, digits and underscores. It cannot be changed later." error={errors.key}>
          <Input
            value={key}
            maxLength={48}
            spellCheck={false}
            autoCapitalize="none"
            className="font-mono"
            onChange={(event) => {
              setKeyTouched(true);
              setKey(event.target.value.toLowerCase());
            }}
          />
        </Field>
        <TemplateLibraryChooser
          value={from}
          onChange={setFrom}
          hasCopyableWorkflows={copyable.length > 0}
        />
        {from === "copy" ? (
          <Field label="Workflow to copy" required error={errors.copy}>
            <Select value={copyFrom} options={copyable.map((wf) => ({ value: wf.currentVersionPublicId!, label: `${wf.name} (version ${wf.versionNumber})` }))} onChange={(event) => setCopyFrom(event.target.value)} />
          </Field>
        ) : null}
      </div>
    </Dialog>
  );
}

function DiscardDialog({
  draft,
  returnFocusRef,
  onSuccess,
  onClose,
  onDone,
}: {
  draft: DraftListRow | null;
  returnFocusRef: RefObject<HTMLElement | null>;
  onSuccess: () => void;
  onClose: () => void;
  onDone: () => void;
}) {
  const trpc = useTRPC();
  const toast = useToast();
  const discard = useMutation(trpc.orders.admin.workflows.drafts.discard.mutationOptions());
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <ConfirmDialog
      open={Boolean(draft)}
      onOpenChange={(open) => {
        if (!open) {
          setProblem(null);
          onClose();
        }
      }}
      returnFocusRef={returnFocusRef}
      title={draft ? `Discard the draft “${draft.name}”?` : "Discard draft"}
      description="The draft's unpublished changes are deleted. Published versions are not affected."
      confirmLabel="Discard draft"
      destructive
      onConfirm={async () => {
        if (!draft) return;
        try {
          await discard.mutateAsync({ draftId: draft.publicId, expectedVersion: draft.rowVersion });
          toast.show({ tone: "success", title: "Draft discarded" });
          onSuccess();
          onDone();
          onClose();
        } catch (err) {
          setProblem(errorMessage(err));
          throw err;
        }
      }}
    >
      {problem ? (
        <Callout tone="danger" live="assertive">
          {problem}
        </Callout>
      ) : null}
    </ConfirmDialog>
  );
}
