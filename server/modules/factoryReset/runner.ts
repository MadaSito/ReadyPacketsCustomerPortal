/**
 * Increment 25 (D9, B5, B11): the deletion stages of a factory reset. Owner: assurance maintainer.
 *
 * Bounded and resumable. Every unit of work runs in one transaction that first locks the run row and checks the
 * caller's fence (state `running`, fencing token, lease owner); the counts and the stage cursor are written in that
 * same transaction, so a crash never double-counts and a resumed run never repeats a committed unit. Objects are
 * deleted after their owner rows commit; an object orphaned by a crash between the two is removed by
 * `objects_sweep`, which deletes only objects no kept row references.
 *
 * There is no "delete everything except" logic: every statement names a table from STAGE_TABLES, and the
 * predicate comes from the manifest class (REMOVE: all rows; REMOVE_OWNED: rows of removed accounts).
 */
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { ModuleDeps } from "../../container.js";
import { DomainError } from "../../core/errors.js";
import type { Tx } from "../../core/types.js";
import type { LocalObjectStorage } from "../files/storage.js";
import { notFactoryResetTombstone } from "../identity/live.js";
import { factoryResetTombstoneColumns } from "../identity/trash.js";
import { users } from "../identity/schema.js";
import { isOwnerWriteOnly, listSettingDefinitions } from "../platform/settingsRegistry.js";
import { categoryOf, recordChunkedCountAudit, type Category } from "./categories.js";
import { ATOMIC_GROUP_MAX_ROWS, enabledSiemDestinations, noticeRecipients, ownedByRemoved, removedRoles, rows } from "./inventory.js";
import {
  CONFIGURATION_ATOMIC_GROUP_SPECS, CONFIGURATION_PREREQUISITES, NAMESPACES, OBJECT_KEY_COLUMNS, OBJECT_OWNERS,
  STAGE_TABLES, TABLE_MANIFEST, TABLE_STAGES, type ConfigurationAtomicGroup, type TableStage,
} from "./manifest.js";
import { FACTORY_RESET_STAGES, factoryResetRuns, type FactoryResetStage } from "./schema.js";
import type { ResetOptions } from "./token.js";
import { BACKUPS_OUTCOMES, type BackupsOutcome } from "../../../shared/factoryResetOutcomes.js";

export const LEASE_MS = 60_000;
/** One start/continue call works for at most this long (wall clock), then returns with the run still running. */
export const STEP_BUDGET_MS = 20_000;
/** Test seam: integration tests lower the step budget to drive a run unit by unit. Never read from configuration. */
export const DELETE_BATCH = 500;
export const OBJECT_BATCH = 100;
export const ACCOUNT_BATCH = 25;
/** N-25cb: bounded per-attempt InnoDB lock wait timeout for audit sealing (strictly below LEASE_MS = 60 s). */
export const SEAL_LOCK_WAIT_TIMEOUT_SEC = 10;
/** Test seam: the step budget, per-account chunk size, atomic group row ceiling (N-25ck), and seal lock wait (N-25cb). */
export const RUNNER_LIMITS: {
  stepBudgetMs: number;
  accountDeleteBatch: number;
  accountUnits: number;
  atomicGroupMaxRows: number;
  sealLockWaitTimeoutSec: number;
} = {
  stepBudgetMs: STEP_BUDGET_MS,
  accountDeleteBatch: DELETE_BATCH,
  accountUnits: ACCOUNT_BATCH,
  atomicGroupMaxRows: ATOMIC_GROUP_MAX_ROWS,
  sealLockWaitTimeoutSec: SEAL_LOCK_WAIT_TIMEOUT_SEC,
};
const MYSQL_ROW_IS_REFERENCED = 1451;
const MYSQL_LOCK_WAIT_TIMEOUT = 1205;

export const CONFIGURATION_RESET_NOTICE = "Configuration was reset.";
export const CONFIGURATION_RESET_MAIL_NOTICE =
  "Configuration was reset. Set up mail delivery again before you rely on security e-mails.";

const SAFE_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/u;
const SAFE_ERROR_NAME_RE = /^[A-Za-z][A-Za-z0-9]{0,63}$/u;

/** N-25ci: extract only safe, bounded error metadata (finite numeric errno or strict uppercase code; strict alphanumeric name). */
export function safeErrorMeta(error: unknown): { errno: number | string | null; errorName: string } {
  const err = error as { errno?: unknown; code?: unknown; cause?: { errno?: unknown; code?: unknown }; name?: unknown } | null | undefined;
  let errno: number | string | null = null;
  for (const candidate of [err?.errno, err?.cause?.errno, err?.code, err?.cause?.code]) {
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      errno = candidate;
      break;
    }
    if (typeof candidate === "string" && SAFE_ERROR_CODE_RE.test(candidate)) {
      errno = candidate;
      break;
    }
  }
  const rawName = error instanceof Error && error.name
    ? error.name
    : (typeof err?.name === "string" ? err.name : "");
  const errorName = SAFE_ERROR_NAME_RE.test(rawName) ? rawName : "unknown";
  return { errno, errorName };
}

export type NotRemovedReason = "invalid_key" | "object_missing" | "still_referenced" | "held";

/** The run's durable progress (counts_json). Counts only: no identifiers, no personal data. */
export interface Progress {
  /** Preview counts bound at confirm. */
  planned: Record<string, number>;
  /** `removed_<category>` → rows removed or erased. */
  removed: Record<string, number>;
  notRemoved: Partial<Record<NotRemovedReason, number>>;
  objectsRemoved: number;
  /** Highest id present when the stage first touched the table (verify counts rows at or below it). */
  watermarks: Record<string, number | null>;
  /** Tables finished in the current stage. Reset at every stage change. */
  done: string[];
  /** Users-id cursor for the per-account stages. */
  cursor: number;
  /** N-s: the account being removed and its owned tables already emptied (null between accounts). */
  account: { userId: number; done: string[] } | null;
  /** Object keys whose owner rows are committed as deleted and whose objects are still to delete. */
  pendingObjects: string[];
  sessionsRevoked: number;
  external: { label: string; count: number | null }[];
  /** Per namespace; `last` is the sorted-order cursor (N-u). */
  sweep: Record<string, { removed: number; kept: number; refused: number; last?: string | null }>;
  spool: { destinationPublicId: string; state: string; spooled: number }[];
  verify: { ok: boolean; failures: string[] } | null;
  notices: string[];
  /**
   * N-r: the highest stage index at whose start every audit event so far was sealed (and spooled to every enabled
   * SIEM destination). A stage at index EVIDENCE_FROM_STAGE or later does not start below it. -1: none yet.
   */
  sealedThroughStageIndex: number;
  /**
   * N-v: host wall-clock time (ms) of the run's first unit. File modification times are host wall-clock times, so the
   * sweep compares them with this rather than with the application clock.
   */
  startedWallMs?: number;
  /** `removed` as it was when the current stage began (stage_completed reports the difference: at most 16 counts). */
  stageBase: Record<string, number>;
  /** Q25-12 (LD-25-19): true once a resettable mail setting row was present in platform_settings and removed by this run. */
  mailSettingsCleared?: boolean;
}

export function parseProgress(text: string): Progress {
  let raw: Record<string, unknown> = {};
  try { raw = JSON.parse(text) as Record<string, unknown>; } catch { /* empty */ }
  const isProgress = typeof raw.planned === "object" && raw.planned !== null;
  const base: Progress = {
    planned: isProgress ? (raw.planned as Record<string, number>) : (raw as Record<string, number>),
    removed: {}, notRemoved: {}, objectsRemoved: 0, watermarks: {}, done: [], cursor: 0, account: null, pendingObjects: [],
    sessionsRevoked: 0, external: [], sweep: {}, spool: [], verify: null, notices: [], sealedThroughStageIndex: -1, stageBase: {},
  };
  return isProgress ? { ...base, ...(raw as Partial<Progress>), planned: base.planned } : base;
}

export interface Fence { runId: number; runPublicId: string; token: number; owner: string; keepSessionId: string }

export class LeaseLost extends DomainError {
  constructor() { super("CONFLICT", "LEASE_LOST", "Another session took over this reset. Reload the page."); }
}

type RunRow = typeof factoryResetRuns.$inferSelect;

const affected = (result: unknown): number => {
  const header = Array.isArray(result) ? result[0] : result;
  return header && typeof header === "object" && "affectedRows" in header ? Number((header as { affectedRows?: number }).affectedRows ?? 0) : 0;
};

function errnoOf(error: unknown): number | null {
  for (let e: unknown = error, depth = 0; e && typeof e === "object" && depth < 4; e = (e as { cause?: unknown }).cause, depth += 1) {
    const { errno } = e as { errno?: unknown };
    if (typeof errno === "number") return errno;
  }
  return null;
}

const add = (progress: Progress, category: Category | null, n: number) => {
  if (!category || n <= 0) return;
  const key = `removed_${category}`;
  progress.removed[key] = (progress.removed[key] ?? 0) + n;
};

/** Option iii never resets audit or SIEM settings, owner-managed settings, or keys this release does not define. */
export function resettableSettingKeys(): string[] {
  return listSettingDefinitions()
    .filter((def) => !isOwnerWriteOnly(def) && !def.key.startsWith("audit.") && !def.key.startsWith("siem."))
    .map((def) => def.key)
    .sort();
}

/** Q25-12 (LD-25-19): resettable mail-group setting keys whose presence determines whether this run cleared mail settings. */
export function resettableMailSettingKeys(): string[] {
  return listSettingDefinitions()
    .filter((def) => def.group === "mail" && !isOwnerWriteOnly(def) && !def.key.startsWith("audit.") && !def.key.startsWith("siem."))
    .map((def) => def.key)
    .sort();
}

let idTables: Promise<Set<string>> | null = null;
async function tablesWithId(tx: Tx): Promise<Set<string>> {
  idTables ??= rows<{ t: string }>(tx, sql`SELECT table_name AS t FROM information_schema.columns
    WHERE table_schema = DATABASE() AND column_name = 'id'`).then((r) => new Set(r.map((x) => x.t)));
  return idTables;
}

export function createRunner(deps: ModuleDeps) {
  const { db } = deps;
  const now = () => deps.clock.now();

  /** Lock the run row and check the fence. Throws LeaseLost if the caller no longer owns the run. */
  async function lockFenced(tx: Tx, fence: Fence): Promise<RunRow> {
    const [run] = await tx.select().from(factoryResetRuns).where(eq(factoryResetRuns.id, fence.runId)).for("update");
    if (!run || run.state !== "running" || run.activeSlot !== 1 || run.fencingToken !== fence.token || run.leaseOwner !== fence.owner) {
      throw new LeaseLost();
    }
    return run;
  }

  /** Check-only fence for other modules' entry points (FOR SHARE, no write). */
  async function checkFence(tx: Tx, fence: Fence): Promise<void> {
    const [run] = await tx.select({
      state: factoryResetRuns.state, token: factoryResetRuns.fencingToken, owner: factoryResetRuns.leaseOwner,
    }).from(factoryResetRuns).where(eq(factoryResetRuns.id, fence.runId)).for("share");
    if (!run || run.state !== "running" || run.token !== fence.token || run.owner !== fence.owner) throw new LeaseLost();
  }

  /** One fenced unit: lock, act, write progress and extend the lease, all in one transaction. */
  async function unit<T>(fence: Fence, work: (tx: Tx, run: RunRow, progress: Progress) => Promise<T>): Promise<T> {
    return db.transaction(async (tx) => {
      const run = await lockFenced(tx, fence);
      const progress = parseProgress(run.countsJson);
      progress.startedWallMs ??= Date.now();
      const result = await work(tx, run, progress);
      const t = now();
      await tx.update(factoryResetRuns).set({
        countsJson: JSON.stringify(progress), notRemovedJson: JSON.stringify(progress.notRemoved),
        leaseExpiresAt: new Date(t.getTime() + LEASE_MS), version: run.version + 1, updatedAt: t,
      }).where(eq(factoryResetRuns.id, run.id));
      return result;
    });
  }

  const optionsOf = (run: Pick<RunRow, "optionsJson">): ResetOptions => {
    try { return JSON.parse(run.optionsJson) as ResetOptions; } catch { return { staff: false, backups: false, configuration: false }; }
  };

  /* ------------------------------------------------------------------------------------------------ objects */

  /**
   * Delete objects whose owner rows are committed as gone. Idempotent: a missing object is already gone. N-s: the
   * keys are classified here, after the owner rows' transaction committed (no storage call inside a unit): a key that a
   * kept row still names is kept (L-N), an invalid key or a missing object is counted, the rest are deleted.
   */
  async function drainPendingObjects(fence: Fence): Promise<void> {
    const [run] = await db.select({ countsJson: factoryResetRuns.countsJson, optionsJson: factoryResetRuns.optionsJson })
      .from(factoryResetRuns).where(eq(factoryResetRuns.id, fence.runId));
    const pending = run ? parseProgress(run.countsJson).pendingObjects : [];
    if (pending.length === 0) return;
    const options = optionsOf(run!);
    let removed = 0;
    const notRemoved: Partial<Record<NotRemovedReason, number>> = {};
    const count = (reason: NotRemovedReason) => { notRemoved[reason] = (notRemoved[reason] ?? 0) + 1; };
    const failed: string[] = [];
    for (const key of pending) {
      // L-N: a key that a kept row still references is never deleted, even when a removed row also named it.
      if (await isKeptKey(key, options)) { count("still_referenced"); continue; }
      let present: boolean;
      try {
        present = (await deps.storage.stat(key)) !== null;
      } catch (error) {
        count(error instanceof DomainError && error.reasonCode === "INVALID_OBJECT_KEY" ? "invalid_key" : "object_missing");
        continue;
      }
      if (!present) { count("object_missing"); continue; }
      try { await deps.storage.delete(key); removed += 1; } catch { failed.push(key); }
    }
    await unit(fence, async (_tx, _run, progress) => {
      progress.pendingObjects = progress.pendingObjects.filter((k) => !pending.includes(k) || failed.includes(k));
      progress.objectsRemoved += removed;
      for (const [reason, n] of Object.entries(notRemoved) as [NotRemovedReason, number][]) {
        progress.notRemoved[reason] = (progress.notRemoved[reason] ?? 0) + n;
      }
    });
    if (failed.length > 0) throw new DomainError("UNAVAILABLE", "OBJECT_DELETE_FAILED", "Some files could not be deleted; continue to retry.");
  }

  /** The keys of rows about to be deleted become pending deletions (classified after commit, N-s). */
  function collectKeys(progress: Progress, keys: (string | null)[]): void {
    for (const key of keys) {
      if (key === null || key === "") continue;
      if (!progress.pendingObjects.includes(key)) progress.pendingObjects.push(key);
    }
  }

  /* ------------------------------------------------------------------------------------------- table stages */

  /** `configuration`: option iii also removes kept administrators' policy rows (they reference policy versions). */
  function predicateFor(table: string, options: ResetOptions, configuration = false): SQL {
    const entry = TABLE_MANIFEST[table];
    if (!entry) throw new Error(`FACTORY_RESET_TABLE_UNDECLARED:${table}`);
    if (table === "platform_settings") {
      const keys = resettableSettingKeys();
      return keys.length === 0 ? sql`FALSE` : sql`setting_key IN (${sql.join(keys.map((k) => sql`${k}`), sql`, `)})`;
    }
    if (configuration && CONFIGURATION_PREREQUISITES.includes(table)) return sql`TRUE`;
    switch (entry.class) {
      case "REMOVE": case "CONFIG": return sql`TRUE`;
      case "REMOVE_OWNED": return ownedByRemoved(table, removedRoles(options));
      default: throw new Error(`FACTORY_RESET_TABLE_NOT_DELETABLE:${table}`);
    }
  }

  /** One batch of one table. Returns true when the table is finished. */
  async function tableBatch(fence: Fence, table: string, configuration = false): Promise<boolean> {
    return unit(fence, async (tx, run, progress) => {
      const options = optionsOf(run);
      if (!(table in progress.watermarks)) {
        const withId = (await tablesWithId(tx)).has(table);
        progress.watermarks[table] = withId
          ? Number((await rows<{ n: unknown }>(tx, sql`SELECT COALESCE(MAX(id), 0) AS n FROM ${sql.identifier(table)}`))[0]?.n ?? 0)
          : null;
      }
      const where = predicateFor(table, options, configuration);
      const keyColumns = OBJECT_KEY_COLUMNS[table];
      let n: number;
      if (keyColumns) {
        const cols = sql.join(keyColumns.map((c) => sql.identifier(c)), sql`, `);
        const batch = await rows<Record<string, unknown>>(tx, sql`SELECT id, ${cols} FROM ${sql.identifier(table)}
          WHERE ${where} ORDER BY id LIMIT ${OBJECT_BATCH} FOR UPDATE`);
        collectKeys(progress, batch.flatMap((r) => keyColumns.map((c) => (typeof r[c] === "string" ? r[c] : null))));
        n = batch.length === 0 ? 0 : affected(await tx.execute(sql`DELETE FROM ${sql.identifier(table)}
          WHERE id IN (${sql.join(batch.map((r) => sql`${Number(r.id)}`), sql`, `)})`));
        add(progress, categoryOf(table), n);
        if (batch.length < OBJECT_BATCH) progress.done.push(table);
        return batch.length < OBJECT_BATCH;
      }
      if (configuration && table === "platform_settings" && !progress.mailSettingsCleared) {
        // Q25-12 (LD-25-19): decide inside this same transaction, before deleting, whether any resettable mail setting
        // is actually present; carry the fact in progress in case platform_settings ever spans more than one batch.
        const mailKeys = resettableMailSettingKeys();
        if (mailKeys.length > 0) {
          const found = await rows<{ n: unknown }>(tx, sql`SELECT COUNT(*) AS n FROM platform_settings
            WHERE setting_key IN (${sql.join(mailKeys.map((k) => sql`${k}`), sql`, `)})
              AND (kind <> 'secret' OR secret_enc IS NOT NULL)`);
          if (Number(found[0]?.n ?? 0) > 0) progress.mailSettingsCleared = true;
        }
      }
      n = affected(await tx.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE ${where} LIMIT ${DELETE_BATCH}`));
      add(progress, categoryOf(table), n);
      if (n < DELETE_BATCH) {
        progress.done.push(table);
        if (configuration && table === "platform_settings" && progress.mailSettingsCleared) {
          // Q25-12 (LD-25-19): emit MAIL_SETTINGS_RESET and switch NOTICES_QUEUED_MAIL_READY -> NOTICES_QUEUED
          // only once platform_settings finishes AND mail settings were actually present and removed in this run.
          progress.notices = [...new Set([
            ...progress.notices.map((line) => (line === NOTICES_QUEUED_MAIL_READY ? NOTICES_QUEUED : line)),
            MAIL_SETTINGS_RESET,
          ])];
        }
      }
      return n < DELETE_BATCH;
    });
  }

  /* -------------------------------------------------------------------------------------- special stages */

  async function revokeSessionsBatch(fence: Fence): Promise<boolean> {
    return unit(fence, async (tx, _run, progress) => {
      const live = await rows<{ userId: number }>(tx, sql`SELECT DISTINCT user_id AS userId FROM user_sessions
        WHERE revoked_at IS NULL AND public_id <> ${fence.keepSessionId} ORDER BY user_id LIMIT ${ACCOUNT_BATCH}`);
      for (const { userId } of live) {
        progress.sessionsRevoked += await deps.services.identity.sessions.revokeAllForUser(Number(userId), {
          exceptSessionId: fence.keepSessionId, reason: "factory_reset", tx,
        });
      }
      return live.length < ACCOUNT_BATCH;
    });
  }

  async function externalReport(fence: Fence): Promise<boolean> {
    return unit(fence, async (tx, _run, progress) => {
      const count = async (q: SQL) => Number((await rows<{ n: unknown }>(tx, q))[0]?.n ?? 0);
      progress.external = [
        { label: "Copies of files in connected storage (SharePoint, Google Drive and others) stay there; only the portal's records of them are removed.",
          count: await count(sql`SELECT (SELECT COUNT(*) FROM storage_file_copies) + (SELECT COUNT(*) FROM storage_managed_file_copies)
            + (SELECT COUNT(*) FROM sharepoint_order_sync) AS n`) },
        { label: "Off-site backup copies stay in your storage account.", count: await count(sql`SELECT COUNT(*) AS n FROM backup_remote_copies`) },
        { label: "Payments, invoices and receipts held by your payment provider are not changed.", count: null },
        { label: "Events already sent to your SIEM or syslog server stay there.", count: null },
      ];
      return true;
    });
  }

  async function customerIdsBatch(fence: Fence): Promise<boolean> {
    const finishedCustomers = await unit(fence, async (tx, _run, progress) => {
      if (progress.done.includes("customer_refs")) return true;
      const batch = await rows<{ id: number }>(tx, sql`SELECT id FROM users WHERE role = 'customer' AND id > ${progress.cursor}
        ORDER BY id LIMIT ${ACCOUNT_BATCH}`);
      for (const { id } of batch) {
        const erased = await deps.services.identity.eraseCustomerRefsInTx(tx, Number(id));
        add(progress, "customer_ids_erased", erased.reservations + erased.current);
        progress.cursor = Number(id);
      }
      if (batch.length < ACCOUNT_BATCH) { progress.done.push("customer_refs"); progress.cursor = 0; return true; }
      return false;
    });
    if (!finishedCustomers) return false;
    return tableBatch(fence, "customer_ref_history");
  }

  /**
   * One unit per transaction (N-s): the current account's next owned table loses at most `accountDeleteBatch` rows;
   * the account row is closed (tombstone, or deleted) only once every owned table of it is empty. The account and the
   * owned tables already emptied are kept in progress, so an interrupted run resumes the same account.
   */
  async function accountsBatch(fence: Fence): Promise<boolean> {
    const ownedTables = STAGE_TABLES.accounts.filter((t) => t !== "users");
    for (let i = 0; i < RUNNER_LIMITS.accountUnits; i += 1) {
      const more = await unit(fence, async (tx, run, progress) => {
        const roles = removedRoles(optionsOf(run));
        const roleIn = sql`${users.role} IN (${sql.join(roles.map((r) => sql`${r}`), sql`, `)})`;
        const [account] = progress.account
          ? await tx.select().from(users).where(and(eq(users.id, progress.account.userId), roleIn)).limit(1).for("update")
          : await tx.select().from(users).where(and(sql`${users.id} > ${progress.cursor}`, roleIn)).orderBy(users.id).limit(1).for("update");
        if (!account) {
          if (progress.account) { progress.cursor = progress.account.userId; progress.account = null; return true; }
          progress.cursor = 0;
          return false;
        }
        if (account.id === run.actorUserId || account.role === "admin") throw new Error("FACTORY_RESET_ADMIN_IN_REMOVED_SET");
        const current = progress.account?.userId === account.id ? progress.account : { userId: account.id, done: [] as string[] };
        progress.account = current;
        const table = ownedTables.find((t) => !current.done.includes(t));
        if (table) {
          const owner = ownerPredicate(table, account.id, account.publicId);
          const limit = Math.max(1, RUNNER_LIMITS.accountDeleteBatch);
          const n = affected(await tx.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE ${owner} LIMIT ${limit}`));
          add(progress, categoryOf(table), n);
          if (n < limit) current.done.push(table);
          return true;
        }
        const t = now();
        const tombstone = {
          ...factoryResetTombstoneColumns(deps.crypto, account.publicId, t),
          version: account.version + 1,
        };
        if (account.role === "customer") {
          await tx.update(users).set(tombstone).where(eq(users.id, account.id));
          if (account.purgedAt === null) add(progress, "customers", 1);
        } else {
          try {
            await tx.transaction(async (savepoint) => { await savepoint.delete(users).where(eq(users.id, account.id)); });
            add(progress, "staff", 1);
          } catch (error) {
            if (errnoOf(error) !== MYSQL_ROW_IS_REFERENCED) throw error;
            // B1 / D5.9: a kept row references this account (no action edge): erase it in place instead.
            await tx.update(users).set(tombstone).where(eq(users.id, account.id));
            add(progress, "staff_erased_in_place", 1);
          }
        }
        progress.cursor = account.id;
        progress.account = null;
        return true;
      });
      if (!more) return true;
    }
    return false;
  }

  function ownerPredicate(table: string, userId: number, userPublicId: string): SQL {
    switch (table) {
      case "api_keys": return sql`created_by_user_id = ${userId}`;
      case "platform_consent_records": return sql`user_public_id = ${userPublicId}`;
      case "policy_accepted_copies": return sql`acceptance_id IN (SELECT p.id FROM policy_acceptances p WHERE p.user_id = ${userId})`;
      default: return sql`user_id = ${userId}`;
    }
  }

  /**
   * N-25ad: a Docker installation keeps no backups. Preview and confirm refuse the option there, but a run row carried
   * by a restored database or confirmed before RP_INSTALL_KIND changed may still ask for it. The stage then completes
   * without touching anything (removed 0) and says so; it never throws, so a running reset is not stranded.
   */
  const backupsSkipped = (run: Pick<RunRow, "optionsJson">): boolean =>
    optionsOf(run).backups && deps.config.installKind === "docker";

  async function backupsBatch(fence: Fence, run: RunRow): Promise<boolean> {
    if (!optionsOf(run).backups) return true;
    if (backupsSkipped(run)) {
      await unit(fence, async (_tx, _run, progress) => {
        add(progress, "backups", 0);
        progress.notices = [...new Set([...progress.notices, BACKUPS_SKIPPED_DOCKER])];
      });
      return true;
    }
    let result: { removed: number; done: boolean };
    try {
      result = await deps.services.backup.factoryReset.deleteLocalArchives({
        runPublicId: fence.runPublicId, stage: "backups", assertFence: (tx) => checkFence(tx, fence),
      });
    } catch (error) {
      // L-25af: a partial failure purged the others first; count them before the step fails, so the run view and the
      // abandoned audit can say "partly_deleted" instead of "kept".
      const removed = error instanceof DomainError && error.reasonCode === "BACKUP_DELETE_PARTIAL"
        ? Number(error.details?.removed ?? 0) : 0;
      if (Number.isSafeInteger(removed) && removed > 0) await unit(fence, async (_tx, _run, progress) => { add(progress, "backups", removed); });
      throw error;
    }
    const removedNow = result.removed;
    await unit(fence, async (_tx, _run, progress) => { add(progress, "backups", removedNow); });
    return result.done;
  }

  /**
   * Q25-13 (LD-25-18) + N-25ck (LD-25-22): delete a coupled small configuration family in ONE fenced transaction
   * (strictly child-first, without joining to parent tables so pre-existing orphans are also removed).
   * Defence in depth: re-check the group's total row count before any DELETE; if it exceeds the ceiling, delete 0 rows,
   * log safe counts only, and fail closed with CONFIGURATION_GROUP_TOO_LARGE.
   */
  async function atomicTablesBatch(fence: Fence, group: ConfigurationAtomicGroup): Promise<void> {
    await unit(fence, async (tx, run, progress) => {
      const options = optionsOf(run);
      const pendingTables = group.tables.filter((table) => !progress.done.includes(table));
      if (pendingTables.length === 0) return;
      const limit = Math.max(0, Math.floor(RUNNER_LIMITS.atomicGroupMaxRows));
      let totalRows = 0;
      for (const table of pendingTables) {
        totalRows += Number((await rows<{ n: unknown }>(tx, sql`SELECT COUNT(*) AS n FROM ${sql.identifier(table)}`))[0]?.n ?? 0);
      }
      if (totalRows > limit) {
        const earlierErased = Object.entries(progress.removed).some(([k, v]) => k !== "removed_sessions" && Number.isFinite(v) && v > 0)
          || progress.objectsRemoved > 0;
        deps.logger.warn("factory reset configuration group exceeds safe step limit", {
          runPublicId: fence.runPublicId,
          reasonCode: "CONFIGURATION_GROUP_TOO_LARGE",
          rowCount: totalRows,
          limit,
        });
        throw new DomainError(
          "CONFLICT",
          "CONFIGURATION_GROUP_TOO_LARGE",
          earlierErased
            ? `There are ${totalRows} ${group.label} records, more than the ${limit} a reset can erase in one safe step, so nothing in that group was erased. `
              + `Earlier steps of this reset already erased data. Abandon this reset, reduce the number of ${group.label}, then preview again.`
            : `There are ${totalRows} ${group.label} records, more than the ${limit} a reset can erase in one safe step, so nothing in that group was erased and earlier steps erased no records. `
              + `Abandon this reset, reduce the number of ${group.label}, then preview again.`,
          { group: group.label, rowCount: totalRows, limit },
        );
      }
      const idSet = await tablesWithId(tx);
      for (const table of pendingTables) {
        if (!(table in progress.watermarks)) {
          progress.watermarks[table] = idSet.has(table)
            ? Number((await rows<{ n: unknown }>(tx, sql`SELECT COALESCE(MAX(id), 0) AS n FROM ${sql.identifier(table)}`))[0]?.n ?? 0)
            : null;
        }
        const where = predicateFor(table, options, true);
        const n = affected(await tx.execute(sql`DELETE FROM ${sql.identifier(table)} WHERE ${where}`));
        add(progress, categoryOf(table), n);
        progress.done.push(table);
      }
    });
  }

  async function configurationBatch(fence: Fence, run: RunRow): Promise<boolean> {
    if (!optionsOf(run).configuration) return true;
    const progress = parseProgress(run.countsJson);
    const next = [...CONFIGURATION_PREREQUISITES, ...STAGE_TABLES.configuration].find((t) => !progress.done.includes(t));
    if (next) {
      const group = CONFIGURATION_ATOMIC_GROUP_SPECS.find((g) => g.tables.includes(next));
      if (group) await atomicTablesBatch(fence, group);
      else await tableBatch(fence, next, true);
      return false;
    }
    return reseed(fence);
  }

  /** Shipped defaults that the release seeds in code (not migrations), re-seeded by the same code. */
  async function reseed(fence: Fence): Promise<boolean> {
    await deps.services.cart.ensureDefaultUpsellOffers();
    await unit(fence, async (_tx, _run, progress) => {
      // N-25cj: only tell the administrator to set up mail delivery again when mail settings were actually cleared.
      const notice = progress.mailSettingsCleared ? CONFIGURATION_RESET_MAIL_NOTICE : CONFIGURATION_RESET_NOTICE;
      progress.notices = [...new Set([...progress.notices, notice])];
    });
    return true;
  }

  /** Objects left by a crash between an owner row and its object, and objects with no owner row. */
  async function sweepBatch(fence: Fence, run: RunRow): Promise<boolean> {
    const local = deps.storage as Partial<LocalObjectStorage>;
    if (!local.sweepNamespace) return true; // non-local storage adapters (tests' memory store): nothing to sweep
    const options = optionsOf(run);
    const progress = parseProgress(run.countsJson);
    for (const owner of OBJECT_OWNERS) {
      if (owner.fate === "kept" || (owner.fate === "configuration" && !options.configuration)) {
        for (const table of owner.ownerTables) if (!KEPT_KEY_QUERIES[table]) throw new Error(`OBJECT_OWNER_UNDECLARED:${table}`);
      }
    }
    // N-v: an object written from five minutes before the run's first unit onwards is kept: an administrator's upload
    // (a kept knowledge attachment or branding image) may not have committed its row yet.
    const modifiedBefore = new Date((progress.startedWallMs ?? Date.now()) - SWEEP_MTIME_MARGIN_MS);
    for (const name of NAMESPACES) {
      if (name === "backups" || progress.done.includes(`sweep:${name}`)) continue;
      const after = progress.sweep[name]?.last ?? undefined;
      const result = await local.sweepNamespace(name, (key) => isKeptKey(key, options), { limit: 500, after, modifiedBefore });
      await unit(fence, async (_tx, _run, p) => {
        const s = p.sweep[name] ?? { removed: 0, kept: 0, refused: 0 };
        p.sweep[name] = {
          removed: s.removed + result.removed, kept: s.kept + result.kept, refused: s.refused + result.refused, last: result.last ?? s.last ?? null,
        };
        p.objectsRemoved += result.removed;
        if (!result.more) p.done.push(`sweep:${name}`);
      });
      return false;
    }
    return true;
  }

  const KEPT_KEY_QUERIES: Readonly<Record<string, (key: string) => SQL>> = {
    audit_exports: (key) => sql`SELECT 1 AS n FROM audit_exports WHERE object_key = ${key} LIMIT 1`,
    knowledge_article_attachments: (key) => sql`SELECT 1 AS n FROM knowledge_article_attachments WHERE storage_key = ${key} LIMIT 1`,
    platform_presentation_images: (key) => sql`SELECT 1 AS n FROM platform_presentation_images WHERE storage_key = ${key} LIMIT 1`,
  };

  async function isKeptKey(key: string, options: ResetOptions): Promise<boolean> {
    const tables = OBJECT_OWNERS.filter((o) => o.fate === "kept" || (o.fate === "configuration" && !options.configuration))
      .flatMap((o) => o.ownerTables);
    for (const table of new Set(tables)) {
      if ((await rows(db, KEPT_KEY_QUERIES[table]!(key))).length > 0) return true;
    }
    return false;
  }

  /* ---------------------------------------------------------------------------------------------- verify */

  async function verify(fence: Fence, run: RunRow): Promise<boolean> {
    const options = optionsOf(run);
    const progress = parseProgress(run.countsJson);
    const failures: string[] = [];
    for (const stage of TABLE_STAGES) {
      if (stage === "backups" || (stage === "configuration" && !options.configuration)) continue;
      for (const table of STAGE_TABLES[stage]) {
        if (table === "users") continue;
        if (table === "http_rate_limit_counters") continue; // written by every request, including this one
        const mark = progress.watermarks[table];
        const where = predicateFor(table, options, stage === "configuration");
        const bounded = mark === undefined || mark === null ? where : sql`(${where}) AND id <= ${mark}`;
        if ((await rows(db, sql`SELECT 1 AS n FROM ${sql.identifier(table)} WHERE ${bounded} LIMIT 1`)).length > 0) failures.push(table);
      }
    }
    const roles = removedRoles(options);
    const liveRemoved = await rows(db, sql`SELECT 1 AS n FROM users WHERE role IN (${sql.join(roles.map((r) => sql`${r}`), sql`, `)})
      AND ${notFactoryResetTombstone()} LIMIT 1`);
    if (liveRemoved.length > 0) failures.push("users");
    const chain = await deps.services.auditCenter.verifyChain().catch(() => null);
    if (!chain?.ok) failures.push("AUDIT_CHAIN");
    const health = await deps.services.assurance.breakGlassHealth();
    if (health.localMfaAdministrators < 1) failures.push("LOCKOUT_RISK");
    await unit(fence, async (_tx, _run, p) => { p.verify = { ok: failures.length === 0, failures }; });
    if (failures.length > 0) {
      throw new DomainError("CONFLICT", failures.includes("LOCKOUT_RISK") ? "LOCKOUT_RISK" : "VERIFY_FAILED",
        "The reset could not confirm that everything was removed. Continue to retry; nothing kept was changed.");
    }
    return true;
  }

  /* ---------------------------------------------------------------------------------------------- stages */

  async function stageBatch(fence: Fence, run: RunRow, stage: FactoryResetStage): Promise<boolean> {
    switch (stage) {
      case "revoke_sessions": return revokeSessionsBatch(fence);
      case "external_records_report": return externalReport(fence);
      case "customer_ids": return customerIdsBatch(fence);
      case "accounts": return accountsBatch(fence);
      case "backups": return backupsBatch(fence, run);
      case "configuration": return configurationBatch(fence, run);
      case "objects_sweep": return sweepBatch(fence, run);
      case "verify": return verify(fence, run);
      case "report": return true;
      default: {
        const tables = STAGE_TABLES[stage as TableStage];
        const progress = parseProgress(run.countsJson);
        const next = tables.find((t) => !progress.done.includes(t));
        if (!next) return true;
        await tableBatch(fence, next);
        return false;
      }
    }
  }

  /**
   * N-r (lead's ruling): no stage that deletes starts unless every audit event up to it is sealed into the local chain
   * and, for every enabled SIEM destination, spooled. Checked at the start of the stage (not only at the end of the
   * previous one, whose close has already committed the next stage). The seal is retried a bounded number of times;
   * a failure fails the run continuably (gate held) with AUDIT_SEAL_INCOMPLETE or SIEM_SPOOL_INCOMPLETE. The only way
   * past a failing destination is to disable it, which is an audited change. There is no bypass.
   * `platform.factory_reset.started` and the first two stages' events are covered by the first check (stage index
   * EVIDENCE_FROM_STAGE): stages 0 and 1 delete nothing (sessions are revoked in place; the external report reads).
   */
  async function ensureEvidence(fence: Fence, run: RunRow): Promise<void> {
    const progress = parseProgress(run.countsJson);
    if (run.stageIndex < EVIDENCE_FROM_STAGE || progress.sealedThroughStageIndex >= run.stageIndex) return;
    const [mark] = await rows<{ id: unknown }>(db, sql`SELECT COALESCE(MAX(id), 0) AS id FROM audit_events`);
    const markId = Number(mark?.id ?? 0);
    const sealedUpToMark = async () => markId === 0
      || (await rows(db, sql`SELECT 1 AS n FROM audit_chain WHERE event_row_id = ${markId} LIMIT 1`)).length > 0;
    const sealStarted = now().getTime();
    let sealed: { headSeq: number } | null = null;
    for (let attempt = 0; attempt < SEAL_ATTEMPTS && !sealed; attempt += 1) {
      if (attempt > 0 && now().getTime() - sealStarted >= SEAL_RETRY_BUDGET_MS) break;
      // L-25bv / L-25cd: verify the fence and renew the lease before EVERY attempt (including the first) so each attempt
      // starts with a full LEASE_MS. Re-throw LeaseLost; log safe metadata only (never message/SQL) and turn any other DB
      // error (e.g. a lock-wait timeout behind a long abandon transaction) into AUDIT_SEAL_INCOMPLETE.
      try {
        await unit(fence, async () => {});
      } catch (error) {
        if (error instanceof LeaseLost) throw error;
        deps.logger.warn("factory reset lease renewal failed", {
          runPublicId: fence.runPublicId,
          ...safeErrorMeta(error),
        });
        break;
      }
      // N-25cb: bound the seal step's InnoDB lock wait strictly below LEASE_MS so it can never wait unboundedly.
      const result = await deps.services.auditCenter
        .sealPending({ lockWaitTimeoutSec: RUNNER_LIMITS.sealLockWaitTimeoutSec })
        .catch((error: unknown) => {
          deps.logger.warn("factory reset audit seal failed", {
            runPublicId: fence.runPublicId,
            reasonCode: errnoOf(error) === MYSQL_LOCK_WAIT_TIMEOUT ? "AUDIT_SEAL_LOCK_TIMEOUT" : "AUDIT_SEAL_FAILED",
            ...safeErrorMeta(error),
          });
          return null;
        });
      if (result && await sealedUpToMark()) sealed = result;
    }
    if (!sealed) {
      throw new DomainError("UNAVAILABLE", "AUDIT_SEAL_INCOMPLETE",
        "The audit log could not be sealed, so the next stage did not start. Continue to try again.");
    }
    let spool: Progress["spool"] = progress.spool;
    if ((await enabledSiemDestinations(db)).length > 0) {
      const result = await deps.services.siem.spoolNow({ upToSeq: sealed.headSeq }).catch(() => null);
      if (result) spool = result.destinations.map((d) => ({ destinationPublicId: d.publicId, state: d.state, spooled: d.spooled }));
      // L-25m: every destination enabled now must be in the result and spooled; one missing from it (enabled in
      // between, skipped or filtered) counts as incomplete. Read after the spool call so a late enable is caught.
      const enabledNow = await enabledSiemDestinations(db);
      const spooled = new Set(result?.destinations.filter((d) => d.state === "spooled").map((d) => d.publicId) ?? []);
      const incomplete = !result || result.destinations.some((d) => d.state !== "disabled" && d.state !== "spooled")
        || enabledNow.some((d) => !spooled.has(d.publicId));
      if (result) await unit(fence, async (_tx, _run, p) => { p.spool = spool; });
      if (incomplete) {
        throw new DomainError("UNAVAILABLE", "SIEM_SPOOL_INCOMPLETE", SIEM_SPOOL_INCOMPLETE_TEXT);
      }
    }
    await unit(fence, async (_tx, _run, p) => { p.sealedThroughStageIndex = run.stageIndex; });
  }

  /** Close the stage under the fence: audit it, move to the next one (or finish the run). */
  async function completeStage(fence: Fence, stage: FactoryResetStage): Promise<"next" | "completed"> {
    const index = FACTORY_RESET_STAGES.indexOf(stage);
    const nextStage = FACTORY_RESET_STAGES[index + 1] ?? null;
    if (stage === "jobs_and_mail") await queueFinishedNotices(fence);
    const outcome = await db.transaction(async (tx) => {
      const run = await lockFenced(tx, fence);
      if (run.stage !== stage) return "next" as const; // already closed by this fence (retried call)
      const progress = parseProgress(run.countsJson);
      const counts = { ...progress.removed, ...notRemovedCounts(progress) };
      const event = { actor: { userId: run.actorUserId, role: "admin" as const }, resource: { type: "factory_reset_run", publicId: run.publicId },
        correlationId: run.correlationId ?? undefined };
      await recordChunkedCountAudit(deps.audit.record, {
        category: "system", eventName: "platform.factory_reset.stage_completed", action: "transition", outcome: "completed",
        ...event, attributes: { stage },
        ...(stage === "backups" && backupsSkipped(run) ? { reasonCode: BACKUPS_SKIPPED_REASON } : {}),
      }, stageDelta(progress), tx);
      progress.done = [];
      progress.cursor = 0;
      progress.stageBase = { ...progress.removed };
      const t = now();
      const base = { countsJson: JSON.stringify(progress), notRemovedJson: JSON.stringify(progress.notRemoved), version: run.version + 1, updatedAt: t };
      if (nextStage === null) {
        await tx.update(factoryResetRuns).set({
          ...base, state: "completed", activeSlot: null, finishedAt: t, leaseExpiresAt: null, lastReasonCode: null,
        }).where(eq(factoryResetRuns.id, run.id));
        await recordChunkedCountAudit(deps.audit.record, {
          category: "system", eventName: "platform.factory_reset.completed", action: "transition", outcome: "completed",
          severity: "WARN", ...event,
          attributes: { ...optionAttributes(optionsOf(run)), backups_outcome: backupsOutcomeOf(optionsOf(run), deps.config.installKind, true) },
        }, counts, tx);
        return "completed" as const;
      }
      await tx.update(factoryResetRuns).set({
        ...base, stage: nextStage, stageIndex: index + 1, lastReasonCode: null, leaseExpiresAt: new Date(t.getTime() + LEASE_MS),
      }).where(eq(factoryResetRuns.id, run.id));
      return "next" as const;
    });
    if (outcome === "completed") {
      // N-r (iv): the run is complete, nothing is left to delete; a failed final seal is reported, not swallowed.
      const sealed = await deps.services.auditCenter
        .sealPending({ lockWaitTimeoutSec: RUNNER_LIMITS.sealLockWaitTimeoutSec })
        .catch((error: unknown) => {
          deps.logger.warn("factory reset final audit seal failed", {
            runPublicId: fence.runPublicId,
            reasonCode: errnoOf(error) === MYSQL_LOCK_WAIT_TIMEOUT ? "AUDIT_SEAL_LOCK_TIMEOUT" : "AUDIT_SEAL_FAILED",
            ...safeErrorMeta(error),
          });
          return null;
        });
      if (!sealed) {
        await db.transaction(async (tx) => {
          const [row] = await tx.select({ countsJson: factoryResetRuns.countsJson }).from(factoryResetRuns)
            .where(eq(factoryResetRuns.id, fence.runId)).for("update");
          if (!row) return;
          const progress = parseProgress(row.countsJson);
          progress.notices = [...new Set([...progress.notices, FINAL_SEAL_PENDING])];
          await tx.update(factoryResetRuns).set({ countsJson: JSON.stringify(progress) }).where(eq(factoryResetRuns.id, fence.runId));
        });
      }
    }
    return outcome;
  }

  async function queueFinishedNotices(fence: Fence): Promise<void> {
    const recipients = await noticeRecipients(db);
    // N-25bz: read outside unit() — if mail settings change concurrently, the notice wording reflects the route seen
    // here while notices still sit safely in mail_outbox for 72 h.
    const mailConfigured = await deps.services.jobAdmin.hasSecurityMailRoute();
    await unit(fence, async (tx, run, progress) => {
      // N-t: the outbox is not delivered while worker maintenance is on; the notice waits at the mail maximum (72 h).
      const expiresAt = new Date(now().getTime() + NOTICE_TTL_MS);
      for (const r of recipients) {
        await deps.mailer.enqueue({
          template: FINISHED_TEMPLATE, to: { userId: r.id }, vars: { host: hostOf(deps.config.canonicalOrigin) },
          idempotencyKey: `factory-reset:${run.publicId}:finished:${r.publicId}`, expiresAt,
        }, tx);
      }
      // Q25-8 / Q25-12: reflect actual mail route status here; MAIL_SETTINGS_RESET and the switch to NOTICES_QUEUED
      // are recorded only if/when the configuration stage's platform_settings unit actually commits.
      const notices = [mailConfigured ? NOTICES_QUEUED_MAIL_READY : NOTICES_QUEUED];
      // N-25t + L-25bc + Q25-11: derive the backups notice from the recorded outcome (never the requested option alone).
      const backupsOutcome = backupsOutcomeForRun(run, "completed", deps.config.installKind);
      notices.push(backupsOutcomeNotice(backupsOutcome, deps.config.installKind, {
        requestedDelete: optionsOf(run).backups,
        removedBackups: progress.removed.removed_backups ?? 0,
        dataErased: true,
      }));
      progress.notices = [...new Set([...progress.notices, ...notices])];
    });
  }

  /**
   * One bounded step: units until the budget is spent or the run completes. Returns the outcome; an error inside a
   * unit leaves the committed units in place and the run `running` (paused once the lease lapses).
   */
  async function step(fence: Fence, budgetMs = RUNNER_LIMITS.stepBudgetMs): Promise<"running" | "completed"> {
    const started = Date.now();
    for (;;) {
      await drainPendingObjects(fence);
      const [run] = await db.select().from(factoryResetRuns).where(eq(factoryResetRuns.id, fence.runId)).limit(1);
      if (!run || run.state !== "running" || run.fencingToken !== fence.token || run.leaseOwner !== fence.owner) throw new LeaseLost();
      const stage = run.stage ?? FACTORY_RESET_STAGES[0];
      await ensureEvidence(fence, run);
      const finished = await stageBatch(fence, run, stage);
      if (finished) {
        await drainPendingObjects(fence);
        if ((await completeStage(fence, stage)) === "completed") return "completed";
      }
      if (Date.now() - started >= budgetMs) return "running";
    }
  }

  return { step, checkFence, lockFenced };
}

const optionAttributes = (options: ResetOptions) => ({
  option_staff: options.staff, option_backups: options.backups, option_configuration: options.configuration,
});

/**
 * D12: what the backups option actually does on this installation, never the stored request alone. One closed set
 * (shared/factoryResetOutcomes.ts) for the run view (`effectiveOptions.backups`) and the completed and abandoned
 * audits (`backups_outcome`).
 */
export { BACKUPS_OUTCOMES, type BackupsOutcome };
export function backupsOutcomeOf(options: Pick<ResetOptions, "backups">, installKind: string, backupsStageDone: boolean): BackupsOutcome {
  if (!options.backups) return "kept";
  if (installKind === "docker") return "skipped_docker";
  return backupsStageDone ? "deleted" : "to_delete";
}

/**
 * LD-25-4 + L-25af: the outcome of a run as it stands. `to_delete` only while a stage can still run; a run that can no
 * longer run before its backups stage completed reports `partly_deleted` when that stage removed any archive (one
 * call deletes at most 50, and a partial failure stops the run after the others were purged), else `kept`.
 */
export function runBackupsOutcome(
  options: Pick<ResetOptions, "backups">, installKind: string,
  run: { backupsStageDone: boolean; mayStillRun: boolean; removedBackups: number },
): BackupsOutcome {
  const outcome = backupsOutcomeOf(options, installKind, run.backupsStageDone);
  if (outcome !== "to_delete" || run.mayStillRun) return outcome;
  return run.removedBackups > 0 ? "partly_deleted" : "kept";
}

/**
 * The outcome of one run row in a given (derived) state: the run view, the administrator's abandon and the host
 * release all use this, so they report the same closed value.
 */
export function backupsOutcomeForRun(
  run: Pick<RunRow, "optionsJson" | "startedAt" | "stageIndex" | "countsJson">, state: string, installKind: string,
): BackupsOutcome {
  let options: Pick<ResetOptions, "backups"> = { backups: false };
  try { options = { backups: (JSON.parse(run.optionsJson) as Partial<ResetOptions>).backups === true }; } catch { /* stored request unreadable: off */ }
  const backupsStageDone = run.startedAt !== null
    && (state === "completed" || run.stageIndex > FACTORY_RESET_STAGES.indexOf("backups"));
  const mayStillRun = state === "scheduled"
    || (run.startedAt !== null && (state === "running" || state === "paused" || state === "failed"));
  const removedBackups = parseProgress(run.countsJson).removed.removed_backups ?? 0;
  return runBackupsOutcome(options, installKind, { backupsStageDone, mayStillRun, removedBackups });
}

/** Objects not removed, reported under the file-objects category (closed list of reasons in the run view). */
function notRemovedCounts(progress: Progress): Record<string, number> {
  const n = Object.values(progress.notRemoved).reduce((a, b) => a + (b ?? 0), 0);
  return n > 0 ? { not_removed_file_objects: n } : {};
}

function stageDelta(progress: Progress): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, n] of Object.entries(progress.removed)) {
    const d = n - (progress.stageBase[key] ?? 0);
    if (d > 0) out[key] = d;
  }
  return out;
}

export const FINISHED_TEMPLATE = "factory_reset.finished";
/** N-r: stage index of `orders`, the first stage that deletes. */
export const EVIDENCE_FROM_STAGE = FACTORY_RESET_STAGES.indexOf("orders");
export const SEAL_ATTEMPTS = 3;
/** LD-25-13: retry budget strictly below LEASE_MS (60 s) so a slow lock wait stops before the lease lapses. */
export const SEAL_RETRY_BUDGET_MS = 40_000;
/** N-t: the mail module's maximum expiry. */
const NOTICE_TTL_MS = 72 * 60 * 60_000;
/** L-25aw: one source for the SIEM spool incomplete status and thrown error text. */
export const SIEM_SPOOL_INCOMPLETE_TEXT =
  "The audit log could not be queued for every enabled SIEM destination, so the next stage did not start. "
  + "Fix the destination or disable it, then continue.";
export const NOTICES_QUEUED = "Notices are queued. Set up mail first, then turn maintenance off; a notice tried before mail "
  + "is set up is held and must be resent from the mail log within 72 hours.";
/** Q25-8 / N-25bz: wording when mail settings were kept and a mail route is already configured (no delivery promise). */
export const NOTICES_QUEUED_MAIL_READY = "Completion notices are queued and are sent once worker maintenance is turned off. "
  + "If worker maintenance is not turned off within 72 hours, they expire and must be resent from the mail log.";
/** N-t: option iii resets the mail delivery settings (SMTP and Microsoft Graph configuration, sender, routing). */
export const MAIL_SETTINGS_RESET = "This reset also cleared the mail settings, so completion notices cannot be sent until mail is "
  + "set up again.";
/** N-25av: preview-tense notice for option iii before confirm (report keeps past-tense MAIL_SETTINGS_RESET). */
export const MAIL_SETTINGS_RESET_PREVIEW = "This reset will also clear the mail settings, so completion notices cannot be sent until mail is "
  + "set up again.";
/**
 * N-25t: what the backups choice leaves behind. Shown in the preview next to the option and recorded in the report.
 */
export const BACKUPS_KEPT = "Backup archives on this server are kept and still contain the erased customers and orders. "
  + "Restoring one, or running a restore drill from one, brings that data back: into a scratch database for a drill, "
  + "into the live database for a real restore. Off-server backup copies are never touched by a reset; deal with them "
  + "separately.";
export const BACKUPS_DELETED = "The backup archives the portal lists on this server, including pre-upgrade backups, are "
  + "deleted. Copies you made outside the portal and off-server backup copies are never touched by a reset and may still "
  + "contain the erased customers and orders; deal with them separately.";
/** N-25ad: report notice and audit reason when a run asked to delete backups on an installation that keeps none. */
export const BACKUPS_SKIPPED_REASON = "BACKUPS_SKIPPED_DOCKER";
/** N-25ae + L-25bh: says plainly that nothing was deleted and any archives were kept, as BACKUPS_KEPT does, without claiming none exist. */
export const BACKUPS_SKIPPED_DOCKER =
  "On a Docker installation the portal does not manage local backup archives, so the backups step deleted no backup archives: "
  + "any archives on this server were kept and may still contain the erased customers and orders. Copies you made outside "
  + "the portal and off-server backup copies are never touched by a reset; deal with them separately.";
/** L-25au + L-25bc + L-25bg: preview and report notice on a Docker installation (describes portal behaviour, not disk contents). */
export const BACKUPS_DOCKER =
  "On a Docker installation the portal does not manage local backup archives, so this reset deletes no backup archives. "
  + "Any backup archives on this server or its volumes, copies you made outside the portal and off-server backup copies "
  + "are not touched by a reset and may still contain the erased customers and orders; deal with them separately.";
export function backupsNotice(deleteBackups: boolean, installKind: string): string {
  if (installKind === "docker") return BACKUPS_DOCKER;
  return deleteBackups ? BACKUPS_DELETED : BACKUPS_KEPT;
}
/** Q25-11: report notice when deleting backups was requested, data was erased, and the reset stopped before deleting any archive. */
export const BACKUPS_NOT_DELETED =
  "No backup archives on this server were deleted because the reset stopped before the backups stage finished. "
  + "Any backup archives on this server were kept and still contain the erased customers and orders. "
  + "Copies you made outside the portal and off-server backup copies are never touched by a reset; deal with them separately.";
/** L-25bw: report notice when deleting backups was requested, but the reset stopped before any deleting stage ran. */
export const BACKUPS_NOT_DELETED_NOTHING_ERASED =
  "Backup archives on this server were not touched, and no customer or order data was erased before the reset stopped. "
  + "Off-server backup copies are never touched by a reset.";
/** L-25bw: report notice when backups were kept by option and the reset stopped before any deleting stage ran. */
export const BACKUPS_KEPT_NOTHING_ERASED =
  "Backup archives on this server were kept and not touched, and no customer or order data was erased before the reset stopped. "
  + "Off-server backup copies are never touched by a reset.";
/** Q25-11: active/paused notice when deleting backups is still pending after a deleting stage ran and none have been removed yet. */
export const BACKUPS_PENDING_DELETE =
  "No backup archives on this server have been deleted yet; any backup archives on this server still contain the erased "
  + "customers and orders until the backups stage finishes. Copies you made outside the portal and off-server backup copies "
  + "are never touched by a reset; deal with them separately.";
/** L-25bw: active/paused notice when deleting backups is still pending and no deleting stage has run yet. */
export const BACKUPS_PENDING_DELETE_NOTHING_ERASED =
  "Backup archives on this server have not been touched yet, and no customer or order data has been erased yet. "
  + "Off-server backup copies are never touched by a reset.";
/** Q25-11: terminal notice when some local backup archives were deleted before the reset stopped. */
export function backupsPartlyDeletedNotice(removedBackups: number): string {
  const n = Math.max(1, Math.trunc(removedBackups));
  const unit = n === 1 ? "archive" : "archives";
  return `Backup archives on this server were partly deleted (${n} ${unit} removed) before the reset stopped; `
    + "the remaining backup archives on this server were kept and may still contain the erased customers and orders. "
    + "Copies you made outside the portal and off-server backup copies are never touched by a reset; deal with them separately.";
}
/** Q25-11: in-progress notice when some local backup archives were removed and the run can still continue. */
export function backupsPartlyDeletedInProgressNotice(removedBackups: number): string {
  const n = Math.max(1, Math.trunc(removedBackups));
  const unit = n === 1 ? "archive has" : "archives have";
  return `${n} backup ${unit} been deleted on this server so far; remaining backup archives on this server have not been `
    + "deleted yet and may still contain the erased customers and orders. Copies you made outside the portal and off-server "
    + "backup copies are never touched by a reset; deal with them separately.";
}
/**
 * Q25-11 + L-25bw: derive the report/run Notices line for backup archives from the recorded `BackupsOutcome`, removed
 * count, and whether any deleting stage has run (`dataErased`), never from the requested option alone, so it stays
 * consistent with `effectiveOptions.backups`, `backups_outcome`, and what was actually erased.
 */
export function backupsOutcomeNotice(
  outcome: BackupsOutcome,
  installKind: string,
  opts: { requestedDelete: boolean; removedBackups: number; dataErased: boolean },
): string {
  switch (outcome) {
    case "deleted":
      return BACKUPS_DELETED;
    case "partly_deleted":
      return backupsPartlyDeletedNotice(opts.removedBackups);
    case "skipped_docker":
      return BACKUPS_SKIPPED_DOCKER;
    case "to_delete":
      if (opts.removedBackups > 0) return backupsPartlyDeletedInProgressNotice(opts.removedBackups);
      return opts.dataErased ? BACKUPS_PENDING_DELETE : BACKUPS_PENDING_DELETE_NOTHING_ERASED;
    case "kept":
      if (installKind === "docker") return BACKUPS_DOCKER;
      if (opts.requestedDelete) {
        return opts.dataErased ? BACKUPS_NOT_DELETED : BACKUPS_NOT_DELETED_NOTHING_ERASED;
      }
      return opts.dataErased ? BACKUPS_KEPT : BACKUPS_KEPT_NOTHING_ERASED;
  }
}
const SWEEP_MTIME_MARGIN_MS = 5 * 60_000;
/** N-r (iv): report notice when the final seal after completion failed (the audit seal job seals it later). */
export const FINAL_SEAL_PENDING = "The last audit events of this reset are not sealed yet. The audit seal job seals them; "
  + "check Audit Center integrity once worker maintenance is off.";
/** A4: written by the host release command for every administrator. */
export const ABANDONED_TEMPLATE = "factory_reset.abandoned";

export function registerFactoryResetMail(deps: ModuleDeps): void {
  deps.mailer.registerTemplate({
    key: FINISHED_TEMPLATE,
    vars: ["host"],
    subject: (v) => `Factory reset finished on ${String(v.host)}`,
    text: (v) => `The factory reset of the portal at ${String(v.host)} has finished. Customer data was removed. `
      + "Administrator accounts were kept. Sign in to read the report and to turn off maintenance when you are ready.\n",
  });
  deps.mailer.registerTemplate({
    key: ABANDONED_TEMPLATE,
    vars: ["host", "stage"],
    subject: (v) => `Factory reset abandoned on ${String(v.host)}`,
    text: (v) => `The factory reset of the portal at ${String(v.host)} was abandoned at the stage "${String(v.stage)}". `
      + "Part of the data may already be removed. Maintenance is still on. Sign in to read the partial report.\n",
  });
}

function hostOf(origin: string): string {
  try { return new URL(origin).host.toLowerCase(); } catch { return origin; }
}

export type FactoryResetRunner = ReturnType<typeof createRunner>;
