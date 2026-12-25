/**
 * Increment 28 (§3.1–§3.3, §7.2, E4, E5, N-28b, N-28c, N-28e, N-28s, N-28w):
 * Customer order workspace host for `/orders/:orderId/:tab?`.
 *
 * - Lifts a single `orders.stages.workspace` query (`E5`) shared by the horizontal phase stepper,
 *   Next-action banner, Your tasks tab badge, and `CustomerPhaseWizard`.
 * - Renders the 6 always-visible underline tabs from INCREMENT_28_CONTRACT.md §3.3
 *   (no hidden "Order details" disclosure).
 * - Preserves every existing deep link (`/intake`, `?tab=intake`, `/notes`, `/history`,
 *   `/invoices`, `/sharing`, `/refund`, `/acceptances`) and silently falls back to Overview
 *   on unknown `:tab` values with zero reflection (`N-28c`).
 * - Renders calm read-only states for Viewer grants on `/tasks` (`N-28w`) and payment waiting (`N-28e`).
 */
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, CreditCard, Users } from "lucide-react";
import { type ReactNode } from "react";
import { Link, useLocation, useSearch } from "wouter";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@server/trpc/root";
import { PRESENTATION_QUERY_KEY } from "@/app/shell/common";
import { useAuthApi } from "@/lib/authApi";
import { useTRPC } from "@/lib/trpc";
import { Badge, Button, Callout, Card, RouteTabPanel, RouteTabs } from "@/ui";
import { WorkflowRulesPanel } from "../WorkflowRulesPanel";
import { CustomerPhaseWizard, WORKSPACE_REFRESH_MS } from "../stages/CustomerPhaseWizard";
import { currentStage, isWritable, type WaitingKind } from "../stages/wizardModel";
import { OrderNextActionBanner } from "./OrderNextActionBanner";
import { OrderPhaseStepper } from "./OrderPhaseStepper";
import { ProjectTeamCard } from "./ProjectTeamCard";
import { ViewerTasksPanel } from "./ViewerTasksPanel";

type OrderDetail = inferRouterOutputs<AppRouter>["orders"]["get"];

export interface ContributedTabEntry {
  key: string;
  label: string;
  labelContent?: ReactNode;
  content: ReactNode;
}

export type CustomerWorkspaceTab = "overview" | "tasks" | "files" | "messages" | "questions" | "activity";

const PRIMARY_TABS = new Set<CustomerWorkspaceTab>([
  "overview",
  "tasks",
  "files",
  "messages",
  "questions",
  "activity",
]);

const SUB_ROUTES = new Set<string>(["invoices", "sharing", "refund", "acceptances"]);

/**
 * Resolve `:tab` and `?tab=` against the strict customer workspace allowlist (`N-28c`).
 * Unknown values fall back silently to `"overview"` and are never reflected into the DOM.
 */
export function resolveCustomerWorkspaceRoute(
  tabParam: string | undefined,
  searchString: string,
  hashString: string,
): { activeTab: CustomerWorkspaceTab; subRoute: string | null } {
  if (!tabParam && hashString === "#order-wizard-anchor") {
    return { activeTab: "tasks", subRoute: null };
  }
  const params = new URLSearchParams(searchString);
  const raw = tabParam ?? params.get("tab") ?? undefined;
  if (!raw) return { activeTab: "overview", subRoute: null };
  if (PRIMARY_TABS.has(raw as CustomerWorkspaceTab)) {
    return { activeTab: raw as CustomerWorkspaceTab, subRoute: null };
  }
  // Preserved aliases (§3.2)
  if (raw === "intake") return { activeTab: "questions", subRoute: null };
  if (raw === "notes" || raw === "history") return { activeTab: "activity", subRoute: null };
  if (SUB_ROUTES.has(raw)) return { activeTab: "overview", subRoute: raw };
  // N-28c: unknown segment falls back silently to Overview.
  return { activeTab: "overview", subRoute: null };
}

export function CustomerOrderWorkspace({
  order,
  tab,
  base,
  contributed,
  overviewContent,
  notesContent,
  sharingContent,
  nextStepCard,
  waitingAction,
  onSeeAllFiles,
}: {
  order: OrderDetail;
  tab: string | undefined;
  base: string;
  contributed: Map<string, ContributedTabEntry>;
  overviewContent: ReactNode;
  notesContent: ReactNode;
  sharingContent: ReactNode;
  nextStepCard: ReactNode;
  waitingAction: (kind: WaitingKind, options?: { derived?: boolean }) => ReactNode;
  onSeeAllFiles: () => void;
}) {
  const trpc = useTRPC();
  const api = useAuthApi();
  const [, setLocation] = useLocation();
  const search = useSearch();
  const hash = typeof window !== "undefined" ? window.location.hash : "";

  const { activeTab, subRoute } = resolveCustomerWorkspaceRoute(tab, search, hash);

  // E5: Single lifted `orders.stages.workspace` query for the entire customer workspace.
  const workspaceQuery = useQuery({
    ...trpc.orders.stages.workspace.queryOptions({ orderId: order.publicId }),
    refetchOnWindowFocus: true,
    refetchInterval: WORKSPACE_REFRESH_MS,
    refetchIntervalInBackground: false,
  });

  const workspace = workspaceQuery.data;
  const current = workspace ? currentStage(workspace) : null;
  const isViewer = order.accessRole === "viewer";

  // Query invoices only when the current phase is waiting on payment (keeps E7 allowlist minimal).
  const waitsForPayment = current?.waitingOn === "payment";
  const invoicesQuery = useQuery({
    ...trpc.compliance.invoices.listForOrder.queryOptions({ orderPublicId: order.publicId }),
    enabled: waitsForPayment,
  });
  const payableInvoice =
    invoicesQuery.data?.items.find((inv) => inv.status === "issued" && inv.issuedAt !== null && inv.balanceDueMinor > 0) ?? null;

  // §7.1 / §7.2: Public presentation supportText (cached via PRESENTATION_QUERY_KEY).
  const presentationQuery = useQuery({
    queryKey: PRESENTATION_QUERY_KEY,
    queryFn: () => api.presentation(),
    staleTime: 5 * 60_000,
    retry: false,
  });

  const hasCustomerAction =
    !isViewer &&
    Boolean(
      workspace &&
        current &&
        (isWritable(workspace, current) ||
          current.canSubmit ||
          current.canNext ||
          current.waitingOn === "status_action" ||
          (workspace.customerAcknowledgementsPending ?? 0) > 0),
    );

  const filesTab = contributed.get("files");
  const messagesTab = contributed.get("messages");
  const intakeTab = contributed.get("intake");
  const invoicesTab = contributed.get("invoices");
  const refundTab = contributed.get("refund");
  const historyTab = contributed.get("history");
  const acceptancesTab = contributed.get("acceptances");

  const tabItems = [
    {
      value: "overview" as const,
      label: "Overview",
      href: `${base}/${order.publicId}`,
    },
    {
      value: "tasks" as const,
      label: "Your tasks",
      href: `${base}/${order.publicId}/tasks`,
      // §8 item 2: never a colour-only dot; explicit text badge when customer has pending action.
      labelContent: hasCustomerAction ? (
        <span className="inline-flex items-center gap-1.5">
          <span>Your tasks</span>
          <Badge tone="info">Action needed</Badge>
        </span>
      ) : undefined,
    },
    {
      value: "files" as const,
      label: "Files",
      href: `${base}/${order.publicId}/files`,
      labelContent: filesTab?.labelContent,
    },
    {
      value: "messages" as const,
      label: "Messages",
      href: `${base}/${order.publicId}/messages`,
      labelContent: messagesTab?.labelContent,
    },
    {
      value: "questions" as const,
      label: "Questions & answers",
      href: `${base}/${order.publicId}/questions`,
    },
    {
      value: "activity" as const,
      label: "Activity",
      href: `${base}/${order.publicId}/activity`,
    },
  ];

  const renderMainPanel = (): ReactNode => {
    // Preserved sub-routes (/invoices, /sharing, /refund, /acceptances) with Back to overview link.
    if (subRoute) {
      let subContent: ReactNode = null;
      if (subRoute === "invoices") {
        subContent = invoicesTab ? (
          invoicesTab.content
        ) : (
          <Card title="Invoices">
            <p className="text-sm text-body">No invoices are available for this order yet.</p>
          </Card>
        );
      } else if (subRoute === "sharing") {
        subContent = sharingContent;
      } else if (subRoute === "refund") {
        subContent = refundTab ? (
          refundTab.content
        ) : (
          <Card title="Refund">
            <p className="text-sm text-body">No refund details are available for this order.</p>
          </Card>
        );
      } else if (subRoute === "acceptances") {
        subContent = acceptancesTab ? (
          acceptancesTab.content
        ) : (
          <Card title="Acceptances">
            <p className="text-sm text-body">No policy acceptances are recorded for this order yet.</p>
          </Card>
        );
      }
      return (
        <div className="flex flex-col gap-4">
          <div>
            <Button asChild variant="secondary" size="sm" className="min-h-11">
              <Link href={`${base}/${order.publicId}`}>
                <ArrowLeft className="size-4 shrink-0" aria-hidden="true" />
                Back to overview
              </Link>
            </Button>
          </div>
          {subContent}
        </div>
      );
    }

    if (activeTab === "overview") {
      return (
        <div className="flex flex-col gap-6">
          <OrderNextActionBanner
            orderPublicId={order.publicId}
            accessRole={order.accessRole}
            canceled={workspace?.progress.canceled}
            customerOrderAction={order.customerOrderAction}
            workspace={workspace}
            payableInvoice={
              payableInvoice
                ? { publicId: payableInvoice.invoicePublicId, invoiceNumber: payableInvoice.invoiceNumber }
                : null
            }
            invoicesLoaded={invoicesQuery.isSuccess}
          />
          {overviewContent}
        </div>
      );
    }

    if (activeTab === "tasks") {
      // N-28w: Viewer landing on /orders/:id/tasks sees a calm read-only state, never an error or unavailable action.
      if (isViewer) {
        return <ViewerTasksPanel orderPublicId={order.publicId} workspace={workspace} />;
      }
      return (
        <div id="order-wizard-anchor" tabIndex={-1} className="outline-none">
          <CustomerPhaseWizard
            orderId={order.publicId}
            workspaceState={{
              data: workspaceQuery.data,
              error: workspaceQuery.error,
              isPending: workspaceQuery.isPending,
              isError: workspaceQuery.isError,
              dataUpdatedAt: workspaceQuery.dataUpdatedAt,
              refetch: workspaceQuery.refetch,
            }}
            fallback={
              <>
                {nextStepCard}
                <WorkflowRulesPanel orderId={order.publicId} area="customer" />
              </>
            }
            waitingAction={waitingAction}
            allFilesHref={`${base}/${order.publicId}/files`}
            onSeeAllFiles={onSeeAllFiles}
            completion={
              <div className="flex flex-col gap-4">
                {nextStepCard}
                <Callout tone="success" title="Your order is complete">
                  <Link
                    href={`${base}/${order.publicId}/files`}
                    className="inline-flex min-h-11 items-center font-semibold text-action underline underline-offset-2"
                  >
                    Download your deliverables
                  </Link>
                </Callout>
              </div>
            }
          />
        </div>
      );
    }

    if (activeTab === "files") {
      return filesTab ? (
        filesTab.content
      ) : (
        <Card title="Files">
          <p className="text-sm text-body">No files have been uploaded or shared on this order yet.</p>
        </Card>
      );
    }

    if (activeTab === "messages") {
      return messagesTab ? (
        messagesTab.content
      ) : (
        <Card title="Messages">
          <p className="text-sm text-body">
            No messages yet. Send a message below to reach the ReadyPackets team about this order.
          </p>
        </Card>
      );
    }

    if (activeTab === "questions") {
      const stagesWithQuestions = (workspace?.stages ?? []).filter((s) => s.actions.answerQuestions);
      return (
        <div className="flex flex-col gap-6">
          {intakeTab ? intakeTab.content : null}
          {stagesWithQuestions.length > 0 ? (
            <Card title="Phase questions">
              <p className="text-sm text-body">
                Questions for your active phases are answered inside{" "}
                <Link
                  href={`${base}/${order.publicId}/tasks`}
                  className="font-medium text-action underline underline-offset-2"
                >
                  Your tasks
                </Link>
                .
              </p>
            </Card>
          ) : !intakeTab ? (
            <Card title="Questions & answers">
              <p className="text-sm text-body">
                {workspace?.derived
                  ? "This order does not use phase questions."
                  : "This order has no questions to answer right now."}
              </p>
            </Card>
          ) : null}
        </div>
      );
    }

    // Activity tab: Notes + Status history + contributed Order history
    return (
      <div className="flex flex-col gap-6">
        {notesContent}
        {historyTab ? historyTab.content : null}
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-6">
      <OrderPhaseStepper
        workspace={workspace}
        onSelectPhase={() => {
          setLocation(`${base}/${order.publicId}/tasks`);
        }}
      />

      <div>
        <RouteTabs
          idBase="order-tabs"
          label="Order sections"
          value={activeTab}
          items={tabItems}
        />

        {/* E4: Compact mobile/tablet shortcuts row directly beneath tabs (< lg) */}
        <nav aria-label="Order billing and sharing" className="mt-3 flex flex-wrap gap-2 lg:hidden">
          <Button asChild variant="secondary" size="sm" className="min-h-11">
            <Link href={`${base}/${order.publicId}/invoices`}>
              <CreditCard className="size-4 shrink-0" aria-hidden="true" />
              Invoices
            </Link>
          </Button>
          <Button asChild variant="secondary" size="sm" className="min-h-11">
            <Link href={`${base}/${order.publicId}/sharing`}>
              <Users className="size-4 shrink-0" aria-hidden="true" />
              Sharing
            </Link>
          </Button>
        </nav>

        <div className="mt-6 grid gap-6 lg:grid-cols-12">
          <div className="min-w-0 lg:col-span-8">
            <RouteTabPanel idBase="order-tabs" value={activeTab}>
              {renderMainPanel()}
            </RouteTabPanel>
          </div>

          <aside aria-label="Order support and shortcuts" className="flex min-w-0 flex-col gap-6 lg:col-span-4">
            <ProjectTeamCard
              orderPublicId={order.publicId}
              orderReference={order.reference}
              accessRole={order.accessRole}
              supportText={presentationQuery.data?.supportText ?? null}
            />

            <Card title="Billing & sharing" className="hidden lg:block">
              <div className="flex flex-col gap-2">
                <Button asChild variant="secondary" className="min-h-11 w-full justify-start">
                  <Link href={`${base}/${order.publicId}/invoices`}>
                    <CreditCard className="size-4 shrink-0" aria-hidden="true" />
                    Invoices
                  </Link>
                </Button>
                <Button asChild variant="secondary" className="min-h-11 w-full justify-start">
                  <Link href={`${base}/${order.publicId}/sharing`}>
                    <Users className="size-4 shrink-0" aria-hidden="true" />
                    Order sharing
                  </Link>
                </Button>
              </div>
            </Card>
          </aside>
        </div>
      </div>
    </div>
  );
}
