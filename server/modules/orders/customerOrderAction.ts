/**
 * Increment 21 (R6/R7, R4a): pure helpers for the customer's order button and for "forward" transitions.
 *
 * - `customerOrderAction`: which single primary button the customer sees on the order list, the dashboard card and the
 *   order header. Staff always get "open" / "view" (the console has its own controls).
 * - `forwardOf`: whether a transition leads FORWARD out of the current phase (to a later phase or to a terminal,
 *   non-cancel state) and which system wording the phase submit step uses for it. Display only: the server never
 *   rewrites the stored action label and `orders.transition` is unchanged.
 */
import type { StageModel } from "./stageModel.js";
import { stageHasCustomerWork, stageIndexOfStatus } from "./stageModel.js";

export const CUSTOMER_ORDER_ACTIONS = ["start", "continue", "open", "view"] as const;
export type CustomerOrderAction = (typeof CUSTOMER_ORDER_ACTIONS)[number];

export function customerOrderAction(input: {
  /** True only for the order's owner (the account that may submit phases). */
  owner: boolean;
  terminal: boolean;
  attention: "none" | "staff_review" | "customer_response";
  started: boolean;
  /**
   * QA click-through 3d314197: on a format-3 phase, whether the owner has a Submit, a Next or a status choice
   * (`customerPhaseStep`); null when the status is outside every format-3 phase (formats 1/2), where `attention` decides.
   */
  ownerCanAct?: boolean | null;
}): CustomerOrderAction {
  if (input.terminal) return "view";
  const canAct = input.ownerCanAct ?? input.attention === "customer_response";
  if (!input.owner || !canAct) return "open";
  return input.started ? "continue" : "start";
}

export type ForwardWording = "complete" | "submit" | "continue";

/**
 * R4a: `null` = not forward (same phase, earlier phase, a status in no phase, or a cancel target).
 * "complete" = terminal non-cancel target; "submit" = a later phase without customer work; "continue" otherwise.
 */
export function forwardOf(
  model: StageModel,
  fromStatus: string,
  target: { key: string; kind: string } | undefined,
  isCancel: boolean,
): ForwardWording | null {
  if (!target || isCancel) return null;
  if (target.kind === "terminal") return "complete";
  const from = stageIndexOfStatus(model, fromStatus);
  const to = stageIndexOfStatus(model, target.key);
  if (from < 0 || to <= from) return null;
  return stageHasCustomerWork(model.stages[to]!) ? "continue" : "submit";
}
