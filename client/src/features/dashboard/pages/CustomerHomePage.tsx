import { useQuery } from "@tanstack/react-query";
import { AlertCircle, ArrowRight, CheckCircle2, FileText, Inbox, LifeBuoy, MessageSquare, Package, PackagePlus } from "lucide-react";
import { Link } from "wouter";
import { useIsStaffViewer, NewOrderForCustomerLink } from "@/app/portal";
import { WIDGETS } from "@/app/registry";
import { ENGAGEMENT_CUSTOMER_WIDGET_KEY } from "@/features/engagement/routes";
import { ORDERS_RECENT_WIDGET_KEY } from "@/features/orders/routes";
import { CustomerOrderActionButton } from "@/features/orders/CustomerOrderActionButton";
import { LockBadge, OrderStatusBadge, type LockState } from "@/features/orders/shared";
import { OrderListProgress } from "@/features/orders/stages/OrderListProgress";
import { useSession } from "@/lib/session";
import { useTRPC } from "@/lib/trpc";
import { Badge, Button, Card, DateTime, EmptyState, ErrorState, PageHeader, Skeleton } from "@/ui";
import { RequiredActions } from "../components/RequiredActions";
import { WidgetGrid, widgetsFor } from "../components/WidgetGrid";

export function greeting(now = new Date()): string {
  const h = now.getHours();
  return h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}

const STEPS = [
  { icon: PackagePlus, title: "Start an order", body: "Tell us what you need and upload your source documents securely." },
  { icon: MessageSquare, title: "Stay in touch", body: "Ask questions and get updates in one secure thread per order." },
  { icon: FileText, title: "Receive your packet", body: "Download finished deliverables with a private, single-use link." },
];

function FirstOrderGuide() {
  // 07.1 D4: staff and admins do not own orders; they create them for a customer from the console.
  const staff = useIsStaffViewer();
  return (
    <Card>
      <EmptyState
        icon={PackagePlus}
        className="border-0 px-0"
        title={staff ? "Orders are placed for a customer" : "Let's get your first order started"}
        description={
          staff
            ? "This is the customer portal. Create an order for a customer from the console; it then appears in their portal."
            : "Your dashboard fills in once you have orders. Here's how it works."
        }
        action={
          staff ? (
            <div className="flex flex-wrap justify-center gap-3">
              <NewOrderForCustomerLink />
              <Button asChild variant="secondary" className="min-h-11">
                <Link href="/admin/messages">Open staff inbox</Link>
              </Button>
              <Button asChild variant="secondary" className="min-h-11">
                <Link href="/orders">Go to orders</Link>
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap justify-center gap-3">
              <Button asChild className="min-h-11">
                <Link href="/orders/new">Start an order</Link>
              </Button>
              <Button asChild variant="secondary" className="min-h-11">
                <Link href="/orders">Go to orders</Link>
              </Button>
            </div>
          )
        }
      />
      <ol className="mt-2 grid gap-4 border-t border-line pt-6 sm:grid-cols-3">
        {STEPS.map((s, i) => (
          <li key={s.title} className="flex gap-3">
            <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-full bg-action-soft text-sm font-semibold text-action" aria-hidden="true">
              {i + 1}
            </span>
            <div>
              <h3 className="font-semibold text-ink">{s.title}</h3>
              <p className="mt-1 text-sm text-body">{s.body}</p>
            </div>
          </li>
        ))}
      </ol>
    </Card>
  );
}

function KpiTile({
  label,
  value,
  href,
  icon: Icon,
  highlight = false,
  helper,
}: {
  label: string;
  value: string | number;
  href: string;
  icon: typeof Package;
  highlight?: boolean;
  helper?: string;
}) {
  return (
    <Link
      href={href}
      className={`group flex min-h-11 flex-col justify-between gap-2 rounded-[var(--radius-card)] border p-4 motion-safe:transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action ${
        highlight
          ? "border-action/50 bg-action-soft/40 hover:border-action hover:bg-action-soft/70"
          : "border-line bg-surface hover:border-line-strong hover:bg-surface-soft"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium text-body">{label}</span>
        <Icon className="size-4 shrink-0 text-action" aria-hidden="true" />
      </div>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-2xl font-semibold tabular-nums text-ink">{value}</span>
        <ArrowRight className={`size-4 shrink-0 group-hover:text-action ${highlight ? "text-body" : "text-muted"}`} aria-hidden="true" />
      </div>
      {helper ? <span className={`text-xs ${highlight ? "text-body" : "text-muted"}`}>{helper}</span> : null}
    </Link>
  );
}

function CustomerDashboardContent({
  staffViewer,
  isCustomerViewer,
}: {
  staffViewer: boolean;
  isCustomerViewer: boolean;
}) {
  const trpc = useTRPC();

  const summary = useQuery(trpc.orders.dashboardSummary.queryOptions({}));
  const recentOrders = useQuery(trpc.orders.list.queryOptions({ limit: 5 }));

  // L-28n: wait until session role is known and never query tenant-wide engagement.messages.* for staff viewers on `/`.
  const unreadMessages = useQuery(
    trpc.engagement.messages.unreadSummary.queryOptions({}, { enabled: isCustomerViewer }),
  );
  const recentThreads = useQuery(
    trpc.engagement.messages.threads.queryOptions({ limit: 3 }, { enabled: isCustomerViewer }),
  );
  const ticketSummary = useQuery(
    trpc.engagement.tickets.openSummary.queryOptions({}, { enabled: isCustomerViewer }),
  );

  if (summary.isPending || recentOrders.isPending) {
    return (
      <div className="flex flex-col gap-6">
        <div className={`grid grid-cols-2 gap-4 ${staffViewer ? "lg:grid-cols-3" : "lg:grid-cols-4"}`}>
          {Array.from({ length: staffViewer ? 3 : 4 }).map((_, idx) => (
            <Card key={idx}>
              <Skeleton lines={2} />
            </Card>
          ))}
        </div>
        <div className="grid gap-6 lg:grid-cols-12">
          <div className="lg:col-span-8">
            <Card title="Recent orders">
              <Skeleton lines={4} />
            </Card>
          </div>
          <div className="lg:col-span-4">
            <Card title="Up next">
              <Skeleton lines={3} />
            </Card>
          </div>
        </div>
      </div>
    );
  }

  if (summary.isError || recentOrders.isError) {
    return (
      <ErrorState
        error={summary.error ?? recentOrders.error}
        onRetry={() => {
          void summary.refetch();
          void recentOrders.refetch();
        }}
      />
    );
  }

  const stats = summary.data;
  const orderItems = recentOrders.data?.items ?? [];
  const hasAnyOrders =
    orderItems.length > 0 || (stats ? stats.activeCount > 0 || stats.completedCount > 0 || stats.needsAttentionCount > 0 : false);

  if (!hasAnyOrders) {
    return <FirstOrderGuide />;
  }

  const needsAttentionDisplay = stats.capped ? "500+" : stats.needsAttentionCount;
  const upNext = stats.upNext;

  return (
    <div className="flex flex-col gap-6">
      <section aria-label="Order summary">
        <div className={`grid grid-cols-2 gap-4 ${staffViewer ? "lg:grid-cols-3" : "lg:grid-cols-4"}`}>
          <KpiTile
            label="Active orders"
            value={stats.activeCount}
            href="/orders?bucket=active"
            icon={Package}
          />
          <KpiTile
            label="Needs your attention"
            value={needsAttentionDisplay}
            href="/orders?bucket=needs_attention"
            icon={AlertCircle}
            highlight={stats.needsAttentionCount > 0 || stats.capped}
            helper={stats.capped ? "Among your 500 most recent active orders" : undefined}
          />
          <KpiTile
            label="Completed orders"
            value={stats.completedCount}
            href="/orders?bucket=completed"
            icon={CheckCircle2}
          />
          {!staffViewer ? (
            <KpiTile
              label="Unread messages"
              value={unreadMessages.isPending ? "…" : (unreadMessages.data?.totalUnread ?? 0)}
              href="/messages"
              icon={MessageSquare}
              highlight={(unreadMessages.data?.totalUnread ?? 0) > 0}
            />
          ) : null}
        </div>
      </section>

      <div className="grid gap-6 lg:grid-cols-12">
        <section aria-label="Recent orders" className="flex flex-col gap-4 lg:col-span-8">
          <Card
            title="Recent orders"
            actions={
              <Button asChild size="sm" variant="secondary" className="min-h-11">
                <Link href="/orders">View all orders</Link>
              </Button>
            }
          >
            {orderItems.length === 0 ? (
              <p className="text-sm text-body">No recent orders to show.</p>
            ) : (
              <ul className="flex flex-col divide-y divide-line">
                {orderItems.map((order) => (
                  <li key={order.publicId} className="flex flex-col gap-3 py-4 first:pt-0 last:pb-0">
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                      <div className="min-w-0 flex-1">
                        <Link
                          href={`/orders/${order.publicId}`}
                          className="inline-flex min-h-11 items-center font-semibold break-words text-action underline-offset-2 hover:underline"
                        >
                          {order.projectName}
                        </Link>
                        <p className="mt-0.5 text-xs text-muted">
                          {order.reference} · Updated <DateTime value={order.updatedAt} format="relative" />
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <OrderStatusBadge label={order.statusLabel} tone={order.statusTone} color={order.statusColor} />
                        <LockBadge state={order.lockState as LockState} />
                      </div>
                    </div>

                    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                      <div className="min-w-0 flex-1">
                        <OrderListProgress
                          name={order.projectName}
                          progressPercent={order.progressPercent}
                          phaseLabel={order.phaseLabel}
                          phaseIndex={order.phaseIndex}
                          phaseTotal={order.phaseTotal}
                          canceled={order.progressCanceled}
                        />
                      </div>
                      {order.customerOrderAction ? (
                        <div className="shrink-0">
                          <CustomerOrderActionButton
                            orderId={order.publicId}
                            projectName={order.projectName}
                            action={order.customerOrderAction}
                            size="sm"
                            mode="navigate"
                          />
                        </div>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </section>

        <aside aria-label="Next steps and messages" className="flex flex-col gap-6 lg:col-span-4">
          <Card
            title="Up next"
            className={upNext ? "border-action/50 bg-action-soft/30" : undefined}
          >
            {upNext ? (
              <div className="flex flex-col gap-3">
                <div className="min-w-0">
                  <Link
                    href={`/orders/${upNext.publicId}`}
                    className="inline-flex min-h-11 items-center font-semibold break-words text-ink underline-offset-2 hover:text-action hover:underline"
                  >
                    {upNext.projectName}
                  </Link>
                  <p className="mt-0.5 text-xs text-body">{upNext.reference}</p>
                  {upNext.phaseLabel ? (
                    <p className="mt-2 text-sm text-body">
                      Current phase: <span className="font-medium text-ink">{upNext.phaseLabel}</span>
                    </p>
                  ) : null}
                </div>
                <div>
                  <CustomerOrderActionButton
                    orderId={upNext.publicId}
                    projectName={upNext.projectName}
                    action={upNext.customerOrderAction}
                    size="md"
                    mode="navigate"
                  />
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                <p className="text-sm text-body">You&apos;re all caught up. None of your orders need action right now.</p>
                <div>
                  {staffViewer ? (
                    <NewOrderForCustomerLink variant="secondary" />
                  ) : (
                    <Button asChild size="sm" variant="secondary" className="min-h-11">
                      <Link href="/orders/new">Start an order</Link>
                    </Button>
                  )}
                </div>
              </div>
            )}
          </Card>

          {staffViewer ? (
            <Card title="Staff inbox">
              <div className="flex flex-col gap-3">
                <p className="text-sm text-body">
                  Customer order messages are managed in the staff inbox.
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button asChild size="sm" variant="secondary" className="min-h-11" leadingIcon={<Inbox aria-hidden="true" />}>
                    <Link href="/admin/messages">Open staff inbox</Link>
                  </Button>
                  <Button asChild size="sm" variant="secondary" className="min-h-11">
                    <Link href="/admin/orders">Console orders</Link>
                  </Button>
                </div>
              </div>
            </Card>
          ) : (
            <Card
              title="Recent messages"
              actions={
                <Button asChild size="sm" variant="secondary" className="min-h-11">
                  <Link href="/messages">Open messages</Link>
                </Button>
              }
            >
              {recentThreads.isPending ? (
                <Skeleton lines={3} />
              ) : recentThreads.isError ? (
                <ErrorState
                  error={recentThreads.error}
                  onRetry={() => {
                    void recentThreads.refetch();
                  }}
                />
              ) : (recentThreads.data?.items.length ?? 0) === 0 ? (
                <p className="text-sm text-body">
                  No order messages yet. Open an order and select Messages to reach the ReadyPackets team.
                </p>
              ) : (
                <ul className="flex flex-col divide-y divide-line">
                  {recentThreads.data!.items.map((thread) => (
                    <li key={thread.orderPublicId} className="py-3 first:pt-0 last:pb-0">
                      <Link
                        href={`/orders/${thread.orderPublicId}/messages`}
                        className="group flex flex-col gap-1 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="min-w-0 truncate text-sm font-semibold text-action group-hover:underline">
                            {thread.projectName}
                          </span>
                          {thread.unreadCount > 0 ? (
                            <Badge tone="brand">{thread.unreadCount} unread</Badge>
                          ) : null}
                        </div>
                        <p className="line-clamp-2 break-words text-sm text-body">{thread.lastMessagePreview}</p>
                        <span className="text-xs text-muted">
                          {thread.orderReference} · <DateTime value={thread.lastMessageAt} format="relative" />
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}

              <div className="mt-4 flex items-center justify-between gap-2 border-t border-line pt-3">
                <span className="flex items-center gap-2 text-xs text-muted">
                  <LifeBuoy className="size-4 shrink-0 text-action" aria-hidden="true" />
                  {ticketSummary.data && ticketSummary.data.openCount > 0
                    ? `${ticketSummary.data.openCount} open support ${ticketSummary.data.openCount === 1 ? "ticket" : "tickets"}`
                    : "Need help outside an order?"}
                </span>
                <Link
                  href="/support"
                  className="inline-flex min-h-11 items-center text-sm font-medium text-action underline-offset-2 hover:underline"
                >
                  Support center
                </Link>
              </div>
            </Card>
          )}
        </aside>
      </div>
    </div>
  );
}

export default function CustomerHomePage() {
  const { me, view } = useSession();
  const user = me?.user;
  const staffViewer = useIsStaffViewer();
  const isCustomerViewer = view.status === "full" && !staffViewer;
  const firstName = user?.greetingName?.trim() || user?.name.trim().split(/\s+/)[0];
  // Retain banner/policy widgets (e.g. compliance-required-policies) while replacing the old orders/engagement cards.
  const replacedWidgetKeys = new Set<string>([ORDERS_RECENT_WIDGET_KEY, ENGAGEMENT_CUSTOMER_WIDGET_KEY]);
  const bannerWidgets = user
    ? widgetsFor(WIDGETS, "customer", user.role).filter((widget) => !replacedWidgetKeys.has(widget.key))
    : [];

  return (
    <div className="mx-auto w-full max-w-7xl px-4 py-6 sm:px-6 sm:py-8 lg:px-8">
      <PageHeader title={firstName ? `${greeting()}, ${firstName}` : "Welcome"} description="Here's what's happening with your ReadyPackets orders." />
      <RequiredActions />
      {bannerWidgets.length > 0 ? (
        <div className="mb-6">
          <WidgetGrid widgets={bannerWidgets} />
        </div>
      ) : null}
      <CustomerDashboardContent staffViewer={staffViewer} isCustomerViewer={isCustomerViewer} />
    </div>
  );
}
