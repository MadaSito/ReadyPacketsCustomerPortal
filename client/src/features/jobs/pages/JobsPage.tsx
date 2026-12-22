import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ListChecks } from "lucide-react";
import { useRef, useState } from "react";
import { Link, useSearch } from "wouter";
import { roleHasCapability } from "@shared/capabilities";
import { JOB_INTERRUPTED_SUPERSEDED, JOB_INTERRUPTED_SUPERSEDED_LABEL } from "@shared/jobInterruptions";
import { useSession } from "@/lib/session";
import { errorMessage, safeError, useTRPC } from "@/lib/trpc";
import {
  Badge, Button, Callout, CodeIdentifier, DataTable, DateTime, EmptyState, Field, FilterBar, LoadMore,
  PageHeader, Select, StatusBadge, StepUpCancelledError, useStepUp,
} from "@/ui";
import {
  groupSelectedJobsByType,
  isAwaitingReconciliation,
  type ReconcileBatchResult,
} from "../bulkReconcile";
import { BatchAuditReference, BulkReconcileDialog, BulkReconcileResultCallout } from "../BulkReconcileDialog";
import { Id, jobStates } from "../controls";
import { ScheduleAttentionCallouts } from "../ScheduleAttentionCallouts";

const jobType = /^[a-z][a-z0-9_]*(?:[.-][a-z0-9_]+)*$/;
const stateOptions = [{ value: "", label: "All states" }, ...jobStates.map((state) => ({
  value: state, label: state === "unknown" ? "Unknown outcome" : state[0]!.toUpperCase() + state.slice(1),
}))];

function formatRowTime(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

export default function JobsPage() {
  const trpc = useTRPC();
  const qc = useQueryClient();
  const stepUp = useStepUp();
  const { me } = useSession();
  const canViewAudit = Boolean(me?.user.role && roleHasCapability(me.user.role, "audit.read"));
  const search = useSearch();
  const initialAwaiting = new URLSearchParams(search).get("awaitingReconciliation") === "1";

  const [draft, setDraft] = useState("");
  const [kind, setKind] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [awaitingOnly, setAwaitingOnly] = useState(initialAwaiting);
  const [state, setState] = useState<(typeof jobStates)[number] | "">(initialAwaiting ? "unknown" : "");

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [selectedTypes, setSelectedTypes] = useState<Map<string, string>>(() => new Map());
  const [capNotice, setCapNotice] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [preparingDialog, setPreparingDialog] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [batchResult, setBatchResult] = useState<ReconcileBatchResult | null>(null);
  const [batchError, setBatchError] = useState<{
    message: string;
    requestId?: string | null;
    batchId?: string | null;
  } | null>(null);

  const reconcileButtonRef = useRef<HTMLButtonElement>(null);
  const awaitingFilterRef = useRef<HTMLButtonElement>(null);

  const effectiveState = awaitingOnly ? "unknown" : (state || undefined);
  const result = useInfiniteQuery(trpc.jobs.admin.list.infiniteQueryOptions({
    type: kind || undefined,
    state: effectiveState,
    unreconciledOnly: awaitingOnly || undefined,
    limit: 25,
  }, { getNextPageParam: (page) => page.nextCursor ?? undefined }));

  const awaitingQuery = useQuery(trpc.jobs.admin.awaitingReconciliation.queryOptions({
    type: kind || undefined,
  }));
  const reconcileMany = useMutation(trpc.jobs.admin.reconcileMany.mutationOptions());

  const rows = result.data?.pages.flatMap((page) => page.items) ?? [];
  const selectableOnPage = rows.filter((row) => isAwaitingReconciliation(row)).length;
  const awaiting = awaitingQuery.data;
  const awaitingTotal = awaiting?.total ?? 0;

  const { groups: selectedGroups, missingTypes, hasExternalEffect } = groupSelectedJobsByType(
    selectedIds,
    selectedTypes,
    awaiting?.byType ?? [],
  );

  const clearSelection = () => {
    setSelectedIds(new Set());
    setSelectedTypes(new Map());
    setCapNotice(null);
  };

  const handleSelectedKeysChange = (next: Set<string>) => {
    setSelectedIds(next);
    setSelectedTypes((prev) => {
      const updated = new Map<string, string>();
      for (const id of next) {
        const existing = prev.get(id);
        if (existing) {
          updated.set(id, existing);
          continue;
        }
        const match = rows.find((row) => row.publicId === id);
        if (match) updated.set(id, match.type);
      }
      return updated;
    });
    setCapNotice(null);
  };

  const handleSelectAllAwaiting = () => {
    if (!awaiting || awaiting.jobs.length === 0) return;
    const nextIds = new Set<string>();
    const nextTypes = new Map<string, string>();
    for (const job of awaiting.jobs) {
      nextIds.add(job.publicId);
      nextTypes.set(job.publicId, job.type);
    }
    setSelectedIds(nextIds);
    setSelectedTypes(nextTypes);
    if (awaiting.truncated) {
      const remaining = Math.max(0, awaiting.total - awaiting.jobs.length);
      setCapNotice(
        `Selected the first ${awaiting.jobs.length} oldest ${awaiting.jobs.length === 1 ? "job" : "jobs"} awaiting reconciliation (maximum ${awaiting.batchMax} per batch). Run this action again for the remaining ${remaining}.`,
      );
    } else {
      setCapNotice(null);
    }
  };

  const handleToggleAwaitingFilter = () => {
    const next = !awaitingOnly;
    setAwaitingOnly(next);
    setState(next ? "unknown" : "");
  };

  const handleOpenDialog = async () => {
    if (selectedIds.size === 0) return;
    setBatchError(null);
    if (!awaiting || missingTypes.length > 0) {
      setPreparingDialog(true);
      try {
        await awaitingQuery.refetch();
      } finally {
        setPreparingDialog(false);
      }
    }
    setDialogOpen(true);
  };

  const handleConfirmBulk = async (externalSystemsChecked: boolean) => {
    if (selectedIds.size === 0) return;
    setSubmitting(true);
    setBatchError(null);
    setBatchResult(null);
    const ids = [...selectedIds];
    try {
      const response = await stepUp.run(
        () => reconcileMany.mutateAsync({
          publicIds: ids,
          confirmation: "RECONCILED",
          externalSystemsChecked,
        }),
        { reason: "Recording job reconciliation requires fresh verification." },
      );
      setDialogOpen(false);
      if (response.counts.failed > 0) {
        const [refreshedList, refreshedAwaiting] = await Promise.all([
          result.refetch(),
          awaitingQuery.refetch(),
        ]);
        const stillAwaitingIds = new Set<string>();
        for (const job of refreshedAwaiting.data?.jobs ?? []) {
          stillAwaitingIds.add(job.publicId);
        }
        for (const row of refreshedList.data?.pages.flatMap((page) => page.items) ?? []) {
          if (isAwaitingReconciliation(row)) {
            stillAwaitingIds.add(row.publicId);
          }
        }
        const failedIds = new Set<string>();
        const failedTypes = new Map<string, string>();
        for (const item of response.items) {
          if (item.outcome === "failed" && stillAwaitingIds.has(item.publicId)) {
            failedIds.add(item.publicId);
            const knownType = item.jobType ?? selectedTypes.get(item.publicId);
            if (knownType) failedTypes.set(item.publicId, knownType);
          }
        }
        setSelectedIds(failedIds);
        setSelectedTypes(failedTypes);
        setCapNotice(null);
        setBatchResult(response);
      } else {
        setBatchResult(response);
        clearSelection();
      }
      void qc.invalidateQueries(trpc.jobs.admin.pathFilter());
    } catch (failure) {
      if (failure instanceof StepUpCancelledError) return;
      setDialogOpen(false);
      clearSelection();
      const safe = safeError(failure);
      const detailsBatchId =
        safe?.details && typeof safe.details === "object" && "batchId" in safe.details && typeof safe.details.batchId === "string"
          ? safe.details.batchId
          : null;
      const errorRequestId = typeof safe?.requestId === "string" && safe.requestId ? safe.requestId : null;
      if (safe?.reasonCode === "JOB_RECONCILE_SUMMARY_UNRECORDED" || safe?.domainCode === "AUDIT_UNAVAILABLE") {
        setBatchError({
          message: "The jobs were recorded as reconciled, but the summary entry was not written. The list has been refreshed to show the current state.",
          requestId: errorRequestId,
          batchId: detailsBatchId,
        });
      } else if (safe?.reasonCode === "JOB_RECONCILE_CONFIRMATION_INVALID" || safe?.domainCode === "BAD_INPUT") {
        setBatchError({ message: "Type RECONCILED to confirm. The list has been refreshed to show the current state." });
      } else {
        setBatchError({ message: `${errorMessage(failure)} The list has been refreshed to show the current state.` });
      }
      void qc.invalidateQueries(trpc.jobs.admin.pathFilter());
    } finally {
      setSubmitting(false);
    }
  };

  return <>
    <PageHeader title="Jobs" description="Inspect background work, attempts, and unknown outcomes."
      actions={<Button asChild variant="secondary"><Link href="/admin/schedules">View schedules</Link></Button>} />
    <ScheduleAttentionCallouts onShowRuns={(nextType) => { setDraft(nextType); setKind(nextType); setInvalid(false); }} />
    <FilterBar search={draft} onSearchChange={setDraft} onSearchSubmit={(value) => {
      const normalized = value.trim();
      const valid = !normalized || (jobType.test(normalized) && normalized.length <= 100);
      setInvalid(!valid);
      if (valid) {
        setKind(normalized);
        clearSelection();
      }
    }} searchLabel="Filter by exact job type" searchPlaceholder="Job type, e.g. jobs.mail.deliver"
      activeCount={Number(Boolean(kind)) + Number(Boolean(state || awaitingOnly))}
      onReset={() => { setDraft(""); setKind(""); setState(""); setAwaitingOnly(false); setInvalid(false); clearSelection(); }}>
      <Field label="Job status"><Select options={stateOptions} value={awaitingOnly ? "unknown" : state} onChange={(event) => {
        const nextState = jobStates.find((value) => value === event.target.value) ?? "";
        setAwaitingOnly(false);
        setState(nextState);
      }} /></Field>
    </FilterBar>
    {invalid ? <p role="alert" className="mb-4 text-sm text-danger">Enter a job type using lowercase letters, digits, dots, hyphens or underscores.</p> : null}
    {kind ? <p className="mb-4 text-sm text-muted">Job type: <Id value={kind} /></p> : null}

    <div className="mb-4 flex flex-col gap-3 rounded-[var(--radius-card)] border border-line bg-surface p-3 sm:p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          ref={awaitingFilterRef}
          variant={awaitingOnly ? "primary" : "secondary"}
          aria-pressed={awaitingOnly}
          onClick={handleToggleAwaitingFilter}
        >
          {`Awaiting reconciliation (${awaitingTotal})`}
        </Button>
        {awaiting && awaiting.total > 0 ? (
          <Button variant="secondary" onClick={handleSelectAllAwaiting}>
            {awaiting.truncated
              ? `Select first ${awaiting.batchMax} of ${awaiting.total} awaiting reconciliation`
              : `Select all ${awaiting.total} awaiting reconciliation`}
          </Button>
        ) : null}
      </div>

      {awaiting?.truncated && !capNotice ? (
        <p className="text-sm text-body">
          Up to {awaiting.batchMax} oldest {awaiting.batchMax === 1 ? "job" : "jobs"} can be reconciled per batch. Run the action again for the remaining{" "}
          {awaiting.total - awaiting.jobs.length}.
        </p>
      ) : null}

      {selectedIds.size > 0 ? (
        <div
          role="region"
          aria-label="Bulk reconciliation actions"
          className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3"
        >
          <div role="status" aria-live="polite" className="flex flex-col gap-1 text-sm text-ink">
            <span className="font-medium tabular-nums">
              {selectedIds.size} {selectedIds.size === 1 ? "job" : "jobs"} selected for reconciliation
            </span>
            {capNotice ? <span className="text-body">{capNotice}</span> : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="ghost" onClick={clearSelection}>
              Clear selection
            </Button>
            <Button
              ref={reconcileButtonRef}
              loading={preparingDialog}
              onClick={() => void handleOpenDialog()}
            >
              {`Record reconciliation for ${selectedIds.size} selected`}
            </Button>
          </div>
        </div>
      ) : null}
    </div>

    {batchError ? (
      <div className="mb-4">
        <Callout tone="danger" title="Bulk reconciliation error" live="assertive">
          <div className="flex min-w-0 flex-col gap-2">
            <p>{batchError.message}</p>
            <BatchAuditReference
              requestId={batchError.requestId}
              batchId={batchError.batchId}
              canViewAudit={canViewAudit}
            />
          </div>
        </Callout>
      </div>
    ) : null}

    {batchResult ? (
      <div className="mb-4">
        <BulkReconcileResultCallout
          result={batchResult}
          canViewAudit={canViewAudit}
          onDismiss={() => setBatchResult(null)}
        />
      </div>
    ) : null}

    <DataTable caption="Background jobs" rows={rows} rowKey={(row) => row.publicId} loading={result.isPending}
      error={result.error} onRetry={() => void result.refetch()}
      selection={{
        selectedKeys: selectedIds,
        onSelectedKeysChange: handleSelectedKeysChange,
        isSelectable: (row) => isAwaitingReconciliation(row),
        rowLabel: (row) => `Select ${row.type} updated ${formatRowTime(row.updatedAt)}`,
        noun: selectableOnPage === 1 ? "job awaiting reconciliation" : "jobs awaiting reconciliation",
      }}
      columns={[
        { key: "type", header: "Job type", primary: true, cell: (row) => <CodeIdentifier value={row.type} className="text-sm" /> },
        {
          key: "status",
          header: "Status",
          cell: (row) => (
            <div className="flex min-w-0 flex-col items-start gap-1">
              <StatusBadge state={row.state} />
              {row.reasonCode === JOB_INTERRUPTED_SUPERSEDED ? (
                <span className="max-w-full break-words text-xs text-body">{JOB_INTERRUPTED_SUPERSEDED_LABEL}</span>
              ) : null}
            </div>
          ),
        },
        {
          key: "reconciliation",
          header: "Reconciliation",
          cell: (row) => {
            if (row.state !== "unknown") return <span className="text-muted">—</span>;
            if (row.reconciledAt) {
              return (
                <div className="flex min-w-0 flex-col items-start gap-1">
                  <Badge tone="neutral">Recorded</Badge>
                  <DateTime value={row.reconciledAt} format="relative" />
                </div>
              );
            }
            return <Badge tone="warning">Awaiting reconciliation</Badge>;
          },
        },
        { key: "attempts", header: "Attempts", align: "end", cell: (row) => <span className="tabular-nums">{row.attempt}/{row.maxAttempts}</span> },
        { key: "updated", header: "Updated", cell: (row) => <DateTime value={row.updatedAt} format="relative" /> },
      ]}
      rowActions={(row) => <Button asChild variant="secondary" className="shrink-0"><Link aria-label={`Details for job ${row.publicId}`} href={`/admin/jobs/${row.publicId}`}>Details</Link></Button>}
      empty={<EmptyState icon={ListChecks} title="No matching jobs" description="Change the filters or check back when work has been queued." />} />
    <LoadMore hasMore={result.hasNextPage} loading={result.isFetchingNextPage} onLoadMore={() => void result.fetchNextPage()}
      summary={!result.isPending && !result.isError ? `Showing ${rows.length} ${rows.length === 1 ? "job" : "jobs"}` : undefined} />

    <BulkReconcileDialog
      open={dialogOpen}
      onOpenChange={setDialogOpen}
      selectedCount={selectedIds.size}
      groups={selectedGroups}
      hasExternalEffect={hasExternalEffect}
      busy={submitting}
      error={null}
      onConfirm={handleConfirmBulk}
      returnFocusRef={selectedIds.size > 0 ? reconcileButtonRef : awaitingFilterRef}
    />
  </>;
}
