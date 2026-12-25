/**
 * Part B (B7) — storage folder routing for order files (consumer: portable ops maintainer's copy worker).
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
   * Increment 11 (D2) / Increment 15 (R1, R2): the phase owning the file (`stageKey` when set, else the phase containing
   * `statusKey` in the pinned workflow) and that phase's unresolved folder for `kind`. When `phaseKey` is null, Route A
   * resolves to the order folder root via `resolveRouteAFileCopyPath(source, …)` from shared/orderFolderPlan.ts.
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
  const terminalKeys = async (db: DbOrTx, versionId: number) =>
    (await deps.workflows.byVersionId(db, versionId)).definition.states.filter((state) => state.kind === "terminal").map((state) => state.key);

  /**
   * "Open" = the status is not terminal in the order's PINNED version. One predicate per pinned version in use,
   * looked up only inside `window` (definitions come from the workflow version cache).
   */
  async function openPredicate(db: DbOrTx, window?: SQL): Promise<SQL | undefined> {
    const versions = await db.selectDistinct({ id: orders.workflowVersionId }).from(orders).where(and(liveOrderPredicate(), window));
    const closed: SQL[] = [];
    for (const { id } of versions) {
      const terminal = await terminalKeys(db, id);
      if (terminal.length) closed.push(and(eq(orders.workflowVersionId, id), inArray(orders.statusKey, terminal))!);
    }
    return closed.length ? not(or(...closed)!) : undefined;
  }

  /**
   * Per-order re-check under the caller's lock of that order row: live and in scope, from that one row and its
   * pinned version only (no scan).
   */
  /** Same check for a row the caller already holds locked (live-ness is the caller's): its pinned version only. */
  async function orderMatchesFolderScope(order: { workflowVersionId: number; statusKey: string }, scope: OrderFolderScope, tx: DbOrTx): Promise<boolean> {
    return scope === "all" || !(await terminalKeys(tx, order.workflowVersionId)).includes(order.statusKey);
  }

  async function isOrderInFolderScope(input: { orderId: number; scope: OrderFolderScope }, tx: DbOrTx): Promise<boolean> {
    const [row] = await tx
      .select({ versionId: orders.workflowVersionId, statusKey: orders.statusKey })
      .from(orders)
      .where(and(eq(orders.id, input.orderId), liveOrderPredicate()))
      .limit(1);
    if (!row) return false;
    return orderMatchesFolderScope({ workflowVersionId: row.versionId, statusKey: row.statusKey }, input.scope, tx);
  }

  /** Live orders with afterId < id ≤ throughId (inclusive, optional), ascending, at most `limit` (1–200). */
  async function listOrderIdsForFolders(
    input: { afterId: number; throughId?: number; limit: number; scope: OrderFolderScope },
    tx: DbOrTx,
  ): Promise<{ id: number; publicId: string }[]> {
    const limit = Math.min(LIST_MAX, Math.max(1, Math.trunc(input.limit) || 1));
    const afterId = Math.max(0, Math.trunc(input.afterId) || 0);
    const window = and(gt(orders.id, afterId), input.throughId === undefined ? undefined : lte(orders.id, Math.trunc(input.throughId)))!;
    const conditions: (SQL | undefined)[] = [liveOrderPredicate(), window];
    if (input.scope === "open") conditions.push(await openPredicate(tx, window));
    return tx.select({ id: orders.id, publicId: orders.publicId }).from(orders).where(and(...conditions)).orderBy(asc(orders.id)).limit(limit);
  }

  /**
   * Eligible counts and the upper id watermark (0 when none) from ONE aggregate SELECT grouped by pinned version and
   * status (rows ≤ versions × statuses); terminal keys are read once per distinct version from the version cache.
   */
  async function countOrderIdsForFolders(tx: DbOrTx): Promise<{ open: number; all: number; upperOrderId: number }> {
    const groups = await tx
      .select({ versionId: orders.workflowVersionId, statusKey: orders.statusKey, count: sql<string | number>`count(*)`, maxId: sql<string | number>`max(${orders.id})` })
      .from(orders)
      .where(liveOrderPredicate())
      .groupBy(orders.workflowVersionId, orders.statusKey);
    const terminal = new Map<number, string[]>();
    let all = 0;
    let open = 0;
    let upperOrderId = 0;
    for (const group of groups) {
      const count = Number(group.count);
      all += count;
      upperOrderId = Math.max(upperOrderId, Number(group.maxId));
      if (!terminal.has(group.versionId)) terminal.set(group.versionId, await terminalKeys(tx, group.versionId));
      if (!terminal.get(group.versionId)!.includes(group.statusKey)) open += count;
    }
    return { open, all, upperOrderId };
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

  return { listOrderIdsForFolders, countOrderIdsForFolders, isOrderInFolderScope, orderMatchesFolderScope, listWorkflowFolderSummaries };
}
