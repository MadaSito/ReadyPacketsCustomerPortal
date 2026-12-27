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
import { ArrowLeft, CreditCard, FileCheck2, RotateCcw, Users } from "lucide-react";
import { useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { Link, useLocation, useSearch } from "wouter";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@server/trpc/root";
import { PRESENTATION_QUERY_KEY } from "@/app/shell/common";
import { useAuthApi } from "@/lib/authApi";
import { useTRPC } from "@/lib/trpc";
import { Badge, Button, Callout, Card, RouteTabPanel, RouteTabs } from "@/ui";
import {
  clearPendingOrderWizardFocus,
  consumeOrderWizardFocus,
  focusOrderWizardAnchor,
  hasPendingOrderWizardFocus,
  requestOrderWizardFocus,
  resetPendingOrderWizardFocus,
} from "../CustomerOrderActionButton";
import { WorkflowRulesPanel } from "../WorkflowRulesPanel";
import { CustomerPhaseWizard, WORKSPACE_REFRESH_MS } from "../stages/CustomerPhaseWizard";
import { currentStage, type WaitingKind } from "../stages/wizardModel";
import { OrderNextActionBanner, resolveOrderCustomerActionState } from "./OrderNextActionBanner";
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

/**
 * B2: Exhaustive set of contributed `ORDER_TABS` keys handled by `CustomerOrderWorkspace`.
 * Automated registry tests assert that every `access === "customer"` tab in `ORDER_TABS`
 * is present in this set so no customer tab can be silently dropped.
 */
export const CUSTOMER_WORKSPACE_HANDLED_TAB_KEYS = new Set<string>([
  "files",
  "messages",
  "intake",
  "invoices",
  "history",
  "refund",
  "acceptances",
]);

const SUB_ROUTE_TITLES: Record<string, string> = {
  invoices: "Invoices",
  sharing: "Order sharing",
  refund: "Refund",
  acceptances: "Acceptances",
};

// Survives route remount between `/orders/:orderId` and `/orders/:orderId/:tab` so C1 phase selection persists.
let pendingStepperSelection: { orderId: string; stageKey: string; token: number } | null = null;
let stepperSelectionSeq = 0;

/** D5: Test helper to clear cross-remount workspace navigation state between tests. */
export function resetCustomerWorkspaceNavigationState(): void {
  resetPendingOrderWizardFocus();
  pendingStepperSelection = null;
}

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
  // C6 & G6 (S28-7): Honour legacy `#order-wizard-anchor` deep links by normalizing immediately onto
  // `${base}/${order.publicId}/tasks` and clearing the hash, so subsequent tab switches (e.g. Overview)
  // never snap back to Tasks on any viewport width.
  const currentHash = typeof window !== "undefined" ? window.location.hash : "";
  useEffect(() => {
    if (typeof window === "undefined" || window.location.hash !== "#order-wizard-anchor") return;
    window.history.replaceState(null, "", `${base}/${order.publicId}/tasks${window.location.search}`);
    setLocation(`${base}/${order.publicId}/tasks`, { replace: true });
  }, [base, order.publicId, setLocation]);
  const [requestedStageKey, setRequestedStageKey] = useState<string | null>(() =>
    pendingStepperSelection && pendingStepperSelection.orderId === order.publicId
      ? pendingStepperSelection.stageKey
      : null,
  );
  const [requestedStageToken, setRequestedStageToken] = useState<number>(() =>
    pendingStepperSelection && pendingStepperSelection.orderId === order.publicId
      ? pendingStepperSelection.token
      : 0,
  );
  const [tasksFocusToken, setTasksFocusToken] = useState<number>(() =>
    hasPendingOrderWizardFocus(order.publicId) ? 1 : 0,
  );

  const { activeTab, subRoute } = resolveCustomerWorkspaceRoute(tab, search, currentHash);

  // B3 / G10: Move focus to `#order-wizard-anchor` when arriving at `/tasks` from the header action, Next-action banner, or stepper.
  useEffect(() => {
    if (activeTab !== "tasks" || subRoute) return;
    if (!tasksFocusToken && !hasPendingOrderWizardFocus(order.publicId)) return;
    consumeOrderWizardFocus(order.publicId);
    let attempts = 0;
    const tryFocus = () => {
      if (document.getElementById("order-wizard-anchor")) {
        focusOrderWizardAnchor();
        return;
      }
      attempts += 1;
      if (attempts < 20) timer = window.setTimeout(tryFocus, 25);
    };
    let timer = window.setTimeout(tryFocus, 0);
    return () => window.clearTimeout(timer);
  }, [tasksFocusToken, activeTab, subRoute, order.publicId]);

  // C1: Consume any pending stepper phase selection across `/orders/:id` -> `/orders/:id/tasks` remounts.
  useEffect(() => {
    if (activeTab === "tasks" && pendingStepperSelection?.orderId === order.publicId) {
      pendingStepperSelection = null;
    }
  }, [activeTab, order.publicId]);

  // D5: If the workspace unmounts without navigating to this order's `/tasks` route, clear any pending focus/stepper handoff.
  useEffect(() => {
    const tasksPath = `${base}/${order.publicId}/tasks`;
    return () => {
      if (typeof window !== "undefined" && window.location.pathname !== tasksPath) {
        clearPendingOrderWizardFocus(order.publicId);
        if (pendingStepperSelection?.orderId === order.publicId) {
          pendingStepperSelection = null;
        }
      }
    };
  }, [base, order.publicId]);

  // C3: Set a descriptive document title while viewing a preserved sub-route (/invoices, /sharing, /refund, /acceptances).
  useEffect(() => {
    if (!subRoute || typeof document === "undefined") return;
    const prev = document.title;
    const label = SUB_ROUTE_TITLES[subRoute] ?? subRoute;
    document.title = `${label} · ${order.projectName} · ReadyPackets`;
    return () => {
      document.title = prev;
    };
  }, [subRoute, order.projectName]);

  const requestTasksFocus = (event?: MouseEvent<HTMLAnchorElement>) => {
    // D5: Modified clicks (open in new tab/window) must not leave a stale focus flag for a later ordinary visit.
    if (
      event &&
      (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0 || event.defaultPrevented)
    ) {
      clearPendingOrderWizardFocus(order.publicId);
      return;
    }
    requestOrderWizardFocus(order.publicId);
    setTasksFocusToken((n) => n + 1);
  };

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

  // Query invoices only for non-viewers when the current phase is waiting on payment (G3 / LD-28-1; keeps E7 allowlist minimal).
  const waitsForPayment = !isViewer && current?.waitingOn === "payment";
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

  // B4: Orders with no current phase (or no stages) that still have a non-destructive customer transition.
  const hasFallbackCustomerTransition =
    !isViewer && order.transitions.some((transition) => !transition.destructive);

  // G2 / G3 / G8: Single shared decision for both the tab badge and the Overview banner.
  const actionState = resolveOrderCustomerActionState({
    accessRole: order.accessRole,
    statusKind: order.statusKind,
    canceled: workspace?.progress.canceled,
    workspace,
    workspaceError: workspaceQuery.isError,
    hasFallbackCustomerTransition,
  });
  const hasCustomerAction = actionState.hasCustomerAction;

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
      // Accessible name reads cleanly as "Your tasks, Action needed".
      labelContent: hasCustomerAction ? (
        <span className="inline-flex items-center gap-1.5">
          <span>
            Your tasks<span className="sr-only">,</span>
          </span>{" "}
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
      const subTitle = SUB_ROUTE_TITLES[subRoute] ?? subRoute;
      return (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-lg font-semibold text-ink">{subTitle}</h2>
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
            statusKind={order.statusKind}
            canceled={workspace?.progress.canceled}
            customerOrderAction={order.customerOrderAction}
            workspace={workspace}
            workspaceError={workspaceQuery.isError}
            onRetryWorkspace={() => {
              void workspaceQuery.refetch();
            }}
            hasFallbackCustomerTransition={hasFallbackCustomerTransition}
            onOpenTasks={requestTasksFocus}
            payableInvoice={
              payableInvoice
                ? { publicId: payableInvoice.invoicePublicId, invoiceNumber: payableInvoice.invoiceNumber }
                : null
            }
            invoicesLoaded={invoicesQuery.isSuccess}
          />
          {!workspace?.progress.canceled && order.statusKind !== "terminal" ? (
            <Card title="Order files" headingLevel={2}>
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <p className="text-sm text-body">View and download every file on this order.</p>
                <Button asChild variant="secondary" className="min-h-11 shrink-0">
                  <Link href={`${base}/${order.publicId}/files`}>View files</Link>
                </Button>
              </div>
            </Card>
          ) : null}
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
        <div id="order-wizard-anchor" tabIndex={-1} className="flex flex-col gap-4 outline-none">
          {actionState.kind === "contributor_readonly" ? (
            <Callout tone="info" title="Contributor access">
              Only the person who placed this order can submit phases. You can still add files, answer questions and send messages where the phase allows.
            </Callout>
          ) : null}
          <CustomerPhaseWizard
            orderId={order.publicId}
            requestedStageKey={requestedStageKey}
            requestedStageToken={requestedStageToken}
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
      return (
        <div id="order-files-panel-anchor" tabIndex={-1} className="outline-none">
          {filesTab ? (
            filesTab.content
          ) : (
            <Card title="Files">
              <p className="text-sm text-body">No files have been uploaded or shared on this order yet.</p>
            </Card>
          )}
        </div>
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
        onSelectPhase={(stageKey) => {
          stepperSelectionSeq += 1;
          pendingStepperSelection = { orderId: order.publicId, stageKey, token: stepperSelectionSeq };
          setRequestedStageKey(stageKey);
          setRequestedStageToken(stepperSelectionSeq);
          requestTasksFocus();
          setLocation(`${base}/${order.publicId}/tasks`);
        }}
      />

      <div>
        <RouteTabs
          idBase="order-tabs"
          label="Order sections"
          value={activeTab}
          items={tabItems}
          narrowMode="scroll"
        />

        {/* E4 & B1: Compact mobile/tablet shortcuts row directly beneath tabs (< lg) */}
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
          {refundTab ? (
            <Button asChild variant="secondary" size="sm" className="min-h-11">
              <Link href={`${base}/${order.publicId}/refund`}>
                <RotateCcw className="size-4 shrink-0" aria-hidden="true" />
                {refundTab.label}
              </Link>
            </Button>
          ) : null}
          {acceptancesTab ? (
            <Button asChild variant="secondary" size="sm" className="min-h-11">
              <Link href={`${base}/${order.publicId}/acceptances`}>
                <FileCheck2 className="size-4 shrink-0" aria-hidden="true" />
                {acceptancesTab.label}
              </Link>
            </Button>
          ) : null}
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
                {refundTab ? (
                  <Button asChild variant="secondary" className="min-h-11 w-full justify-start">
                    <Link href={`${base}/${order.publicId}/refund`}>
                      <RotateCcw className="size-4 shrink-0" aria-hidden="true" />
                      {refundTab.label}
                    </Link>
                  </Button>
                ) : null}
                {acceptancesTab ? (
                  <Button asChild variant="secondary" className="min-h-11 w-full justify-start">
                    <Link href={`${base}/${order.publicId}/acceptances`}>
                      <FileCheck2 className="size-4 shrink-0" aria-hidden="true" />
                      {acceptancesTab.label}
                    </Link>
                  </Button>
                ) : null}
              </div>
            </Card>
          </aside>
        </div>
      </div>
    </div>
  );
}
