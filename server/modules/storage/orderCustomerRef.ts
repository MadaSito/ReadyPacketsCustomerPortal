import type { DbOrTx } from "../../core/types.js";

export const ERASED_CUSTOMER_REF_PREFIX = "erased:";

export function isErasedCustomerRef(value: string | null | undefined): boolean {
  return typeof value === "string" && value.startsWith(ERASED_CUSTOMER_REF_PREFIX);
}

export interface OrderStorageOwnerIdentity {
  id: number;
  publicId: string;
  customerRef: string | null;
}

export interface OrderCustomerRefLookup {
  customerRefAt?: (userId: number, at: Date, opts?: { tx?: DbOrTx }) => Promise<string | null>;
}

/**
 * Increment 16 (R1–R2): Resolves `{customer_ref}` for an order's storage paths to the customer ID
 * that the order's current owner held when the order was created (`orderCreatedAt`), falling back
 * to `owner.publicId` when that reference was `null`.
 *
 * Returns `null` ("customer deleted") if either the historical or current reference is a post-purge
 * `erased:...` token so an erasure token is never placed into any folder name or path.
 *
 * Isolated unit-test harnesses that omit `identity.customerRefAt` or `orderCreatedAt` fall back to
 * `owner.customerRef ?? owner.publicId`.
 */
export async function resolveOrderStorageCustomerRef(
  identity: OrderCustomerRefLookup | undefined,
  owner: OrderStorageOwnerIdentity,
  orderCreatedAt: Date | undefined,
  tx?: DbOrTx,
): Promise<string | null> {
  if (isErasedCustomerRef(owner.customerRef)) {
    return null;
  }
  if (orderCreatedAt instanceof Date && typeof identity?.customerRefAt === "function") {
    const refAtCreation = await identity.customerRefAt(owner.id, orderCreatedAt, tx ? { tx } : undefined);
    if (isErasedCustomerRef(refAtCreation)) {
      return null;
    }
    return refAtCreation ?? owner.publicId;
  }
  return owner.customerRef ?? owner.publicId;
}
