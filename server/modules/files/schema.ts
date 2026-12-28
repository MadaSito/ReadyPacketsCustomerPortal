import { bigint, char, index, int, mysqlEnum, mysqlTable, primaryKey, text, uniqueIndex, varchar } from "drizzle-orm/mysql-core";
import { createdAtColumn, idColumn, publicIdColumn, refColumn, utcDateTime, versionColumn } from "../../db/columns.js";

export const fileCategories = ["supporting", "intake_attachment", "deliverable"] as const;
export const fileVisibilities = ["customer_visible", "staff_only"] as const;
export const audioConversionStates = ["converting", "converted", "failed"] as const;
export type FileCategory = (typeof fileCategories)[number];
export type FileVisibility = (typeof fileVisibilities)[number];

export const orderFiles = mysqlTable("order_files", {
  id: idColumn(),
  publicId: publicIdColumn(),
  logicalPublicId: char("logical_public_id", { length: 26 }).notNull(),
  previousVersionId: refColumn("previous_version_id"),
  orderId: refColumn("order_id").notNull(),
  orderPublicId: char("order_public_id", { length: 26 }).notNull(),
  ownerUserId: refColumn("owner_user_id").notNull(),
  phasePublicId: char("phase_public_id", { length: 26 }),
  statusKey: varchar("status_key", { length: 64 }),
  stageKey: varchar("stage_key", { length: 64 }),
  slotKey: varchar("slot_key", { length: 64 }),
  derivedFromPublicId: char("derived_from_public_id", { length: 26 }),
  conversionState: mysqlEnum("conversion_state", audioConversionStates),
  conversionReason: varchar("conversion_reason", { length: 64 }),
  durationMs: int("duration_ms", { unsigned: true }),
  transcriptEnc: text("transcript_enc"),
  uploadedByUserId: refColumn("uploaded_by_user_id").notNull(),
  storageKey: varchar("storage_key", { length: 48 }).notNull(),
  displayNameEnc: text("display_name_enc").notNull(),
  category: mysqlEnum("category", fileCategories).notNull(),
  visibility: mysqlEnum("visibility", fileVisibilities).notNull(),
  byteSize: bigint("byte_size", { mode: "number", unsigned: true }).notNull(),
  sha256: char("sha256", { length: 64 }).notNull(),
  contentType: varchar("content_type", { length: 80 }).notNull(),
  extension: varchar("extension", { length: 16 }).notNull(),
  version: versionColumn(),
  createdAt: createdAtColumn(),
  supersededAt: utcDateTime("superseded_at"),
  deletedAt: utcDateTime("deleted_at"),
  purgeAfter: utcDateTime("purge_after"),
  purgedAt: utcDateTime("purged_at"),
}, (t) => [
  uniqueIndex("order_files_storage_key_uq").on(t.storageKey),
  uniqueIndex("order_files_logical_version_uq").on(t.logicalPublicId, t.version),
  uniqueIndex("order_files_audio_source_uq").on(t.derivedFromPublicId),
  index("order_files_order_public_idx").on(t.orderId, t.publicId),
  index("order_files_slot_idx").on(t.orderId, t.slotKey, t.statusKey),
  index("order_files_stage_idx").on(t.orderId, t.stageKey, t.supersededAt, t.deletedAt),
  index("order_files_owner_idx").on(t.ownerUserId),
  index("order_files_retention_idx").on(t.purgeAfter, t.purgedAt),
]);

export const fileDownloadTickets = mysqlTable("file_download_tickets", {
  id: idColumn(),
  tokenHash: char("token_hash", { length: 64 }).notNull(),
  orderId: refColumn("order_id").notNull(),
  fileId: refColumn("file_id").notNull(),
  userId: refColumn("user_id").notNull(),
  sessionId: varchar("session_id", { length: 80 }).notNull(),
  issuedAt: utcDateTime("issued_at").notNull(),
  expiresAt: utcDateTime("expires_at").notNull(),
}, (t) => [
  uniqueIndex("file_download_tickets_hash_uq").on(t.tokenHash),
  index("file_download_tickets_order_idx").on(t.orderId),
  index("file_download_tickets_file_idx").on(t.fileId),
  index("file_download_tickets_exp_idx").on(t.expiresAt),
]);

export const fileAccessLog = mysqlTable("file_access_log", {
  id: idColumn(),
  publicId: publicIdColumn(),
  filePublicId: char("file_public_id", { length: 26 }),
  orderPublicId: char("order_public_id", { length: 26 }),
  action: varchar("action", { length: 32 }),
  userId: refColumn("user_id"),
  requestId: char("request_id", { length: 26 }),
  traceId: char("trace_id", { length: 32 }),
  correlationId: varchar("correlation_id", { length: 64 }),
  outcome: mysqlEnum("outcome", ["attempted", "completed", "failed", "denied", "unknown"]).notNull(),
  reasonCode: varchar("reason_code", { length: 64 }),
  createdAt: createdAtColumn(),
}, (t) => [
  index("file_access_log_file_idx").on(t.filePublicId, t.createdAt),
  index("file_access_log_actor_idx").on(t.userId, t.createdAt),
  index("file_access_log_order_idx").on(t.orderPublicId, t.createdAt),
]);

export const filePlaybackGrants = mysqlTable("file_playback_grants", {
  id: idColumn(),
  publicId: publicIdColumn(),
  tokenHash: char("token_hash", { length: 64 }).notNull(),
  orderId: refColumn("order_id").notNull(),
  fileId: refColumn("file_id").notNull(),
  userId: refColumn("user_id").notNull(),
  sessionId: varchar("session_id", { length: 80 }).notNull(),
  issuedAt: createdAtColumn(),
  redeemedAt: utcDateTime("redeemed_at"),
  expiresAt: utcDateTime("expires_at").notNull(),
}, (t) => [
  uniqueIndex("file_playback_grants_public_uq").on(t.publicId),
  uniqueIndex("file_playback_grants_hash_uq").on(t.tokenHash),
  index("file_playback_grants_order_idx").on(t.orderId),
  index("file_playback_grants_file_idx").on(t.fileId),
  index("file_playback_grants_exp_idx").on(t.expiresAt),
]);

/** Increment 18 (R6, R29): whether a cloud copy existed when the customer removed the file (never deleted remotely). */
export const externalCopyRetainedValues = ["true", "false", "unknown"] as const;
export type ExternalCopyRetained = (typeof externalCopyRetainedValues)[number];

/**
 * Increment 21 (R20-R23): the version of a logical file that customers see, when staff chose one. No row = the head
 * row (`superseded_at IS NULL`) when it is customer_visible, not deleted and not purged. A row is valid only while the
 * chosen row is customer_visible, not deleted, not purged and of the same logical file and order; otherwise customers
 * see no version (never another row). Written only by staff (`files.visibility.change` + order write).
 */
export const orderFileCustomerVersions = mysqlTable("order_file_customer_versions", {
  logicalPublicId: char("logical_public_id", { length: 26 }).primaryKey(),
  orderId: refColumn("order_id").notNull(),
  fileId: refColumn("file_id").notNull(),
  setByUserId: refColumn("set_by_user_id").notNull(),
  setAt: utcDateTime("set_at").notNull(),
  version: versionColumn(),
}, (t) => [
  index("order_file_customer_versions_order_idx").on(t.orderId),
  index("order_file_customer_versions_file_idx").on(t.fileId),
]);

/**
 * Increment 18 (R5-R6, R27-R29): one row per customer removal of an own upload before phase submission. It is the
 * stored outcome for idempotent replay (key scoped to actor; the row binds order and file), the "Removed by customer"
 * marker for staff (row exists and the file is still deleted), and the base of the per-order cap on customer-removed,
 * not yet purged files. No file names, paths or addresses. Migration 0016 (storage sync maintainer generates it).
 */
export const orderFileCustomerRemovals = mysqlTable("order_file_customer_removals", {
  id: idColumn(),
  publicId: publicIdColumn(),
  orderId: refColumn("order_id").notNull(),
  /** The original (a derivative is removed with it). */
  fileId: refColumn("file_id").notNull(),
  actorUserId: refColumn("actor_user_id").notNull(),
  idempotencyKey: varchar("idempotency_key", { length: 80 }).notNull(),
  externalCopyRetained: mysqlEnum("external_copy_retained", externalCopyRetainedValues).notNull(),
  /** Original + derivative bytes, for the per-order cap. */
  removedBytes: bigint("removed_bytes", { mode: "number", unsigned: true }).notNull(),
  removedAt: utcDateTime("removed_at").notNull(),
}, (t) => [
  uniqueIndex("order_file_customer_removals_idem_uq").on(t.actorUserId, t.idempotencyKey),
  index("order_file_customer_removals_order_idx").on(t.orderId, t.removedAt),
  index("order_file_customer_removals_file_idx").on(t.fileId),
]);

/** Increment 28.5 (R5): lock provenance. Auto-submission locks lift when an order moves back into the phase; manual locks stay. */
export const fileLockSources = ["auto_submission", "manual"] as const;
export type FileLockSource = (typeof fileLockSources)[number];

/**
 * Increment 28.5 (R5): per-file lock state keyed by (order_id, logical_public_id). A row means the logical file
 * is locked and every mutating file operation returns FILE_LOCKED (409) for both customer and staff (after order-level
 * lock, legal hold, completed, and canceled checks). Migration 0024.
 */
export const orderFileLocks = mysqlTable("order_file_locks", {
  orderId: refColumn("order_id").notNull(),
  logicalPublicId: char("logical_public_id", { length: 26 }).notNull(),
  source: mysqlEnum("source", fileLockSources).notNull(),
  stageKey: varchar("stage_key", { length: 64 }),
  lockedByUserId: refColumn("locked_by_user_id"),
  lockedAt: utcDateTime("locked_at").notNull(),
  version: versionColumn(),
}, (t) => [
  primaryKey({ columns: [t.orderId, t.logicalPublicId], name: "order_file_locks_pk" }),
  index("order_file_locks_order_source_idx").on(t.orderId, t.source),
]);
