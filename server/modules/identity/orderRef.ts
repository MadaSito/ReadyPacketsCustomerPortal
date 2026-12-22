/**
 * Increment 16: the customer ID an order belongs to, anchored to a customer_ref_history row (orders.owner_ref_history_id).
 * Internal to the server (orders and storage); never on tRPC. Never logs or audits ID values.
 *
 * Anchor values: NULL = order from before the anchor existed (timestamp rule, customerRefAt); 0 = the owner had no
 * history row when the order was created or reassigned; N > 0 = id of the owner's latest history row at that moment.
 * Every history writer holds the owner's users row FOR UPDATE, so under that lock a larger history id always means a
 * later change; no timestamps are compared for anchored orders.
 */
import { and, asc, desc, eq, like, lte } from "drizzle-orm";
import type { ModuleDeps } from "../../container.js";
import type { DbOrTx, Tx } from "../../core/types.js";
import { conflict, DomainError, notFound } from "../../core/errors.js";
import { customerRefHistory, customerRefReservations, users, type UserRow } from "./schema.js";
import { CUSTOMER_REF_ERASED_PREFIX, customerRefErasureToken, isCustomerRefErasureToken, namePartsOf, type UserRepo } from "./users.js";

export interface OrderOwnerRef {
  /** From the same locked row, so callers re-validate eligibility (customer, active) from a current read. */
  role: UserRow["role"];
  status: UserRow["status"];
  firstName: string;
  lastName: string;
  preferredName: string | null;
  customerRef: string | null;
  /** Id of the owner's latest customer_ref_history row, 0 when there is none. */
  refHistoryId: number;
}

export function createOrderRefService(deps: ModuleDeps, repo: UserRepo, customerRefAt: (userId: number, at: Date, opts?: { tx?: DbOrTx }) => Promise<string | null>) {
  // L-25i: structural only (timestamps); a PURGED reason code alone never shows a live customer's orders as erased.
  const isErased = (row: { purgedAt: Date | null; purgeStartedAt: Date | null }) => row.purgedAt !== null || row.purgeStartedAt !== null;

  return {
    /**
     * Order creation and reassignment. Locks the owner's users row FOR UPDATE (the owner mutex every history writer
     * holds), then reads the latest history id FOR SHARE: both current reads, so name parts, customer ID and anchor
     * describe one committed state. Callers that already hold the row FOR UPDATE take no new lock. Live users only:
     * a trashed, purging or purged account answers NOT_FOUND USER_NOT_FOUND (the caller re-checks role and status).
     */
    async orderOwnerRefInTx(tx: Tx, userId: number): Promise<OrderOwnerRef> {
      const row = await repo.byId(userId, { tx, forUpdate: true });
      if (!row) throw notFound("USER_NOT_FOUND");
      const [latest] = await tx
        .select({ id: customerRefHistory.id })
        .from(customerRefHistory)
        .where(eq(customerRefHistory.userId, userId))
        .orderBy(desc(customerRefHistory.id))
        .limit(1)
        .for("share");
      const parts = namePartsOf(deps.crypto, row);
      return { role: row.role, status: row.status, firstName: parts.firstName, lastName: parts.lastName, preferredName: parts.preferredName, customerRef: row.customerRef ?? null, refHistoryId: latest?.id ?? 0 };
    },

    /**
     * The anchor equal to the timestamp rule at `at` (latest row with changed_at <= at, ties by id), or 0. For add-on
     * orders whose group root predates the anchor column. Call while holding the owner's row (after orderOwnerRefInTx).
     * null = ambiguous (dates run backwards against ids and no row set the ID the timestamp rule answers): refuse.
     */
    async refHistoryIdAtInTx(tx: Tx, userId: number, at: Date): Promise<number | null> {
      const [row] = await tx
        .select({ id: customerRefHistory.id })
        .from(customerRefHistory)
        .where(and(eq(customerRefHistory.userId, userId), lte(customerRefHistory.changedAt, at)))
        .orderBy(desc(customerRefHistory.changedAt), desc(customerRefHistory.id))
        .limit(1)
        .for("share");
      if (row) return row.id; // resolves to row.new_reference: the same as the timestamp rule
      // No row at or before `at`: the timestamp rule answers the previous ID of the earliest row by (changed_at, id);
      // anchor 0 answers the previous ID of the earliest row by id. Equal unless dates run backwards against ids.
      const byDate = await tx
        .select({ id: customerRefHistory.id, previous: customerRefHistory.previousReference })
        .from(customerRefHistory)
        .where(eq(customerRefHistory.userId, userId))
        .orderBy(asc(customerRefHistory.changedAt), asc(customerRefHistory.id))
        .limit(1)
        .for("share");
      const [byId] = await tx.select({ id: customerRefHistory.id }).from(customerRefHistory).where(eq(customerRefHistory.userId, userId)).orderBy(asc(customerRefHistory.id)).limit(1).for("share");
      const earliest = byDate[0];
      if (!earliest || earliest.id === byId?.id) return 0;
      // Out-of-order dates: anchor to the row that SET the ID the timestamp rule answers, so both resolve the same.
      if (earliest.previous) {
        const [setter] = await tx
          .select({ id: customerRefHistory.id })
          .from(customerRefHistory)
          .where(and(eq(customerRefHistory.userId, userId), eq(customerRefHistory.newReference, earliest.previous)))
          .orderBy(desc(customerRefHistory.id))
          .limit(1)
          .for("share");
        if (setter) return setter.id;
      }
      return null; // ambiguous: the caller refuses (no anchor can reproduce the timestamp rule)
    },

    /**
     * The customer ID for an order. N > 0: that exact row of this owner (missing or another owner's row → CONFLICT
     * ORDER_REF_ANCHOR_INVALID, fail closed). 0: the earliest row's previous ID, else the current ID. NULL: the timestamp
     * rule. Erased owner (purge started or done): always an `erased:` value, never plaintext and never null. Otherwise
     * null means the owner has no customer ID. Caller authorizes.
     */
    async customerRefForOrder(userId: number, anchor: { refHistoryId?: number | null; createdAt?: Date }, opts: { tx?: DbOrTx } = {}): Promise<string | null> {
      const db = opts.tx ?? deps.db;
      const [owner] = await db
        .select({ customerRef: users.customerRef, purgedAt: users.purgedAt, purgeStartedAt: users.purgeStartedAt })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      if (!owner) throw notFound("USER_NOT_FOUND");
      let resolved: string | null;
      try {
        resolved = await resolve(db, userId, owner.customerRef ?? null, anchor, opts);
      } catch (error) {
        // Erased owner: the tombstone answer wins over an anchor problem.
        if (!(isErased(owner) && error instanceof DomainError && error.reasonCode === "ORDER_REF_ANCHOR_INVALID")) throw error;
        resolved = null;
      }
      if (!isErased(owner)) return resolved;
      if (resolved && isCustomerRefErasureToken(resolved)) return resolved;
      // Purge started but not yet tokenised: answer the token the purge will write.
      if (resolved) return customerRefErasureToken(deps.crypto, resolved);
      const [erased] = await db
        .select({ ref: customerRefReservations.reference })
        .from(customerRefReservations)
        .where(and(eq(customerRefReservations.userId, userId), like(customerRefReservations.reference, `${CUSTOMER_REF_ERASED_PREFIX}%`)))
        .orderBy(desc(customerRefReservations.id))
        .limit(1);
      return erased?.ref ?? CUSTOMER_REF_ERASED_PREFIX;
    },
  };

  async function resolve(db: DbOrTx, userId: number, current: string | null, anchor: { refHistoryId?: number | null; createdAt?: Date }, opts: { tx?: DbOrTx }): Promise<string | null> {
      const id = anchor.refHistoryId;
      let resolved: string | null;
      if (typeof id === "number" && id > 0) {
        if (!Number.isSafeInteger(id)) throw conflict("ORDER_REF_ANCHOR_INVALID", "This order's customer ID could not be confirmed.");
        const [row] = await db
          .select({ ref: customerRefHistory.newReference })
          .from(customerRefHistory)
          .where(and(eq(customerRefHistory.id, id), eq(customerRefHistory.userId, userId)))
          .limit(1);
        if (!row) throw conflict("ORDER_REF_ANCHOR_INVALID", "This order's customer ID could not be confirmed.");
        resolved = row.ref;
      } else if (id === 0) {
        const [first] = await db
          .select({ ref: customerRefHistory.previousReference })
          .from(customerRefHistory)
          .where(eq(customerRefHistory.userId, userId))
          .orderBy(asc(customerRefHistory.id))
          .limit(1);
        resolved = first ? (first.ref ?? null) : current;
      } else if (id === null || id === undefined) {
        resolved = anchor.createdAt instanceof Date ? await customerRefAt(userId, anchor.createdAt, opts) : current;
      } else {
        throw conflict("ORDER_REF_ANCHOR_INVALID", "This order's customer ID could not be confirmed.");
      }
      return resolved;
  }
}
export type OrderRefService = ReturnType<typeof createOrderRefService>;
