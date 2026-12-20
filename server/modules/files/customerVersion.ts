/**
 * Increment 21 (R20-R21): the one shared rule for "which row of a logical file does a customer see".
 *
 * A row is the customer version when it is customer_visible, not deleted, not purged, and either
 *  - the `order_file_customer_versions` pointer of its logical file names it (same order), or
 *  - no pointer exists for its logical file and it is the head row (`superseded_at IS NULL`).
 * A pointer that names a row which is no longer customer_visible / is deleted / purged shows NO version:
 * there is never a fallback to another row.
 *
 * An audio derivative (`derived_from_public_id`) follows its source: it is shown only when it is itself
 * customer_visible, not deleted, not purged, and its source row is the customer version. A pinned original
 * therefore keeps its (superseded) converted derivative playable.
 *
 * "Customer" means a principal without `files.read_all`, or any team-scoped read (teamFiles). Every customer read
 * path in the files module goes through {@link customerVersionFilter} (SQL) or {@link isCustomerVersionRow}.
 */
import { and, eq, exists, isNotNull, isNull, notExists, or, sql, type SQL } from "drizzle-orm";
import { alias, type AnyMySqlColumn } from "drizzle-orm/mysql-core";
import type { DbOrTx } from "../../core/types.js";
import { orderFileCustomerVersions, orderFiles } from "./schema.js";

/** Any `order_files` reference (the table or an alias of it). */
type FilesTable = Record<"id" | "logicalPublicId" | "orderId" | "supersededAt" | "visibility" | "deletedAt" | "purgedAt" | "derivedFromPublicId" | "publicId", AnyMySqlColumn>;
type FileRow = typeof orderFiles.$inferSelect;

let aliasCounter = 0;
const nextAlias = (prefix: string) => `${prefix}_${(aliasCounter = (aliasCounter + 1) % 1_000_000)}`;

/** Head-or-pinned for the row expression `t` (no visibility checks). */
function headOrPinned(qb: DbOrTx, t: FilesTable): SQL {
  const pinned = alias(orderFileCustomerVersions, nextAlias("cv_pin"));
  const anyPin = alias(orderFileCustomerVersions, nextAlias("cv_any"));
  return or(
    exists(qb.select({ one: sql`1` }).from(pinned).where(and(
      eq(pinned.logicalPublicId, t.logicalPublicId), eq(pinned.fileId, t.id), eq(pinned.orderId, t.orderId)))),
    and(isNull(t.supersededAt),
      notExists(qb.select({ one: sql`1` }).from(anyPin).where(eq(anyPin.logicalPublicId, t.logicalPublicId)))),
  )!;
}

function liveCustomerVisible(t: FilesTable): SQL {
  return and(eq(t.visibility, "customer_visible"), isNull(t.deletedAt), isNull(t.purgedAt))!;
}

/**
 * SQL predicate: the row of `t` (default `order_files`) is the version customers see.
 * `qb` is only used to build correlated sub-selects; it runs nothing.
 */
export function customerVersionFilter(qb: DbOrTx, t: FilesTable = orderFiles): SQL {
  const source = alias(orderFiles, nextAlias("cv_src"));
  return and(
    liveCustomerVisible(t),
    or(
      and(isNull(t.derivedFromPublicId), headOrPinned(qb, t)),
      and(isNotNull(t.derivedFromPublicId), exists(qb.select({ one: sql`1` }).from(source).where(and(
        eq(source.publicId, t.derivedFromPublicId), eq(source.orderId, t.orderId),
        liveCustomerVisible(source), headOrPinned(qb, source))))),
    ),
  )!;
}

/** Row-level check with the same predicate (one indexed lookup). */
export async function isCustomerVersionRow(qb: DbOrTx, row: Pick<FileRow, "id">): Promise<boolean> {
  const [hit] = await qb.select({ id: orderFiles.id }).from(orderFiles)
    .where(and(eq(orderFiles.id, row.id), customerVersionFilter(qb))).limit(1);
  return !!hit;
}

/** The pointer row for a logical file, optionally locked. */
export async function readCustomerPointer(qb: DbOrTx, logicalPublicId: string, forUpdate = false) {
  const query = qb.select().from(orderFileCustomerVersions).where(eq(orderFileCustomerVersions.logicalPublicId, logicalPublicId)).limit(1);
  const [row] = await (forUpdate ? query.for("update") : query);
  return row ?? null;
}

/** The row customers currently see for a logical file (non-derivative), or null. */
export async function currentCustomerVersion(qb: DbOrTx, logicalPublicId: string, orderId: number): Promise<FileRow | null> {
  const [row] = await qb.select().from(orderFiles).where(and(
    eq(orderFiles.logicalPublicId, logicalPublicId), eq(orderFiles.orderId, orderId), isNull(orderFiles.derivedFromPublicId),
    customerVersionFilter(qb))).limit(1);
  return row ?? null;
}
