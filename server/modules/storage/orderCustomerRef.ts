import { DomainError } from "../../core/errors.js";
import { getRequestContext } from "../../core/requestContext.js";
import type { DbOrTx, Logger } from "../../core/types.js";

export const ERASED_CUSTOMER_REF_PREFIX = "erased:";

export function isErasedCustomerRef(value: string | null | undefined): boolean {
  return typeof value === "string" && value.startsWith(ERASED_CUSTOMER_REF_PREFIX);
}

export interface OrderStorageOwnerIdentity {
  id: number;
  publicId: string;
  customerRef: string | null;
}

export interface OrderStorageAnchor {
  orderPublicId: string;
  refHistoryId?: number | null;
  createdAt?: Date;
}

export interface OrderCustomerRefLookup {
  customerRefForOrder?: (
    userId: number,
    anchor: { refHistoryId?: number | null; createdAt?: Date },
    opts?: { tx?: DbOrTx },
  ) => Promise<string | null>;
  customerRefAt?: (userId: number, at: Date, opts?: { tx?: DbOrTx }) => Promise<string | null>;
}

export interface ResolveOrderStorageCustomerRefOptions {
  tx?: DbOrTx;
  logger?: Logger;
  correlationId?: string | null;
}

const loggedInvalidAnchors = new WeakMap<object, Set<string>>();

function logInvalidAnchorOnce(
  anchor: OrderStorageAnchor,
  opts?: ResolveOrderStorageCustomerRefOptions,
): void {
  if (!opts?.logger) return;
  const ctx = getRequestContext();
  const dedupeOwner: object | null =
    ctx ?? (typeof opts.tx === "object" && opts.tx !== null ? opts.tx : null);
  if (dedupeOwner) {
    let seen = loggedInvalidAnchors.get(dedupeOwner);
    if (!seen) {
      seen = new Set<string>();
      loggedInvalidAnchors.set(dedupeOwner, seen);
    }
    if (seen.has(anchor.orderPublicId)) return;
    seen.add(anchor.orderPublicId);
  }
  const correlationId = opts.correlationId ?? ctx?.correlationId ?? ctx?.requestId ?? null;
  opts.logger.error("Order customer ID anchor could not be confirmed", {
    reasonCode: "ORDER_REF_ANCHOR_INVALID",
    orderPublicId: anchor.orderPublicId,
    correlationId,
  });
}

/**
 * Increment 16: Resolves `{customer_ref}` for an order's storage paths via `identity.customerRefForOrder`
 * using the durable sequence anchor (`orders.owner_ref_history_id`) and `order.createdAt`, falling back
 * to `owner.publicId` when the owner had no customer ID (`null`).
 *
 * - Returns `null` ("customer deleted") when the resolved or current reference starts with `erased:`
 *   or when the owner row is missing (`USER_NOT_FOUND`), so an erasure token is never placed in a path.
 * - Fails closed (`null`) on `ORDER_REF_ANCHOR_INVALID`, logging one name-free error with `orderPublicId`
 *   and `correlationId` so callers build no path and refuse copies cleanly without breaking pages/lists.
 * - Isolated unit-test harnesses omitting `customerRefForOrder` fall back to `customerRefAt` or `owner.customerRef`.
 */
export async function resolveOrderStorageCustomerRef(
  identity: OrderCustomerRefLookup | undefined,
  owner: OrderStorageOwnerIdentity,
  anchor: OrderStorageAnchor,
  opts?: ResolveOrderStorageCustomerRefOptions,
): Promise<string | null> {
  if (isErasedCustomerRef(owner.customerRef)) {
    return null;
  }
  const txOpt = opts?.tx ? { tx: opts.tx } : undefined;
  if (typeof identity?.customerRefForOrder === "function") {
    try {
      const resolved = await identity.customerRefForOrder(
        owner.id,
        { refHistoryId: anchor.refHistoryId, createdAt: anchor.createdAt },
        txOpt,
      );
      if (isErasedCustomerRef(resolved)) {
        return null;
      }
      return resolved ?? owner.publicId;
    } catch (error) {
      if (error instanceof DomainError && error.reasonCode === "ORDER_REF_ANCHOR_INVALID") {
        logInvalidAnchorOnce(anchor, opts);
        return null;
      }
      if (error instanceof DomainError && error.reasonCode === "USER_NOT_FOUND") {
        return null;
      }
      throw error;
    }
  }
  if (anchor.createdAt instanceof Date && typeof identity?.customerRefAt === "function") {
    const refAtCreation = await identity.customerRefAt(owner.id, anchor.createdAt, txOpt);
    if (isErasedCustomerRef(refAtCreation)) {
      return null;
    }
    return refAtCreation ?? owner.publicId;
  }
  return owner.customerRef ?? owner.publicId;
}
