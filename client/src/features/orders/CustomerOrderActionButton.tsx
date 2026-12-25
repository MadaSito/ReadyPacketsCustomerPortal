/**
 * Increment 21 (R6, R8): customer primary order action button ("Start order" / "Continue order" / "Open order" / "View order").
 * Uses `customerOrderAction` computed by the server and calls `orders.start` when the action is "start".
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation } from "wouter";
import { errorMessage, useTRPC } from "@/lib/trpc";
import { Button, useToast } from "@/ui";

export type CustomerOrderAction = "start" | "continue" | "open" | "view";

export const CUSTOMER_ORDER_ACTION_LABELS: Readonly<Record<CustomerOrderAction, string>> = {
  start: "Start order",
  continue: "Continue order",
  open: "Open order",
  view: "View order",
};

export const ORDER_WIZARD_ANCHOR_ID = "order-wizard-anchor";

let pendingWizardFocusOrderId: string | null = null;

export function requestOrderWizardFocus(orderId: string): void {
  pendingWizardFocusOrderId = orderId;
}

export function hasPendingOrderWizardFocus(orderId: string): boolean {
  return pendingWizardFocusOrderId === orderId;
}

export function consumeOrderWizardFocus(orderId: string): boolean {
  if (pendingWizardFocusOrderId !== orderId) return false;
  pendingWizardFocusOrderId = null;
  return true;
}

export function clearPendingOrderWizardFocus(orderId: string): void {
  if (pendingWizardFocusOrderId === orderId) {
    pendingWizardFocusOrderId = null;
  }
}

export function resetPendingOrderWizardFocus(): void {
  pendingWizardFocusOrderId = null;
}

export function focusOrderWizardAnchor(): void {
  if (typeof document === "undefined") return;
  const el = document.getElementById(ORDER_WIZARD_ANCHOR_ID);
  if (!el) return;
  if (typeof el.scrollIntoView === "function") {
    el.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  el.focus({ preventScroll: true });
}

export function CustomerOrderActionButton({
  orderId,
  projectName,
  action,
  size = "sm",
  mode,
  onStarted,
}: {
  orderId: string;
  projectName: string;
  action: CustomerOrderAction;
  size?: "sm" | "md";
  mode: "navigate" | "focus";
  onStarted?: () => Promise<void> | void;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [, setLocation] = useLocation();
  const start = useMutation(trpc.orders.start.mutationOptions());

  const label = CUSTOMER_ORDER_ACTION_LABELS[action];
  const variant = action === "view" ? "secondary" : "primary";

  const focusOrNavigateToTasks = () => {
    if (typeof document !== "undefined" && document.getElementById(ORDER_WIZARD_ANCHOR_ID)) {
      focusOrderWizardAnchor();
      return;
    }
    requestOrderWizardFocus(orderId);
    setLocation(`/orders/${orderId}/tasks`);
  };

  if (action === "start") {
    return (
      <Button
        size={size}
        variant={variant}
        className="min-h-11"
        loading={start.isPending}
        onClick={async () => {
          try {
            await start.mutateAsync({ orderId });
            await Promise.all([
              queryClient.invalidateQueries({ queryKey: trpc.orders.list.pathKey() }),
              queryClient.invalidateQueries({ queryKey: trpc.orders.dashboardSummary.pathKey() }),
              queryClient.invalidateQueries({ queryKey: trpc.orders.get.queryKey({ orderId }) }),
            ]);
            if (onStarted) await onStarted();
            if (mode === "navigate") {
              setLocation(`/orders/${orderId}/tasks`);
            } else {
              focusOrNavigateToTasks();
            }
          } catch (error) {
            toast.show({
              tone: "danger",
              title: "Could not start this order",
              description: errorMessage(error),
            });
          }
        }}
      >
        {label}
        {" "}
        <span className="sr-only">{`– ${projectName}`}</span>
      </Button>
    );
  }

  if (mode === "focus") {
    return (
      <Button size={size} variant={variant} className="min-h-11" onClick={focusOrNavigateToTasks}>
        {label}
        {" "}
        <span className="sr-only">{`– ${projectName}`}</span>
      </Button>
    );
  }

  const href = action === "view" ? `/orders/${orderId}` : `/orders/${orderId}/tasks`;
  return (
    <Button asChild size={size} variant={variant} className="min-h-11">
      <Link href={href}>
        {label}
        {" "}
        <span className="sr-only">{`– ${projectName}`}</span>
      </Link>
    </Button>
  );
}
