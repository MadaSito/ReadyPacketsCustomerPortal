/** Customer order list (/orders). Owner: orders maintainer. */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Package, Plus } from "lucide-react";
import { useState } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { NewOrderForCustomerLink, useIsStaffViewer } from "@/app/portal";
import { errorMessage, useTRPC } from "@/lib/trpc";
import { Button, Card, DataTable, DateTime, EmptyState, LoadMore, Money, PageHeader, useToast } from "@/ui";
import { ACCESS_ROLE_LABELS, LockBadge, OrderStatusBadge, money, type LockState } from "../shared";
import { CustomerOrderActionButton } from "../CustomerOrderActionButton";
import { OrderListProgress } from "../stages/OrderListProgress";

export const ORDER_BUCKET_OPTIONS = [
  { key: "all", label: "All orders" },
  { key: "needs_attention", label: "Needs your attention" },
  { key: "active", label: "Active" },
  { key: "completed", label: "Completed" },
  { key: "canceled", label: "Canceled" },
] as const;

export type OrderListBucketKey = (typeof ORDER_BUCKET_OPTIONS)[number]["key"];

const ALLOWED_BUCKETS = new Set<string>(ORDER_BUCKET_OPTIONS.map((option) => option.key));

/** Strict client allowlist for `/orders?bucket=` (N-28i): unknown values fall back silently to `"all"` and are never reflected. */
export function parseOrderListBucket(search: string): OrderListBucketKey {
  const raw = new URLSearchParams(search).get("bucket");
  return raw && ALLOWED_BUCKETS.has(raw) ? (raw as OrderListBucketKey) : "all";
}

const BUCKET_EMPTY_COPY: Record<OrderListBucketKey, { title: string; description: string }> = {
  all: {
    title: "No orders yet",
    description: "When you place an order, or someone shares one with you, it appears here.",
  },
  needs_attention: {
    title: "Nothing needs your attention",
    description: "You're all caught up on your active orders.",
  },
  active: {
    title: "No active orders",
    description: "Orders currently in progress appear here.",
  },
  completed: {
    title: "No completed orders yet",
    description: "Finished orders appear here once all phases are complete.",
  },
  canceled: {
    title: "No canceled orders",
    description: "Canceled orders appear here if any are closed before completion.",
  },
};

export default function OrdersListPage() {
  // Increment 07.1 (D4): staff/admin cannot place customer orders here; their buttons lead to the console dialog.
  const staffViewer = useIsStaffViewer();
  const trpc = useTRPC();
  const search = useSearch();
  const [, setLocation] = useLocation();
  const bucket = parseOrderListBucket(search);

  const listInput = bucket === "all" ? { limit: 25 } : { limit: 25, bucket };
  const list = useInfiniteQuery(
    trpc.orders.list.infiniteQueryOptions(listInput, { getNextPageParam: (page) => page.nextCursor ?? undefined }),
  );
  const rows = list.data?.pages.flatMap((page) => page.items);

  const selectBucket = (next: OrderListBucketKey) => {
    setLocation(next === "all" ? "/orders" : `/orders?bucket=${next}`);
  };

  const emptyCopy = BUCKET_EMPTY_COPY[bucket];

  return (
    <>
      <PageHeader
        title="Orders"
        description="Track the status of every order you own or that has been shared with you."
        actions={
          staffViewer ? (
            <NewOrderForCustomerLink />
          ) : (
            <Button asChild leadingIcon={<Plus aria-hidden />}>
              <Link href="/orders/new">New order</Link>
            </Button>
          )
        }
      />
      <div className="flex flex-col gap-6">
        <PendingInvitations />

        <nav aria-label="Filter orders by status" className="flex flex-col gap-2">
          <ul className="flex flex-wrap gap-2">
            {ORDER_BUCKET_OPTIONS.map((option) => {
              const active = bucket === option.key;
              return (
                <li key={option.key}>
                  <button
                    type="button"
                    aria-pressed={active}
                    onClick={() => selectBucket(option.key)}
                    className={`inline-flex min-h-11 max-w-full items-center rounded-full border px-4 py-1.5 text-left text-sm font-medium whitespace-normal motion-safe:transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action ${
                      active
                        ? "border-action bg-action text-on-action"
                        : "border-line bg-surface text-ink hover:border-line-strong hover:bg-surface-soft"
                    }`}
                  >
                    {option.label}
                  </button>
                </li>
              );
            })}
          </ul>
          {bucket === "needs_attention" ? (
            <p className="text-xs text-muted">
              Showing actionable orders among your 500 most recent active orders.
            </p>
          ) : null}
        </nav>

        <DataTable
          caption="Your orders"
          rows={rows}
          loading={list.isPending}
          error={list.error}
          onRetry={() => void list.refetch()}
          rowKey={(order) => order.publicId}
          columns={[
            {
              key: "reference",
              header: "Order",
              primary: true,
              cell: (order) => (
                <span className="flex min-w-0 flex-col">
                  <Link href={`/orders/${order.publicId}`} className="inline-flex min-h-11 items-center font-semibold break-words text-action underline-offset-2 hover:underline">
                    {order.projectName}
                  </Link>
                  <span className="text-sm break-words text-muted">{order.reference}</span>
                  {/* Increment 08 (D3): additions name the project's first order. */}
                  {order.group ? <span className="text-sm break-words text-muted">Added to {order.group.rootReference}</span> : null}
                </span>
              ),
            },
            {
              key: "status",
              header: "Status",
              cell: (order) => (
                <span className="flex flex-wrap gap-1">
                  <OrderStatusBadge label={order.statusLabel} tone={order.statusTone} color={order.statusColor} />
                  <LockBadge state={order.lockState as LockState} />
                </span>
              ),
            },
            // The 10rem floor only applies to the md+ table; in the phone card the bar shrinks to its cell (an unconditional
            // min-w-40 forced +57 px of horizontal scroll at a 240 px viewport).
            { key: "progress", header: "Progress", cell: (order) => <OrderListProgress name={order.projectName} progressPercent={order.progressPercent} phaseLabel={order.phaseLabel} phaseIndex={order.phaseIndex} phaseTotal={order.phaseTotal} canceled={order.progressCanceled} className="w-full md:min-w-40" /> },
            { key: "access", header: "Access", hideOnMobile: true, cell: (order) => ACCESS_ROLE_LABELS[order.accessRole] ?? order.accessRole },
            { key: "updatedAt", header: "Updated", cell: (order) => <DateTime value={order.updatedAt} format="relative" /> },
            { key: "total", header: "Total", align: "end", cell: (order) => <Money value={money(order.totalMinor, order.currency)} /> },
          ]}
          rowActions={(order) =>
            order.customerOrderAction ? (
              <CustomerOrderActionButton
                orderId={order.publicId}
                projectName={order.projectName}
                action={order.customerOrderAction}
                size="sm"
                mode="navigate"
              />
            ) : null
          }
          empty={
            <EmptyState
              icon={Package}
              title={emptyCopy.title}
              description={emptyCopy.description}
              action={
                bucket !== "all" ? (
                  <Button variant="secondary" onClick={() => selectBucket("all")}>
                    Show all orders
                  </Button>
                ) : staffViewer ? (
                  <NewOrderForCustomerLink variant="secondary" />
                ) : (
                  <Button asChild>
                    <Link href="/orders/new">Start an order</Link>
                  </Button>
                )
              }
            />
          }
        />
        <LoadMore
          hasMore={!!list.hasNextPage}
          loading={list.isFetchingNextPage}
          onLoadMore={() => void list.fetchNextPage()}
          summary={rows ? `Showing ${rows.length} ${rows.length === 1 ? "order" : "orders"}` : undefined}
        />
      </div>
    </>
  );
}

/** Invitations addressed to my verified e-mail. Hidden entirely when there are none. */
function PendingInvitations() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const toast = useToast();
  const invitations = useQuery(trpc.orders.sharing.myInvitations.queryOptions());
  const respond = useMutation(trpc.orders.sharing.respond.mutationOptions());
  const [busy, setBusy] = useState<string | null>(null);
  if (!invitations.data || invitations.data.length === 0) return null;
  const answer = async (grantId: string, accept: boolean) => {
    setBusy(grantId);
    try {
      await respond.mutateAsync({ grantId, accept });
      toast.show({ tone: "success", title: accept ? "Invitation accepted" : "Invitation declined" });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: trpc.orders.sharing.myInvitations.queryKey() }),
        queryClient.invalidateQueries({ queryKey: trpc.orders.list.pathKey() }),
        queryClient.invalidateQueries({ queryKey: trpc.orders.dashboardSummary.pathKey() }),
      ]);
    } catch (error) {
      toast.show({ tone: "danger", title: "Could not respond to the invitation", description: errorMessage(error) });
    } finally {
      setBusy(null);
    }
  };
  return (
    <Card title="Shared with you" description="You have been invited to view or contribute to these orders.">
      <ul className="flex flex-col divide-y divide-line">
        {invitations.data.map((invite) => (
          <li key={invite.publicId} className="flex flex-col gap-3 py-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <p className="font-semibold break-words text-ink">{invite.projectName}</p>
              <p className="text-sm text-muted">
                {invite.orderReference} · {invite.role === "contributor" ? "Contributor" : "Viewer"}
                {invite.expiresAt ? (
                  <>
                    {" "}
                    · expires <DateTime value={invite.expiresAt} format="date" />
                  </>
                ) : null}
              </p>
            </div>
            <div className="flex gap-2">
              <Button size="sm" variant="secondary" className="min-h-11" disabled={busy !== null} onClick={() => void answer(invite.publicId, false)}>
                Decline{" "}<span className="sr-only">invitation to {invite.projectName}</span>
              </Button>
              <Button size="sm" className="min-h-11" loading={busy === invite.publicId} disabled={busy !== null} onClick={() => void answer(invite.publicId, true)}>
                Accept{" "}<span className="sr-only">invitation to {invite.projectName}</span>
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}
