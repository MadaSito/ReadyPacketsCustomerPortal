/**
 * Part B (B7) — storage folder routing for order files (consumer: portable_ops_engineer's copy worker).
 * Trusted read from the order's PINNED workflow version; the caller validates and resolves the template with
 * shared/orderFileFolder.ts at copy time and applies the precedence slot → workflow → assignment default.
 */
import { eq } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../core/types.js";
import { orders } from "./schema.js";
import type { WorkflowService } from "./workflows.js";
import { findState } from "./workflowTypes.js";
import { folderPlanSourceOf, phaseOf, phaseFolderTemplateOf, type OrderFolderKind, type OrderFolderPlanSource } from "../../../shared/orderFolderPlan.js";

export interface OrderFileFolderRouting {
  slotTemplate: string | null;
  workflowTemplate: string | null;
  phaseLabel: string | null;
  /**
   * Increment 11 (D2): the phase owning the file (its stageKey when set, else the phase of its statusKey) and that
   * phase's folder for the file kind, unresolved. Null phase ⇒ the copy worker keeps the literal "unphased".
   * Resolve with `phaseFolderFor(source, …)` from shared/orderFolderPlan.ts (`source` is returned too).
   */
  phaseKey: string | null;
  phaseFolder: string[] | null;
  source: OrderFolderPlanSource;
}

export function createFolderRouting(deps: { workflows: WorkflowService }) {
  return async function getOrderFileFolderRouting(
    input: { orderPublicId: string; statusKey: string; slotKey: string | null; stageKey?: string | null; kind?: OrderFolderKind },
    tx: Tx,
  ): Promise<OrderFileFolderRouting | null> {
    const [row] = await tx.select({ workflowVersionId: orders.workflowVersionId }).from(orders).where(eq(orders.publicId, input.orderPublicId)).limit(1);
    if (!row) return null;
    const { definition } = await deps.workflows.byVersionId(tx, row.workflowVersionId);
    const state = findState(definition, input.statusKey);
    const slot = input.slotKey ? state?.requirements?.uploads.find((candidate) => candidate.key === input.slotKey) : undefined;
    const phase = state?.phase ? definition.phases?.find((candidate) => candidate.key === state.phase) : undefined;
    const source = folderPlanSourceOf(definition);
    const owner = phaseOf(source, { stageKey: input.stageKey ?? null, statusKey: input.statusKey });
    return {
      phaseKey: owner?.key ?? null,
      phaseFolder: owner ? phaseFolderTemplateOf(source, owner.key, input.kind ?? "documents") : null,
      source,
      slotTemplate: slot?.storageFolder ?? null,
      workflowTemplate: definition.storageFolder ?? null,
      phaseLabel: phase?.label ?? owner?.label ?? null,
    };
  };
}

/** Increment 11 (D1): the unresolved folder plan source of an order's PINNED workflow version; null for an unknown order. */
export function createFolderPlanSource(deps: { workflows: WorkflowService }) {
  return async function getOrderFolderPlanSource(input: { orderPublicId: string }, tx: DbOrTx): Promise<OrderFolderPlanSource | null> {
    const [row] = await tx.select({ workflowVersionId: orders.workflowVersionId }).from(orders).where(eq(orders.publicId, input.orderPublicId)).limit(1);
    if (!row) return null;
    const { definition } = await deps.workflows.byVersionId(tx, row.workflowVersionId);
    return folderPlanSourceOf(definition);
  };
}
