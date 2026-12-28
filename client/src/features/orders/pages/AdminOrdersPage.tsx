/** Console order list (/admin/orders) with filters and cursor pagination. Owner: orders maintainer. */
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { Package, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { Link, useSearch } from "wouter";
import type { TrashMoveManyOutput } from "@/features/trash/api";
import { trashErrorMessage } from "@/features/trash/model";
import { BulkMoveOrdersToTrashDialog, type BulkMoveOrderTarget } from "@/features/trash/TrashDialogs";
import { TrashNavCount } from "@/features/trash/TrashNavCount";
import { useSession } from "@/lib/session";
import { useTRPC } from "@/lib/trpc";
import { Badge, Button, Callout, DataTable, DateTime, EmptyState, Field, FilterBar, Input, LoadMore, Money, PageHeader, Select } from "@/ui";
import { NewOrderForCustomerButton } from "../ConsoleOrderTools";
import { MoveOrderToTrashButton, useCanReadTrash, useCanTrashOrders } from "../MoveOrderToTrash";
import { LOCK_LABELS, LockBadge, OrderStatusBadge, money, type LockState } from "../shared";
import { OrderListProgress } from "../stages/OrderListProgress";

const BULK_TRASH_MAX = 100;

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const STATUS_KEY = /^[a-z][a-z0-9_]{1,47}$/;

type AttentionFilter = "" | "staff_review" | "customer_response";
type Filters = {
  referencePrefix: string;
  status: string;
  lockState: string;
  customerPublicId: string;
  from: string;
  to: string;
  attention: AttentionFilter;
};
const EMPTY: Filters = { referencePrefix: "", status: "", lockState: "", customerPublicId: "", from: "", to: "", attention: "" };

function toInput(filters: Filters) {
  const ref = filters.referencePrefix.trim();
  return {
    limit: 25,
    referencePrefix: /^[A-Za-z0-9-]{1,32}$/.test(ref) ? ref : undefined,
    status: STATUS_KEY.test(filters.status) ? filters.status : undefined,
    lockState: filters.lockState ? (filters.lockState as LockState) : undefined,
    customerPublicId: ULID.test(filters.customerPublicId.trim()) ? filters.customerPublicId.trim() : undefined,
    from: filters.from ? new Date(`${filters.from}T00:00:00`) : undefined,
    to: filters.to ? new Date(`${filters.to}T23:59:59.999`) : undefined,
    attention: filters.attention === "staff_review" || filters.attention === "customer_response" ? filters.attention : undefined,
  };
}

export default function AdminOrdersPage() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { me } = useSession();
  const canTrash = useCanTrashOrders();
  const canReadTrash = useCanReadTrash();
  const resultsRef = useRef<HTMLDivElement>(null);
  const search = useSearch();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [selectionTruncated, setSelectionTruncated] = useState(false);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkOutcome, setBulkOutcome] = useState<{
    moved: number;
    cascaded: number;
    refused: number;
    refusals: Array<{ publicId: string; reference: string; message: string }>;
  } | null>(null);
  // Deep links such as /admin/orders?status=in_review or /admin/orders?attention=staff_review pre-select filters.
  const [draft, setDraft] = useState<Filters>(() => {
    const params = new URLSearchParams(search);
    const status = params.get("status") ?? "";
    const attention = params.get("attention") ?? "";
    return {
      ...EMPTY,
      status: STATUS_KEY.test(status) ? status : "",
      attention: attention === "staff_review" || attention === "customer_response" ? attention : "",
    };
  });
  // Filter controls apply immediately; the reference search applies on submit.
  const [appliedRef, setAppliedRef] = useState("");
  const applied: Filters = { ...draft, referencePrefix: appliedRef };
  const statusCatalog = useQuery(trpc.orders.statusCatalog.list.queryOptions({ includeRetired: true }, { retry: false }));
  const attentionCounts = useQuery(trpc.orders.statusCatalog.attentionCounts.queryOptions(undefined, { retry: false }));
  const workflows = useQuery(trpc.orders.admin.workflows.list.queryOptions(undefined, { enabled: me?.user.role === "admin", retry: false }));
  const list = useInfiniteQuery(trpc.orders.admin.list.infiniteQueryOptions(toInput(applied), { getNextPageParam: (page) => page.nextCursor ?? undefined }));
  const rows = list.data?.pages.flatMap((page) => page.items);
  const catalogEntries = (statusCatalog.data ?? []).map((item) => ({
    key: item.key,
    label: item.retired ? `${item.staffLabel} (retired)` : item.staffLabel,
  }));
  const workflowEntries = (workflows.data ?? [])
    .flatMap((wf) => wf.definition?.states ?? [])
    .map((state) => ({ key: state.key, label: state.label }));
  const statusOptions = [...catalogEntries, ...workflowEntries]
    .filter((entry, index, all) => all.findIndex((candidate) => candidate.key === entry.key) === index)
    .map((entry) => ({ value: entry.key, label: entry.label }));
  const activeCount = Object.values(applied).filter((value) => value !== "").length - (applied.referencePrefix ? 1 : 0);
  const clearSelection = () => {
    setSelected(new Set());
    setSelectionTruncated(false);
  };
  const set = (key: keyof Filters) => (event: { target: { value: string } }) => {
    setDraft((current) => ({ ...current, [key]: event.target.value }));
    clearSelection();
  };
  const chosen: BulkMoveOrderTarget[] = (rows ?? [])
    .filter((order) => selected.has(order.publicId))
    .map((order) => ({ publicId: order.publicId, reference: order.reference, projectName: order.projectName }));

  const handleBulkCompleted = (result: TrashMoveManyOutput, targets: readonly BulkMoveOrderTarget[]) => {
    const refById = new Map(targets.map((target) => [target.publicId, target.reference]));
    const refusals = result.results
      .filter((item) => !item.ok)
      .map((item) => ({
        publicId: item.publicId,
        reference: refById.get(item.publicId) ?? item.publicId,
        message: trashErrorMessage(item.reasonCode, item.safeMessage),
      }));
    const cascaded = result.results.reduce((sum, item) => sum + (item.ok ? (item.cascadedOrders ?? 0) : 0), 0);
    for (const item of result.results) {
      if (item.ok) {
        queryClient.removeQueries({ queryKey: trpc.orders.admin.get.queryKey({ orderId: item.publicId }) });
      }
    }
    clearSelection();
    setBulkOutcome({ moved: result.moved, cascaded, refused: result.refused, refusals });
    void queryClient.invalidateQueries({ queryKey: trpc.orders.admin.list.pathKey(), refetchType: "all" });
    void queryClient.invalidateQueries({ queryKey: trpc.orders.pathKey(), refetchType: "all" });
  };

  const bulkOutcomeTitle = bulkOutcome
    ? (() => {
        if (bulkOutcome.moved === 0) {
          return `No orders moved to the trash (${bulkOutcome.refused} skipped)`;
        }
        const movedPart = `Moved ${bulkOutcome.moved} ${bulkOutcome.moved === 1 ? "order" : "orders"} to the trash`;
        const cascadePart =
          bulkOutcome.cascaded > 0
            ? `, plus ${bulkOutcome.cascaded} added ${bulkOutcome.cascaded === 1 ? "packet" : "packets"} moved with ${bulkOutcome.moved === 1 ? "it" : "them"}`
            : "";
        const skippedPart = bulkOutcome.refused > 0 ? `; ${bulkOutcome.refused} skipped` : "";
        return `${movedPart}${cascadePart}${skippedPart}`;
      })()
    : "";

  return (
    <>
      <PageHeader
        title="Orders"
        description="Every customer order. Filter by attention, reference, status, lock, customer or date."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {canReadTrash ? (
              <Link
                href="/admin/trash"
                data-testid="orders-open-trash"
                className="inline-flex min-h-11 items-center gap-2 rounded-md border border-line-strong bg-surface px-3.5 py-2 text-sm font-medium text-ink transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action"
              >
                <Trash2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>Trash</span>
                <TrashNavCount />
              </Link>
            ) : null}
            <NewOrderForCustomerButton />
          </div>
        }
      />
      <div className="flex flex-col gap-6">
        <div role="group" aria-label="Filter orders by attention" className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant={draft.attention === "" ? "primary" : "secondary"}
            aria-pressed={draft.attention === ""}
            onClick={() => { setDraft((current) => ({ ...current, attention: "" })); clearSelection(); }}
          >
            All orders
          </Button>
          <Button
            size="sm"
            variant={draft.attention === "staff_review" ? "primary" : "secondary"}
            aria-pressed={draft.attention === "staff_review"}
            onClick={() => { setDraft((current) => ({ ...current, attention: "staff_review" })); clearSelection(); }}
          >
            {attentionCounts.data ? `Awaiting staff review (${attentionCounts.data.staffReview})` : "Awaiting staff review"}
          </Button>
          <Button
            size="sm"
            variant={draft.attention === "customer_response" ? "primary" : "secondary"}
            aria-pressed={draft.attention === "customer_response"}
            onClick={() => { setDraft((current) => ({ ...current, attention: "customer_response" })); clearSelection(); }}
          >
            {attentionCounts.data ? `Awaiting customer response (${attentionCounts.data.customerResponse})` : "Awaiting customer response"}
          </Button>
        </div>
        <FilterBar
          search={draft.referencePrefix}
          onSearchChange={(value) => setDraft((current) => ({ ...current, referencePrefix: value }))}
          onSearchSubmit={(value) => { setAppliedRef(value); clearSelection(); }}
          searchLabel="Reference starts with"
          activeCount={Math.max(activeCount, 0)}
          onReset={() => { setDraft(EMPTY); setAppliedRef(""); clearSelection(); }}
          actions={null}
        >
          {statusOptions.length > 0 ? (
            <Field label="Status">
              <Select options={statusOptions} placeholder="Any status" value={draft.status} onChange={set("status")} />
            </Field>
          ) : (
            <Field label="Status key" hint="For example in_review.">
              <Input value={draft.status} onChange={set("status")} maxLength={48} autoComplete="off" spellCheck={false} />
            </Field>
          )}
          <Field label="Lock">
            <Select options={(Object.keys(LOCK_LABELS) as LockState[]).map((s) => ({ value: s, label: LOCK_LABELS[s] }))} placeholder="Any" value={draft.lockState} onChange={set("lockState")} />
          </Field>
          <Field label="Customer ID">
            <Input value={draft.customerPublicId} onChange={set("customerPublicId")} maxLength={26} autoComplete="off" spellCheck={false} />
          </Field>
          <Field label="Created from">
            <Input type="date" value={draft.from} onChange={set("from")} />
          </Field>
          <Field label="Created to">
            <Input type="date" value={draft.to} onChange={set("to")} />
          </Field>
        </FilterBar>
        {/* Increment 09: focus lands here after a row was moved to the trash (the row itself disappears). */}
        <div ref={resultsRef} tabIndex={-1} aria-label="Order results" role="region" className="min-w-0 space-y-4 rounded-md outline-none">
        {bulkOutcome ? (
          <div role="status" aria-live="polite" data-testid="bulk-trash-outcome">
            <Callout
              tone={bulkOutcome.refused > 0 ? (bulkOutcome.moved > 0 ? "warning" : "danger") : "success"}
              title={bulkOutcomeTitle}
            >
              {bulkOutcome.refusals.length > 0 ? (
                <ul className="mt-1 list-disc space-y-1 pl-5 text-sm">
                  {bulkOutcome.refusals.map((refusal) => (
                    <li key={refusal.publicId}>
                      <span className="font-medium">{refusal.reference}:</span> {refusal.message}
                    </li>
                  ))}
                </ul>
              ) : null}
              <div className="mt-3 flex flex-wrap items-center gap-3">
                {canReadTrash ? (
                  <Link
                    href="/admin/trash"
                    className="inline-flex min-h-11 items-center text-sm font-medium text-action underline underline-offset-2 hover:text-action-strong"
                  >
                    Open Trash centre
                  </Link>
                ) : null}
                <Button size="sm" variant="secondary" className="min-h-11" onClick={() => setBulkOutcome(null)}>
                  Dismiss
                </Button>
              </div>
            </Callout>
          </div>
        ) : null}
        {canTrash && chosen.length > 0 ? (
          <div role="group" aria-label="Actions for selected orders" className="flex flex-wrap items-center gap-2">
            <Button
              variant="danger"
              className="min-h-11"
              data-testid="orders-bulk-move-to-trash"
              onClick={() => setBulkOpen(true)}
            >
              Move selected to trash ({chosen.length})
            </Button>
            <Button variant="secondary" className="min-h-11" onClick={clearSelection}>
              Clear selection
            </Button>
            {selectionTruncated || chosen.length >= BULK_TRASH_MAX ? (
              <p role="status" aria-live="polite" className="text-sm text-muted">
                {selectionTruncated
                  ? `Selection is limited to ${BULK_TRASH_MAX} orders at a time; only the first ${BULK_TRASH_MAX} were kept.`
                  : `Maximum of ${BULK_TRASH_MAX} orders selected at a time.`}
              </p>
            ) : null}
          </div>
        ) : null}
        <DataTable
          caption="Customer orders"
          rows={rows}
          loading={list.isPending}
          error={list.error}
          onRetry={() => void list.refetch()}
          rowKey={(order) => order.publicId}
          selection={
            canTrash
              ? {
                  selectedKeys: selected,
                  onSelectedKeysChange: (next) => {
                    const truncated = next.size > BULK_TRASH_MAX;
                    setSelectionTruncated(truncated);
                    setSelected(new Set([...next].slice(0, BULK_TRASH_MAX)));
                  },
                  rowLabel: (order) => `Select ${order.reference}`,
                  noun: "orders",
                }
              : undefined
          }
          rowActions={
            canTrash
              ? (order) => (
                  <MoveOrderToTrashButton orderPublicId={order.publicId} reference={order.reference} projectName={order.projectName} placement="row" successFocusRef={resultsRef} />
                )
              : undefined
          }
          columns={[
            {
              key: "reference",
              header: "Reference",
              primary: true,
              // Increment 08: stem references are up to 32 characters, so they may wrap at their hyphens on narrow screens.
              cell: (order) => (
                <span className="flex min-w-0 flex-col">
                  <Link href={`/admin/orders/${order.publicId}`} className="font-semibold break-words text-action underline-offset-2 hover:underline">
                    {order.reference}
                  </Link>
                  {order.group ? <span className="text-sm break-words text-muted">Added to {order.group.rootReference}</span> : null}
                </span>
              ),
            },
            { key: "project", header: "Project", cell: (order) => <span className="break-words">{order.projectName}</span> },
            { key: "customer", header: "Customer", hideOnMobile: true, cell: (order) => <span className="break-words">{order.ownerName ?? "—"}</span> },
            {
              key: "status",
              header: "Status",
              cell: (order) => (
                <span className="flex flex-wrap gap-1">
                  <OrderStatusBadge label={order.statusLabel} tone={order.statusTone} color={order.statusColor} />
                  {order.attentionReason === "reopen_needed" ? <Badge tone="warning">Administrator reopen needed</Badge> : null}
                  <LockBadge state={order.lockState as LockState} />
                </span>
              ),
            },
            {
              key: "phase",
              header: "Phase",
              hideOnMobile: true,
              // Increment 07 QA: the compact bar alone (its visible line already names the position and the phase);
              // the plain text only when there is no progress value yet. "—" without a phase model.
              cell: (order) =>
                order.phaseLabel && order.phaseIndex !== null && order.phaseTotal ? (
                  <div className="min-w-[9rem]">
                    {order.progressPercent === null || order.progressPercent === undefined ? (
                      <span className="text-sm break-words text-ink">{`Step ${order.phaseIndex + 1} of ${order.phaseTotal}: ${order.phaseLabel}`}</span>
                    ) : (
                      <OrderListProgress
                        name={order.reference}
                        progressPercent={order.progressPercent}
                        phaseLabel={order.phaseLabel}
                        phaseIndex={order.phaseIndex}
                        phaseTotal={order.phaseTotal}
                        canceled={order.progressCanceled}
                      />
                    )}
                  </div>
                ) : (
                  <span className="text-muted">—</span>
                ),
            },
            { key: "createdAt", header: "Created", hideOnMobile: true, cell: (order) => <DateTime value={order.createdAt} format="date" /> },
            { key: "total", header: "Total", align: "end", cell: (order) => <Money value={money(order.totalMinor, order.currency)} /> },
          ]}
          empty={<EmptyState icon={Package} title="No orders match" description="Adjust or reset the filters." />}
        />
        </div>
        <LoadMore hasMore={!!list.hasNextPage} loading={list.isFetchingNextPage} onLoadMore={() => void list.fetchNextPage()} summary={rows ? `Showing ${rows.length} orders` : undefined} />
      </div>
      {canTrash ? (
        <BulkMoveOrdersToTrashDialog
          open={bulkOpen}
          onOpenChange={setBulkOpen}
          orders={chosen}
          returnFocusRef={resultsRef}
          onCompleted={handleBulkCompleted}
          onAborted={() => {
            void queryClient.invalidateQueries({ queryKey: trpc.orders.admin.list.pathKey(), refetchType: "all" });
            void queryClient.invalidateQueries({ queryKey: trpc.orders.pathKey(), refetchType: "all" });
          }}
        />
      ) : null}
    </>
  );
}
