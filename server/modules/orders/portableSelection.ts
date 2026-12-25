/**
 * Increment 24 (portable selection, review L5/L6). Owner: orders maintainer.
 *
 * ONE order matcher shared by the portable picker, the selection preview and the export snapshot: live orders only,
 * the same filters as the admin order list, every read in the caller's `db` (the snapshot transaction when given).
 * Plus the selection closure: the orders a records selection brings (selected customers' orders UNION whole groups
 * of the selected orders), read as ids only so the pre-flight can count before any ciphertext is written.
 */
import { and, asc, desc, eq, gte, inArray, isNotNull, like, lt, lte, or, type SQL } from "drizzle-orm";
import { validation } from "../../core/errors.js";
import type { DbOrTx } from "../../core/types.js";
import type { Services } from "../../container.js";
import { identityPort } from "./ports.js";
import { orders } from "./schema.js";
import { liveOrderPredicate } from "./trashGate.js";
import { likeLiteral } from "./orderService.js";
import type { WorkflowService } from "./workflows.js";
import { findState } from "./workflowTypes.js";

export interface PortableOrderFilter {
  /** Owner's public id. */
  customerId?: string;
  status?: string;
  from?: Date;
  to?: Date;
  referencePrefix?: string;
}

const CURSOR = /^o1:(\d{1,15})$/;
const encode = (id: number) => Buffer.from(`o1:${id}`, "utf8").toString("base64url");
function decode(cursor: string | undefined): number | null {
  if (!cursor) return null;
  const match = /^[A-Za-z0-9_-]{1,40}$/.test(cursor) ? CURSOR.exec(Buffer.from(cursor, "base64url").toString("utf8")) : null;
  if (!match) throw validation("INVALID_CURSOR", "The list position is not valid. Reload the list.");
  return Number(match[1]);
}

export function createPortableSelection(deps: { services: Services; workflows: WorkflowService }) {
  /** null = the filter can match nothing (unknown or non-customer owner). */
  async function whereOf(db: DbOrTx, filter: PortableOrderFilter): Promise<SQL | null> {
    let ownerId: number | undefined;
    if (filter.customerId) {
      const owner = await identityPort(deps.services).getUserByPublicId(filter.customerId, { tx: db });
      if (!owner || owner.role !== "customer") return null;
      ownerId = owner.id;
    }
    return and(
      liveOrderPredicate(),
      filter.status ? eq(orders.statusKey, filter.status) : undefined,
      ownerId !== undefined ? eq(orders.ownerUserId, ownerId) : undefined,
      filter.from ? gte(orders.createdAt, filter.from) : undefined,
      filter.to ? lte(orders.createdAt, filter.to) : undefined,
      filter.referencePrefix ? like(orders.reference, `${likeLiteral(filter.referencePrefix.toUpperCase())}%`) : undefined,
    ) as SQL;
  }

  return {
    /** Picker page: only the fields the table shows. The caller authorises and audits. */
    async page(db: DbOrTx, filter: PortableOrderFilter, input: { cursor?: string; limit: number }) {
      const limit = Math.min(Math.max(input.limit, 1), 50);
      const where = await whereOf(db, filter);
      if (!where) return { items: [], nextCursor: null };
      const before = decode(input.cursor);
      const rows = await db
        .select()
        .from(orders)
        .where(and(where, before !== null ? lt(orders.id, before) : undefined))
        .orderBy(desc(orders.id))
        .limit(limit + 1);
      const page = rows.slice(0, limit);
      const ids = page.map((row) => row.id);
      const roots = new Set(
        ids.length
          ? (await db.select({ root: orders.groupRootOrderId }).from(orders)
              .where(and(inArray(orders.groupRootOrderId, ids), liveOrderPredicate()))).map((row) => row.root)
          : [],
      );
      const identity = identityPort(deps.services);
      const owners = new Map<number, { publicId: string; name: string } | null>();
      const labels = new Map<number, (key: string) => string>();
      const items = [];
      for (const row of page) {
        if (!owners.has(row.ownerUserId)) {
          const owner = await identity.getUser(row.ownerUserId, { tx: db });
          owners.set(row.ownerUserId, owner ? { publicId: owner.publicId, name: owner.name } : null);
        }
        let label = labels.get(row.workflowVersionId);
        if (!label) {
          const { definition } = await deps.workflows.byVersionId(db, row.workflowVersionId);
          label = (key: string) => findState(definition, key)?.label ?? key;
          labels.set(row.workflowVersionId, label);
        }
        const owner = owners.get(row.ownerUserId) ?? null;
        items.push({
          orderId: row.publicId,
          reference: row.reference,
          projectName: row.projectName,
          customerId: owner?.publicId ?? null,
          customerName: owner?.name ?? null,
          statusKey: row.statusKey,
          statusLabel: label(row.statusKey),
          createdAt: row.createdAt,
          inGroup: row.groupRootOrderId !== null || roots.has(row.id),
        });
      }
      return { items, nextCursor: rows.length > limit ? encode(page[page.length - 1]!.id) : null };
    },

    /** The live orders a filter matches in the caller's snapshot, newest first, at most `stopAt`. */
    async matchInTx(db: DbOrTx, filter: PortableOrderFilter, stopAt: number) {
      const where = await whereOf(db, filter);
      if (!where) return [];
      return db.select({ id: orders.id, publicId: orders.publicId }).from(orders).where(where).orderBy(desc(orders.id)).limit(stopAt);
    },

    /** Live orders by public id (selection by ids). Unknown, trashed or purged ids are simply absent. */
    async byPublicIdsInTx(db: DbOrTx, publicIds: readonly string[]) {
      if (publicIds.length === 0) return [];
      return db.select({ id: orders.id, publicId: orders.publicId }).from(orders)
        .where(and(inArray(orders.publicId, [...publicIds].slice(0, 500)), liveOrderPredicate()));
    },

    /**
     * L6: the orders a records selection brings, as a UNION: every live order of the selected customers, plus the
     * whole group (root and additions) of every selected order. Reads at most `stopAt` rows.
     */
    async closureInTx(db: DbOrTx, input: { customerIds: readonly number[]; orderIds: readonly number[]; stopAt: number }) {
      let groupRoots: number[] = [];
      if (input.orderIds.length) {
        const selected = await db.select({ id: orders.id, root: orders.groupRootOrderId }).from(orders)
          .where(and(inArray(orders.id, [...input.orderIds]), liveOrderPredicate()));
        groupRoots = [...new Set(selected.map((row) => row.root ?? row.id))];
      }
      const branches: SQL[] = [];
      if (input.customerIds.length) branches.push(inArray(orders.ownerUserId, [...input.customerIds]));
      if (groupRoots.length) branches.push(inArray(orders.id, groupRoots), and(isNotNull(orders.groupRootOrderId), inArray(orders.groupRootOrderId, groupRoots)) as SQL);
      if (!branches.length) return { groupRoots, items: [] };
      const items = await db
        .select({ id: orders.id, publicId: orders.publicId, ownerUserId: orders.ownerUserId, groupRootOrderId: orders.groupRootOrderId })
        .from(orders)
        .where(and(liveOrderPredicate(), or(...branches)))
        .orderBy(asc(orders.id))
        .limit(input.stopAt);
      return { groupRoots, items };
    },
  };
}
export type PortableSelectionPorts = ReturnType<typeof createPortableSelection>;
