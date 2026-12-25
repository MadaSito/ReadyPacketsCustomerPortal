/**
 * Increment 28 (§3.1 item 8, N-28e, N-28s, N-28w, E2): Prominent Next-action banner on `/orders/:orderId` Overview.
 * Zero new server fields: uses `orders.stages.workspace` (`stage.customerLabel`, `stage.decisionMessage`, `stage.waitingOn`),
 * `order.accessRole`, `order.statusCategory`, and optional open invoice info from `billing.invoices.forOrder`.
 */
import { ArrowRight, CheckCircle2, Clock, CreditCard, Info } from "lucide-react";
import { Link } from "wouter";
import { Button, Callout } from "@/ui";
import {
  INVOICE_PREPARING_MESSAGE,
  WAITING_MESSAGE,
  currentStage,
  isWritable,
  type WizardWorkspace,
} from "../stages/wizardModel";

export interface BannerInvoiceInfo {
  publicId: string;
  invoiceNumber: string | null;
}

export function OrderNextActionBanner({
  orderPublicId,
  accessRole,
  canceled,
  customerOrderAction,
  workspace,
  payableInvoice,
  invoicesLoaded,
}: {
  orderPublicId: string;
  accessRole: string;
  canceled?: boolean;
  customerOrderAction?: "start" | "continue" | "open" | "view" | null;
  workspace: WizardWorkspace | undefined;
  payableInvoice?: BannerInvoiceInfo | null;
  invoicesLoaded?: boolean;
}) {
  const isViewer = accessRole === "viewer";

  if (canceled) {
    return (
      <Callout tone="info" title="Order canceled">
        This order was canceled. You can still review past files, messages, and activity below.
      </Callout>
    );
  }

  if (!workspace) return null;

  if (workspace.progress.percent === 100 && workspace.stages.length > 0) {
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

  const current = currentStage(workspace);
  if (!current) return null;

  // Payment waiting state (N-28e: Viewer never sees primary "Pay now")
  if (current.waitingOn === "payment") {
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
                  Waiting for payment. Only the order owner or a contributor can pay this invoice.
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
  if (current.waitingOn === "team") {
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

  // Viewer on an otherwise actionable phase (N-28w): calm read-only state, never an action CTA they cannot take.
  if (isViewer) {
    return (
      <div className="rounded-[var(--radius-card)] border border-line bg-surface-soft p-5">
        <div className="flex min-w-0 items-start gap-3">
          <Info className="mt-0.5 size-5 shrink-0 text-action" aria-hidden="true" />
          <div className="min-w-0">
            <p className="text-xs font-medium uppercase tracking-wide text-muted">Current phase</p>
            <h2 className="mt-0.5 break-words text-base font-semibold text-ink">{current.customerLabel}</h2>
            <p className="mt-1 text-sm text-body">
              You have view-only access to this order. Only the order owner or a contributor can complete tasks.
            </p>
          </div>
        </div>
      </div>
    );
  }

  // Status decision needed
  if (current.waitingOn === "status_action") {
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
            <Link href={`/orders/${orderPublicId}/tasks`}>
              Open your tasks
              <ArrowRight className="size-4 shrink-0" aria-hidden="true" />
            </Link>
          </Button>
        </div>
      </div>
    );
  }

  // Customer-actionable phase (writable or pending acknowledgements)
  const hasAction =
    isWritable(workspace, current) ||
    current.canSubmit ||
    current.canNext ||
    (workspace.customerAcknowledgementsPending ?? 0) > 0;

  if (!hasAction) return null;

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
          <Link href={`/orders/${orderPublicId}/tasks`}>
            {ctaLabel}
            <ArrowRight className="size-4 shrink-0" aria-hidden="true" />
          </Link>
        </Button>
      </div>
    </div>
  );
}
