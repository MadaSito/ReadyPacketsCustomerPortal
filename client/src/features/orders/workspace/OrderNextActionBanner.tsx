/**
 * Increment 28 (§3.1 item 8, N-28e, N-28s, N-28w, E2): Prominent Next-action banner on `/orders/:orderId` Overview.
 * Zero new server fields: uses `orders.stages.workspace` (`stage.customerLabel`, `stage.decisionMessage`, `stage.waitingOn`),
 * `order.accessRole`, `order.statusKind`, and optional open invoice info from `compliance.invoices.listForOrder`.
 */
import { ArrowRight, CheckCircle2, Clock, CreditCard, Info } from "lucide-react";
import type { MouseEvent } from "react";
import { Link } from "wouter";
import { Button, Callout } from "@/ui";
import {
  INVOICE_PREPARING_MESSAGE,
  WAITING_MESSAGE,
  currentStage,
  type WizardStage,
  type WizardWorkspace,
} from "../stages/wizardModel";

export interface BannerInvoiceInfo {
  publicId: string;
  invoiceNumber: string | null;
}

export type OrderCustomerActionState =
  | { kind: "canceled"; hasCustomerAction: false }
  | { kind: "error"; hasCustomerAction: false }
  | { kind: "completed"; hasCustomerAction: false }
  | { kind: "payment"; stage: WizardStage; hasCustomerAction: boolean }
  | { kind: "team"; stage: WizardStage; hasCustomerAction: false }
  | { kind: "viewer_readonly"; stage: WizardStage; hasCustomerAction: false }
  | { kind: "status_action"; stage: WizardStage; hasCustomerAction: true }
  | { kind: "phase_action"; stage: WizardStage; hasCustomerAction: true }
  | { kind: "contributor_readonly"; stage: WizardStage; hasCustomerAction: false }
  | { kind: "fallback_action"; hasCustomerAction: true }
  | { kind: "none"; hasCustomerAction: false };

/**
 * Increment 28 (G2, G3 / LD-28-1, G8): Single decision helper shared by the `Your tasks` tab badge
 * and `OrderNextActionBanner` so they can never contradict each other.
 * - Never treats `isWritable` alone as an action signal for non-owners; relies strictly on server per-caller fields.
 * - Shows "Order complete" only when the server reports terminal `statusKind === "terminal"` (not canceled).
 */
export function resolveOrderCustomerActionState({
  accessRole,
  statusKind,
  canceled,
  workspace,
  workspaceError,
  hasFallbackCustomerTransition,
}: {
  accessRole: string;
  statusKind?: string;
  canceled?: boolean;
  workspace: WizardWorkspace | undefined;
  workspaceError?: boolean;
  hasFallbackCustomerTransition?: boolean;
}): OrderCustomerActionState {
  const isViewer = accessRole === "viewer";

  if (canceled || workspace?.progress.canceled) {
    return { kind: "canceled", hasCustomerAction: false };
  }
  if (workspaceError) {
    return { kind: "error", hasCustomerAction: false };
  }
  if (!workspace) {
    return !isViewer && hasFallbackCustomerTransition
      ? { kind: "fallback_action", hasCustomerAction: true }
      : { kind: "none", hasCustomerAction: false };
  }
  if (statusKind === "terminal") {
    return { kind: "completed", hasCustomerAction: false };
  }

  const current = currentStage(workspace);
  if (!current) {
    return !isViewer && hasFallbackCustomerTransition
      ? { kind: "fallback_action", hasCustomerAction: true }
      : { kind: "none", hasCustomerAction: false };
  }

  if (current.waitingOn === "payment") {
    return { kind: "payment", stage: current, hasCustomerAction: !isViewer };
  }
  if (current.waitingOn === "team") {
    return { kind: "team", stage: current, hasCustomerAction: false };
  }
  if (isViewer) {
    return { kind: "viewer_readonly", stage: current, hasCustomerAction: false };
  }
  if (current.waitingOn === "status_action") {
    return { kind: "status_action", stage: current, hasCustomerAction: true };
  }

  const callerHasServerAction =
    current.canSubmit ||
    current.canNext ||
    (workspace.customerAcknowledgementsPending ?? 0) > 0;

  if (callerHasServerAction) {
    return { kind: "phase_action", stage: current, hasCustomerAction: true };
  }
  if (hasFallbackCustomerTransition) {
    return { kind: "fallback_action", hasCustomerAction: true };
  }
  if (accessRole === "contributor") {
    return { kind: "contributor_readonly", stage: current, hasCustomerAction: false };
  }
  return { kind: "none", hasCustomerAction: false };
}

export function OrderNextActionBanner({
  orderPublicId,
  accessRole,
  statusKind,
  canceled,
  customerOrderAction,
  workspace,
  workspaceError,
  onRetryWorkspace,
  hasFallbackCustomerTransition,
  onOpenTasks,
  payableInvoice,
  invoicesLoaded,
}: {
  orderPublicId: string;
  accessRole: string;
  /** Server-reported workflow state kind (`"initial" | "active" | "terminal"`). */
  statusKind?: string;
  canceled?: boolean;
  customerOrderAction?: "start" | "continue" | "open" | "view" | null;
  workspace: WizardWorkspace | undefined;
  /** B4: true when `orders.stages.workspace` failed so Overview never looks as if nothing is needed. */
  workspaceError?: boolean;
  onRetryWorkspace?: () => void;
  /** B4: true when `order.transitions` has a non-destructive customer step even with no stages / no current stage. */
  hasFallbackCustomerTransition?: boolean;
  /** B3 & D5: called when a `/tasks` CTA is activated so focus moves to `#order-wizard-anchor` on unmodified clicks. */
  onOpenTasks?: (event: MouseEvent<HTMLAnchorElement>) => void;
  payableInvoice?: BannerInvoiceInfo | null;
  invoicesLoaded?: boolean;
}) {
  const isViewer = accessRole === "viewer";
  const state = resolveOrderCustomerActionState({
    accessRole,
    statusKind,
    canceled,
    workspace,
    workspaceError,
    hasFallbackCustomerTransition,
  });

  if (state.kind === "canceled") {
    return (
      <Callout tone="info" title="Order canceled">
        This order was canceled. You can still review past files, messages, and activity below.
      </Callout>
    );
  }

  // B4: When the workspace query fails, never show an empty slot that looks like nothing is needed.
  if (state.kind === "error") {
    return (
      <Callout tone="warning" title="We couldn't load your current phase steps">
        <p className="text-sm text-body">
          Try again, or open Your tasks to check whether this order needs action from you.
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          {onRetryWorkspace ? (
            <Button type="button" variant="secondary" size="sm" className="min-h-11" onClick={onRetryWorkspace}>
              Try again
            </Button>
          ) : null}
          <Button asChild size="sm" className="min-h-11">
            <Link href={`/orders/${orderPublicId}/tasks`} onClick={onOpenTasks}>
              Open your tasks
              <ArrowRight className="size-4 shrink-0" aria-hidden="true" />
            </Link>
          </Button>
        </div>
      </Callout>
    );
  }

  if (state.kind === "completed") {
    return (
      <div className="rounded-[var(--radius-card)] border border-line bg-surface p-5 shadow-xs">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-start gap-3">
            <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-action" aria-hidden="true" />
            <div className="min-w-0">
              <h2 className="text-base font-semibold text-ink">Order complete</h2>
              <p className="mt-1 text-sm text-body">
                This order is complete. You can still view your files, messages, and activity below.
              </p>
            </div>
          </div>
          <Button asChild className="min-h-11 shrink-0">
            <Link href={`/orders/${orderPublicId}/files`}>
              Download your deliverables
              <ArrowRight className="size-4 shrink-0" aria-hidden="true" />
            </Link>
          </Button>
        </div>
      </div>
    );
  }

  if (state.kind === "fallback_action") {
    return (
      <div className="rounded-[var(--radius-card)] border border-action/40 bg-action-soft/30 p-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <p className="text-xs font-medium uppercase tracking-wide text-body">Your next step</p>
            <h2 className="mt-0.5 text-base font-semibold text-ink">Action needed on this order</h2>
            <p className="mt-1 text-sm text-body">
              Open Your tasks to review and complete the next step for this order.
            </p>
          </div>
          <Button asChild className="min-h-11 shrink-0">
            <Link href={`/orders/${orderPublicId}/tasks`} onClick={onOpenTasks}>
              Open your tasks
              <ArrowRight className="size-4 shrink-0" aria-hidden="true" />
            </Link>
          </Button>
        </div>
      </div>
    );
  }

  if (state.kind === "none") {
    return null;
  }

  const current = state.stage;

  // Payment waiting state (defensive Viewer branch retained per LD-28-1: View invoice, never Pay now)
  if (state.kind === "payment") {
    return (
      <div className="rounded-[var(--radius-card)] border border-action/40 bg-action-soft/30 p-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-start gap-3">
            <CreditCard className="mt-0.5 size-5 shrink-0 text-action" aria-hidden="true" />
            <div className="min-w-0">
              <p className="text-xs font-medium uppercase tracking-wide text-body">Next step</p>
              <h2 className="mt-0.5 break-words text-base font-semibold text-ink">{current.customerLabel}</h2>
              {isViewer ? (
                <p className="mt-1 text-sm text-body">
                  Waiting for payment. Your access to this order is view-only.
                </p>
              ) : (
                <p className="mt-1 text-sm text-body">
                  {payableInvoice
                    ? payableInvoice.invoiceNumber
                      ? `Invoice ${payableInvoice.invoiceNumber}: ${WAITING_MESSAGE.payment}`
                      : WAITING_MESSAGE.payment
                    : invoicesLoaded
                      ? INVOICE_PREPARING_MESSAGE
                      : WAITING_MESSAGE.payment}
                </p>
              )}
            </div>
          </div>
          {isViewer ? (
            <Button asChild variant="secondary" className="min-h-11 shrink-0">
              <Link href={payableInvoice ? `/invoices/${payableInvoice.publicId}` : `/orders/${orderPublicId}/invoices`}>
                View invoice
              </Link>
            </Button>
          ) : payableInvoice ? (
            <Button asChild className="min-h-11 shrink-0">
              <Link href={`/invoices/${payableInvoice.publicId}`}>
                Pay now
                <ArrowRight className="size-4 shrink-0" aria-hidden="true" />
              </Link>
            </Button>
          ) : (
            <Button asChild variant="secondary" className="min-h-11 shrink-0">
              <Link href={`/orders/${orderPublicId}/invoices`}>View invoices</Link>
            </Button>
          )}
        </div>
      </div>
    );
  }

  // Waiting on ReadyPackets team
  if (state.kind === "team") {
    return (
      <div className="rounded-[var(--radius-card)] border border-line bg-surface-soft p-5">
        <div className="flex min-w-0 items-start gap-3">
          <Clock className="mt-0.5 size-5 shrink-0 text-action" aria-hidden="true" />
          <div className="min-w-0">
            <p className="text-xs font-medium uppercase tracking-wide text-muted">Current phase</p>
            <h2 className="mt-0.5 break-words text-base font-semibold text-ink">{current.customerLabel}</h2>
            <p className="mt-1 text-sm text-body">{WAITING_MESSAGE.team}</p>
          </div>
        </div>
      </div>
    );
  }

  // Viewer read-only state (N-28w, LD-28-1)
  if (state.kind === "viewer_readonly") {
    return (
      <div className="rounded-[var(--radius-card)] border border-line bg-surface-soft p-5">
        <div className="flex min-w-0 items-start gap-3">
          <Info className="mt-0.5 size-5 shrink-0 text-action" aria-hidden="true" />
          <div className="min-w-0">
            <p className="text-xs font-medium uppercase tracking-wide text-muted">Current phase</p>
            <h2 className="mt-0.5 break-words text-base font-semibold text-ink">{current.customerLabel}</h2>
            <p className="mt-1 text-sm text-body">
              You have view-only access to this order. The person who placed this order completes and submits phases.
            </p>
          </div>
        </div>
      </div>
    );
  }

  // Non-owner Contributor with no server-reported phase submission or acknowledgement pending (G2 / S28-11 / G11 / S28-15)
  if (state.kind === "contributor_readonly") {
    return (
      <div className="rounded-[var(--radius-card)] border border-line bg-surface-soft p-5">
        <div className="flex min-w-0 items-start gap-3">
          <Info className="mt-0.5 size-5 shrink-0 text-action" aria-hidden="true" />
          <div className="min-w-0">
            <p className="text-xs font-medium uppercase tracking-wide text-muted">Contributor access</p>
            <h2 className="mt-0.5 break-words text-base font-semibold text-ink">{current.customerLabel}</h2>
            <p className="mt-1 text-sm text-body">
              Only the person who placed this order can submit phases. You can still add files, answer questions and send messages where the phase allows.
            </p>
          </div>
        </div>
      </div>
    );
  }

  // Status decision needed
  if (state.kind === "status_action") {
    const prompt = current.decisionMessage?.trim() || WAITING_MESSAGE.status_action;
    return (
      <div className="rounded-[var(--radius-card)] border border-action/40 bg-action-soft/30 p-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <p className="text-xs font-medium uppercase tracking-wide text-body">Action needed</p>
            <h2 className="mt-0.5 break-words text-base font-semibold text-ink">{current.customerLabel}</h2>
            <p className="mt-1 whitespace-pre-wrap break-words text-sm text-body">{prompt}</p>
          </div>
          <Button asChild className="min-h-11 shrink-0">
            <Link href={`/orders/${orderPublicId}/tasks`} onClick={onOpenTasks}>
              Open your tasks
              <ArrowRight className="size-4 shrink-0" aria-hidden="true" />
            </Link>
          </Button>
        </div>
      </div>
    );
  }

  // Server-reported phase action (owner canSubmit/canNext or caller has pending customer acknowledgements)
  const ctaLabel =
    customerOrderAction === "start"
      ? "Start order"
      : customerOrderAction === "continue"
        ? "Continue order"
        : "Open your tasks";

  return (
    <div className="rounded-[var(--radius-card)] border border-action/40 bg-action-soft/30 p-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <p className="text-xs font-medium uppercase tracking-wide text-body">Your next step</p>
          <h2 className="mt-0.5 break-words text-base font-semibold text-ink">{current.customerLabel}</h2>
          <p className="mt-1 text-sm text-body">
            Complete the items in your tasks for this phase to move your order forward.
          </p>
        </div>
        <Button asChild className="min-h-11 shrink-0">
          <Link href={`/orders/${orderPublicId}/tasks`} onClick={onOpenTasks}>
            {ctaLabel}
            <ArrowRight className="size-4 shrink-0" aria-hidden="true" />
          </Link>
        </Button>
      </div>
    </div>
  );
}
