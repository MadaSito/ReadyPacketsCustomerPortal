/**
 * Part B (B7) — storage folder routing for order files (consumer: portable_ops_engineer's copy worker).
 * Trusted read from the order's PINNED workflow version; the caller validates and resolves the template with
 * shared/orderFileFolder.ts at copy time and applies the precedence slot → workflow → assignment default.
 */
import { and, asc, eq, gt, inArray, isNotNull, lte, not, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "../../core/types.js";
import { orders, orderWorkflows } from "./schema.js";
import { liveOrderPredicate } from "./trashGate.js";
import type { WorkflowService } from "./workflows.js";
import { findState } from "./workflowTypes.js";
import {
  folderPlanSourceOf, phaseOf, phaseFolderTemplateOf, workflowFolderSummaryOf,
  type OrderFolderKind, type OrderFolderPlanSource, type WorkflowFolderSummary,
} from "../../../shared/orderFolderPlan.js";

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

export type OrderFolderScope = "open" | "all";
const LIST_MAX = 200;
const SUMMARY_MAX = 100;

/**
 * Increment 13 (D4/D6): read-only ports for the bulk folder run and the admin page. No PII: ids only, and
 * workflow names / folder templates (configuration, not customer data).
 */
export function createFolderBulkPorts(deps: { workflows: WorkflowService }) {
  /** "Open" = the status is not terminal in the order's PINNED version. One predicate per pinned version in use. */
  async function openPredicate(db: DbOrTx): Promise<SQL | undefined> {
    const versions = await db.selectDistinct({ id: orders.workflowVersionId }).from(orders).where(liveOrderPredicate());
    const closed: SQL[] = [];
    for (const { id } of versions) {
      const { definition } = await deps.workflows.byVersionId(db, id);
      const terminal = definition.states.filter((state) => state.kind === "terminal").map((state) => state.key);
      if (terminal.length) closed.push(and(eq(orders.workflowVersionId, id), inArray(orders.statusKey, terminal))!);
    }
    return closed.length ? not(or(...closed)!) : undefined;
  }

  /** Live orders with afterId < id ≤ throughId (inclusive, optional), ascending, at most `limit` (1–200). */
  async function listOrderIdsForFolders(
    input: { afterId: number; throughId?: number; limit: number; scope: OrderFolderScope },
    tx: DbOrTx,
  ): Promise<{ id: number; publicId: string }[]> {
    const limit = Math.min(LIST_MAX, Math.max(1, Math.trunc(input.limit) || 1));
    const afterId = Math.max(0, Math.trunc(input.afterId) || 0);
    const conditions: (SQL | undefined)[] = [liveOrderPredicate(), gt(orders.id, afterId)];
    if (input.throughId !== undefined) conditions.push(lte(orders.id, Math.trunc(input.throughId)));
    if (input.scope === "open") conditions.push(await openPredicate(tx));
    return tx.select({ id: orders.id, publicId: orders.publicId }).from(orders).where(and(...conditions)).orderBy(asc(orders.id)).limit(limit);
  }

  /** Eligible counts and the upper id watermark (0 when none), from one aggregate SELECT. */
  async function countOrderIdsForFolders(tx: DbOrTx): Promise<{ open: number; all: number; upperOrderId: number }> {
    const open = await openPredicate(tx);
    const [row] = await tx
      .select({
        all: sql<string | number>`count(*)`,
        open: open ? sql<string | number | null>`sum(case when ${open} then 1 else 0 end)` : sql<string | number>`count(*)`,
        upperOrderId: sql<string | number | null>`max(${orders.id})`,
      })
      .from(orders)
      .where(liveOrderPredicate());
    return { all: Number(row?.all ?? 0), open: Number(row?.open ?? 0), upperOrderId: Number(row?.upperOrderId ?? 0) };
  }

  /** D6: workflows with a current (published) version, by name, at most 100. */
  async function listWorkflowFolderSummaries(tx: DbOrTx): Promise<WorkflowFolderSummary[]> {
    const rows = await tx
      .select({ publicId: orderWorkflows.publicId, name: orderWorkflows.name, currentVersionId: orderWorkflows.currentVersionId })
      .from(orderWorkflows)
      .where(isNotNull(orderWorkflows.currentVersionId))
      .orderBy(asc(orderWorkflows.name), asc(orderWorkflows.id))
      .limit(SUMMARY_MAX);
    const out: WorkflowFolderSummary[] = [];
    for (const row of rows) {
      const { definition } = await deps.workflows.byVersionId(tx, row.currentVersionId!);
      out.push(workflowFolderSummaryOf(row, folderPlanSourceOf(definition)));
    }
    return out;
  }

  return { listOrderIdsForFolders, countOrderIdsForFolders, listWorkflowFolderSummaries };
}
