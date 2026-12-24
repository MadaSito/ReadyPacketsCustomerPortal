/**
 * Increment 20: interrupted scheduled housekeeping (contract docs/engineering/INCREMENT_20_CONTRACT.md, R5-R13).
 *
 * A schedule-slot attempt of a listed type that is interrupted for a supersedable reason settles as
 * `failed JOB_INTERRUPTED_SUPERSEDED` instead of `unknown`. Nothing is replayed: the next slot does the work.
 * Every list here is closed and in code. A type that is not listed keeps the unknown-jobs gate (fail safe).
 */
import { DrizzleQueryError } from "drizzle-orm";
import {
  JOB_INTERRUPTED_SUPERSEDED, JOB_SCHEDULE_NOT_COMPLETING, JOB_SCHEDULE_RECOVERED,
} from "../../../shared/jobInterruptions.js";

export { JOB_INTERRUPTED_SUPERSEDED, JOB_SCHEDULE_NOT_COMPLETING, JOB_SCHEDULE_RECOVERED };

/** R5: scheduled types whose work is database-only and idempotent, so the next slot repeats it. */
export const SUPERSEDABLE_SCHEDULED_TYPES: ReadonlySet<string> = new Set([
  // One transaction per batch holding the chain head FOR UPDATE (audit/chain.ts); the next run seals the rest.
  "audit.chain.seal",
  // The same sealing code with fullScan (audit/index.ts).
  "audit.chain.sweep",
  // Seal, then checkpointWithEvent in one transaction (audit/integrity.ts); nothing outside the database.
  "audit.checkpoint.create",
  // R6: transactional per batch (audit/retention.ts); an unfinished run row is only a history entry.
  "audit.retention.run",
  // Reads audit events and upserts incidents by dedupe key (security/correlation); no mail, no enqueue.
  "security.correlation.run",
  // Bounded DELETE of expired rows (security/rateLimiter.ts).
  "http.rate_limit.cleanup",
  // Bounded DELETEs of expired rows (protection/index.ts).
  "protection.cleanup",
  // Bounded DELETEs of expired rows (protection/signInBans.ts).
  "protection.signin_bans.cleanup",
  // Install-once, then batched transactional backfill; idempotent by design (orders/stageStartup.ts).
  "orders.increment07.startup",
  // R7: database staging and enqueue of the separate, gated backup.remote_copy job (backup/offsite.ts).
  "backup.remote_copy.sweep",
  // Increment 25 (D3): one indexed SELECT for overdue runs, then (N-25ai) the bounded query for notices left "due";
  // an overdue run gets the guarded expiry transition and its audit in one transaction, then the expired mail claimed
  // by compare-and-set first, so a superseded attempt never re-sends.
  "platform.factory_reset.expiry_sweep",
]);

/** R10a: the registered schedule names of the listed types (asserted against registrations by the R13 test). */
export const SUPERSEDABLE_SCHEDULE_NAMES: ReadonlySet<string> = new Set([
  "audit.chain.seal",
  "audit.chain.sweep",
  "audit.checkpoint.hourly",
  "audit.retention.daily",
  "security.correlation.minute",
  "http.rate_limit.cleanup",
  "protection.cleanup",
  "protection.signin_bans.cleanup",
  "orders.increment07.startup",
  "backup.scheduled.remote_sweep",
  "factory_reset.expiry.sweep",
]);

/** R8/R13: scheduled, not retry-safe types that deliberately keep the gate. */
export const GATED_SCHEDULED_TYPES: ReadonlyMap<string, string> = new Map([
  ["backup.create", "writes a backup archive to storage"],
  ["backup.verify", "reads and verifies archives in storage"],
  ["backup.retention.prune", "deletes archives from storage"],
  ["files.retention", "deletes stored objects (storage.delete)"],
]);

export const HANDLER_INTERRUPTED = "JOB_HANDLER_INTERRUPTED";

/** R9a: the reasons an interrupted attempt can be superseded for. The handler throw needs a transient database error. */
export const SUPERSEDABLE_REASONS: ReadonlySet<string> = new Set([
  "JOB_WORKER_STOPPED",
  "JOB_LEASE_EXPIRED",
  "JOB_LEASE_INTERRUPTED",
  "JOB_SETTLEMENT_INTERRUPTED",
  HANDLER_INTERRUPTED,
]);

/** R9a condition 3: database errors that are never transient. Checked BEFORE the transient list (N2). */
export const NEVER_TRANSIENT_ERRNOS: ReadonlySet<number> = new Set([
  1044, // ER_DBACCESS_DENIED_ERROR
  1045, // ER_ACCESS_DENIED_ERROR (mysql2 marks the handshake failure fatal)
  1142, // ER_TABLEACCESS_DENIED_ERROR
  1143, // ER_COLUMNACCESS_DENIED_ERROR
  1290, // ER_OPTION_PREVENTS_STATEMENT (for example read-only)
  1836, // ER_READ_ONLY_MODE
  1146, // ER_NO_SUCH_TABLE
  1054, // ER_BAD_FIELD_ERROR
  1062, // ER_DUP_ENTRY
  1451, // ER_ROW_IS_REFERENCED_2
  1452, // ER_NO_REFERENCED_ROW_2
  3819, // ER_CHECK_CONSTRAINT_VIOLATED
]);
export const NEVER_TRANSIENT_CODES: ReadonlySet<string> = new Set([
  "ER_DBACCESS_DENIED_ERROR", "ER_ACCESS_DENIED_ERROR", "ER_TABLEACCESS_DENIED_ERROR", "ER_COLUMNACCESS_DENIED_ERROR",
  "ER_OPTION_PREVENTS_STATEMENT", "ER_READ_ONLY_MODE", "ER_NO_SUCH_TABLE", "ER_BAD_FIELD_ERROR", "ER_DUP_ENTRY",
  "ER_ROW_IS_REFERENCED_2", "ER_NO_REFERENCED_ROW_2", "ER_CHECK_CONSTRAINT_VIOLATED",
]);

/** R9a condition 2: transient server-side errors (numeric errno plus string sqlState on the mysql2 error). */
export const TRANSIENT_SERVER_ERRNOS: ReadonlySet<number> = new Set([
  1213, // ER_LOCK_DEADLOCK
  1205, // ER_LOCK_WAIT_TIMEOUT
  1317, // ER_QUERY_INTERRUPTED
  3024, // ER_QUERY_TIMEOUT
]);
/** Transient connection-level errors (mysql2 sets fatal === true on the connection error). */
export const TRANSIENT_CONNECTION_ERRNOS: ReadonlySet<number> = new Set([
  2006, // CR_SERVER_GONE_ERROR
  2013, // CR_SERVER_LOST
]);
export const TRANSIENT_CONNECTION_CODES: ReadonlySet<string> = new Set([
  "PROTOCOL_CONNECTION_LOST",
  "ECONNRESET",
]);

type DriverShape = { errno?: unknown; code?: unknown; sqlState?: unknown; fatal?: unknown };

function asObject(value: unknown): DriverShape | undefined {
  return value !== null && typeof value === "object" ? value as DriverShape : undefined;
}

/**
 * R9a: a closed classification of transient MySQL driver errors.
 * - Reads only the thrown error, or the `.cause` of a Drizzle wrapper (one level, never deeper).
 * - The object read must look like a mysql2 error: a server error (numeric errno and string sqlState) or a
 *   connection error (fatal === true and a string code).
 * - Never reads `message`; never accepts a bare Node code on an object that is not a mysql2 error.
 * - The never-list is checked first (N2).
 */
export function isTransientDatabaseError(error: unknown): boolean {
  const candidate = error instanceof DrizzleQueryError ? asObject((error as { cause?: unknown }).cause) : asObject(error);
  if (!candidate) return false;
  const errno = typeof candidate.errno === "number" ? candidate.errno : undefined;
  const code = typeof candidate.code === "string" ? candidate.code : undefined;
  if (errno !== undefined && NEVER_TRANSIENT_ERRNOS.has(errno)) return false;
  if (code !== undefined && NEVER_TRANSIENT_CODES.has(code)) return false;
  const serverError = errno !== undefined && typeof candidate.sqlState === "string";
  if (serverError && TRANSIENT_SERVER_ERRNOS.has(errno)) return true;
  const connectionError = candidate.fatal === true && code !== undefined;
  if (!connectionError) return false;
  return TRANSIENT_CONNECTION_CODES.has(code) || (errno !== undefined && TRANSIENT_CONNECTION_ERRNOS.has(errno));
}

/** R12: the number of settled non-completed slots in a row that raises attention. */
export const ATTENTION_STREAK = 3;
/** R10: the window for the periodic superseded summary. */
export const SUPERSEDED_SUMMARY_WINDOW_MS = 60 * 60 * 1000;
export const STREAK_LENGTH_CAP = 1000;
export const SUPERSEDED_COUNT_CAP = 100_000;
