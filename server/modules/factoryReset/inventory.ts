/**
 * Increment 25 (D2, D3, B4.3, B6.3): read-only inventory for readiness, preview and confirm. Counts only, never
 * personal data. Identifiers come from the manifest (constants), never from input.
 */
import { createHash } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import type { ModuleDeps } from "../../container.js";
import type { DbOrTx, Tx } from "../../core/types.js";
import { CATEGORIES, CATEGORY_LABELS, OWNER_COLUMNS, categoryOf, type Category } from "./categories.js";
import { CONFIGURATION_ATOMIC_GROUP_SPECS, MANIFEST_VERSION, TABLE_MANIFEST } from "./manifest.js";
import type { ResetOptions } from "./token.js";

export async function rows<T>(db: DbOrTx, query: SQL): Promise<T[]> {
  const [result] = (await db.execute(query)) as unknown as [T[]];
  return result;
}

const scalar = async (db: DbOrTx, query: SQL): Promise<number> => Number((await rows<{ n: unknown }>(db, query))[0]?.n ?? 0);

/** Roles whose accounts the reset removes (customers always; staff with option i). */
export const removedRoles = (options: ResetOptions): readonly string[] => (options.staff ? ["customer", "staff"] : ["customer"]);

const roleList = (roles: readonly string[]) => sql.join(roles.map((role) => sql`${role}`), sql`, `);

/** SQL predicate on an owner column: the row belongs to a removed account. */
export function ownedByRemoved(table: string, roles: readonly string[]): SQL {
  const owner = OWNER_COLUMNS[table];
  if (!owner) throw new Error(`FACTORY_RESET_OWNER_UNDECLARED:${table}`);
  const column = sql.identifier(owner.column);
  switch (owner.kind) {
    case "user_id":
      return sql`${column} IN (SELECT u.id FROM users u WHERE u.role IN (${roleList(roles)}))`;
    case "user_public_id":
      return sql`${column} IN (SELECT u.public_id FROM users u WHERE u.role IN (${roleList(roles)}))`;
    case "parent": {
      const parentOwner = OWNER_COLUMNS[owner.parent];
      if (!parentOwner || parentOwner.kind !== "user_id") throw new Error(`FACTORY_RESET_OWNER_UNDECLARED:${table}`);
      return sql`${column} IN (SELECT p.id FROM ${sql.identifier(owner.parent)} p WHERE p.${sql.identifier(parentOwner.column)}
        IN (SELECT u.id FROM users u WHERE u.role IN (${roleList(roles)})))`;
    }
  }
}

export interface CountLine { category: Category; label: string; count: number }

export interface Inventory {
  removed: CountLine[];
  kept: CountLine[];
  resetByConfiguration: CountLine[];
  /** Per-category counts carried in the token (removed and configuration). */
  counts: Record<string, number>;
  administratorsKept: { total: number; disabled: number; trashed: number; losingAccess: number };
  fingerprint: string;
  externalCopyRecords: number;
  offsiteBackupCopies: number;
}

let idTablesCache: Promise<Set<string>> | null = null;
/** Tables of the live schema that have an `id` column (fingerprint maxima). Cached per process. */
async function tablesWithId(db: DbOrTx): Promise<Set<string>> {
  idTablesCache ??= rows<{ t: string }>(db, sql`SELECT TABLE_NAME AS t FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'id'`).then((r) => new Set(r.map((row) => row.t)))
    .catch((error: unknown) => { idTablesCache = null; throw error; });
  return idTablesCache;
}

function lines(map: Map<Category, number>): CountLine[] {
  return CATEGORIES.filter((category) => (map.get(category) ?? 0) > 0)
    .map((category) => ({ category, label: CATEGORY_LABELS[category], count: map.get(category) ?? 0 }));
}

const add = (map: Map<Category, number>, category: Category, n: number) => { map.set(category, (map.get(category) ?? 0) + n); };

/**
 * Counts what the reset would change, and the fingerprint (D3): per-category counts, the maximum id of every changed
 * table with an `id` (for `REMOVE_OWNED` tables: of the removed rows only, L-M), the CONFIG table counts and maxima
 * when option iii is on, the kept staff total, the sorted kept administrator ids, the options and the manifest version.
 */
/**
 * Per-request counters that every call (the preview and the confirm themselves included) writes. They are counted and
 * removed, but kept out of the fingerprint: otherwise a first confirm always refuses PREVIEW_STALE (same reasoning as
 * the checkpoint-1 checksum exclusions, N-f).
 */
export const FINGERPRINT_VOLATILE: ReadonlySet<string> = new Set(["http_rate_limit_counters", "api_rate_windows"]);

export async function takeInventory(db: DbOrTx, options: ResetOptions): Promise<Inventory> {
  const roles = removedRoles(options);
  const withId = await tablesWithId(db);
  const removed = new Map<Category, number>();
  const kept = new Map<Category, number>();
  const configuration = new Map<Category, number>();
  const maxima: Record<string, number> = {};
  const volatile = new Map<Category, number>();
  for (const [table, entry] of Object.entries(TABLE_MANIFEST).sort(([a], [b]) => a.localeCompare(b))) {
    const category = categoryOf(table);
    if (!category) continue;
    const t = sql.identifier(table);
    if (entry.class === "KEEP") continue;
    if (FINGERPRINT_VOLATILE.has(table)) {
      add(volatile, category, await scalar(db, sql`SELECT COUNT(*) AS n FROM ${t}`));
      continue;
    }
    if (entry.class === "CONFIG" && !options.configuration) continue;
    if (entry.class === "BACKUP") {
      if (!options.backups) continue;
      add(removed, category, await scalar(db, sql`SELECT COUNT(*) AS n FROM ${t} WHERE storage_key IS NOT NULL`));
    } else if (table === "users") {
      add(removed, "customers", await scalar(db, sql`SELECT COUNT(*) AS n FROM users WHERE role = 'customer' AND purged_at IS NULL`));
      if (options.staff) add(removed, "staff", await scalar(db, sql`SELECT COUNT(*) AS n FROM users WHERE role = 'staff'`));
      else add(kept, "staff", await scalar(db, sql`SELECT COUNT(*) AS n FROM users WHERE role = 'staff'`));
    } else if (entry.class === "REMOVE_OWNED") {
      add(removed, category, await scalar(db, sql`SELECT COUNT(*) AS n FROM ${t} WHERE ${ownedByRemoved(table, roles)}`));
      add(kept, category, await scalar(db, sql`SELECT COUNT(*) AS n FROM ${t} WHERE NOT (${ownedByRemoved(table, roles)})`));
      // L-M: only the rows the run removes are part of the plan. Kept administrators' own rows (sessions, passkey
      // step-up challenges, sign-in history) change with every sign-in or step-up and must not make the preview stale.
      if (withId.has(table)) {
        maxima[table] = await scalar(db, sql`SELECT COALESCE(MAX(id), 0) AS n FROM ${t} WHERE ${ownedByRemoved(table, roles)}`);
      }
      continue;
    } else {
      const n = await scalar(db, sql`SELECT COUNT(*) AS n FROM ${t}`);
      add(entry.class === "CONFIG" ? configuration : removed, category, n);
      maxima[`${table}.count`] = n;
    }
    if (withId.has(table)) maxima[table] = await scalar(db, sql`SELECT COALESCE(MAX(id), 0) AS n FROM ${t}`);
  }
  const admins = await rows<{ id: number; status: string; trashed: number }>(db,
    sql`SELECT id, status, (trashed_at IS NOT NULL) AS trashed FROM users WHERE role = 'admin' ORDER BY id`);
  const administratorsKept = {
    total: admins.length,
    disabled: admins.filter((a) => a.status !== "active").length,
    trashed: admins.filter((a) => Number(a.trashed) === 1).length,
    losingAccess: options.configuration
      ? await scalar(db, sql`SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND auth_source <> 'local'`)
      : 0,
  };
  const counts: Record<string, number> = {};
  for (const [category, n] of removed) counts[`removed_${category}`] = n;
  for (const [category, n] of configuration) counts[`config_${category}`] = n;
  // Kept counts are shown but not fingerprinted (L-M), except the kept staff total: a staff account created or
  // removed between preview and confirm changes what option i would have meant.
  const fingerprint = createHash("sha256").update(JSON.stringify({
    manifest: MANIFEST_VERSION, options, counts, keptStaff: kept.get("staff") ?? 0, maxima, admins: admins.map((a) => a.id),
  })).digest("hex");
  for (const [category, n] of volatile) {
    add(removed, category, n);
    counts[`removed_${category}`] = (counts[`removed_${category}`] ?? 0) + n;
  }
  return {
    removed: lines(removed), kept: lines(kept), resetByConfiguration: lines(configuration), counts, administratorsKept,
    fingerprint,
    externalCopyRecords: removed.get("external_copy_records") ?? 0,
    offsiteBackupCopies: await scalar(db, sql`SELECT COUNT(*) AS n FROM backup_remote_copies`),
  };
}

/**
 * N-25ck (LD-25-22): measured on MySQL 8.4.13 against the two 5-table worst FK fan-out groups
 * (knowledge_articles: 382 ms at 20,000 rows; order_workflows: 232 ms at 20,000 rows — well under 10 s, one sixth
 * of LEASE_MS). Refused before anything is erased (preview/confirm) and enforced again in atomicTablesBatch.
 */
export const ATOMIC_GROUP_MAX_ROWS = 20_000;

export interface OversizedAtomicGroup {
  readonly key: string;
  readonly label: string;
  readonly rows: number;
  readonly limit: number;
}

export async function findOversizedAtomicGroup(db: DbOrTx, maxRows: number): Promise<OversizedAtomicGroup | null> {
  for (const group of CONFIGURATION_ATOMIC_GROUP_SPECS) {
    let total = 0;
    for (const table of group.tables) {
      total += await scalar(db, sql`SELECT COUNT(*) AS n FROM ${sql.identifier(table)}`);
    }
    if (total > maxRows) {
      return { key: group.key, label: group.label, rows: total, limit: maxRows };
    }
  }
  return null;
}

/* ------------------------------------------------------------------------------------------- preconditions (D2) */

export const PRECONDITIONS = [
  ["MAINTENANCE_REQUIRED", "Turn on maintenance and wait until the queue is drained."],
  ["QUEUE_NOT_DRAINED", "Jobs are still running. Wait until the queue shows \"Queue drained\"."],
  ["UNKNOWN_OUTCOMES", "Some jobs or messages have an unknown outcome. Reconcile them first."],
  ["CUSTOMER_MAINTENANCE_REQUIRED", "Turn on customer access maintenance so customers cannot sign in."],
  ["LEGAL_HOLD_PRESENT", "An order is under legal hold, or a backup is held and you chose to delete backups. Release the hold through its own screen first."],
  ["RESET_ALREADY_OPEN", "Another reset is scheduled or in progress."],
  ["BACKUP_RUNNING", "A backup is being written. Wait for it to finish."],
  ["PORTABLE_TRANSFER_OPEN", "A portable import or export is not finished."],
  ["TRASH_PURGE_OPEN", "A permanent deletion is still running."],
] as const;
export type PreconditionCode = (typeof PRECONDITIONS)[number][0];

export const STALE_BACKUP_HOURS = 6;

/** B6.3: a `running` backup row is stale when its job is not running or its lease lapsed, or (no job) it is 6 h old. */
function staleBackupPredicate(now: Date): SQL {
  const sixHoursAgo = new Date(now.getTime() - STALE_BACKUP_HOURS * 3_600_000);
  return sql`b.state = 'running' AND (
    (b.job_public_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM job_runs j WHERE j.public_id = b.job_public_id
      AND j.state = 'running' AND (j.lease_until IS NULL OR j.lease_until > ${now})))
    OR (b.job_public_id IS NULL AND b.updated_at < ${sixHoursAgo}))`;
}

export interface PreconditionFacts {
  failed: Set<PreconditionCode>;
  staleBackups: number;
}

/**
 * Evaluates D2. With `tx`, the singleton gate rows are read FOR SHARE (jobs module port) so a concurrent change to
 * maintenance waits for the confirm transaction. `openRun` is decided by the caller (after the lazy expiry).
 */
export async function checkPreconditions(deps: ModuleDeps, db: DbOrTx, options: ResetOptions, now: Date, openRun: boolean, tx?: Tx): Promise<PreconditionFacts> {
  const failed = new Set<PreconditionCode>();
  const drain = await deps.services.jobAdmin.factoryResetDrainFacts(tx);
  if (!drain.maintenance) failed.add("MAINTENANCE_REQUIRED");
  if (drain.running > 0) failed.add("QUEUE_NOT_DRAINED");
  if (drain.unresolved > 0) failed.add("UNKNOWN_OUTCOMES");
  if (!drain.customerMaintenance) failed.add("CUSTOMER_MAINTENANCE_REQUIRED");
  const orderHolds = await scalar(db, sql`SELECT COUNT(*) AS n FROM orders WHERE lock_state = 'legal_hold'`);
  const backupHolds = options.backups
    ? await scalar(db, sql`SELECT COUNT(*) AS n FROM backup_legal_holds WHERE released_at IS NULL`) : 0;
  if (orderHolds + backupHolds > 0) failed.add("LEGAL_HOLD_PRESENT");
  if (openRun) failed.add("RESET_ALREADY_OPEN");
  const staleBackups = await scalar(db, sql`SELECT COUNT(*) AS n FROM backup_archives b WHERE ${staleBackupPredicate(now)}`);
  const liveBackups = await scalar(db, sql`SELECT COUNT(*) AS n FROM backup_archives b WHERE b.state IN ('queued', 'running')
    AND NOT (${staleBackupPredicate(now)})${tx ? sql` FOR SHARE` : sql``}`); // D12: a locking read at confirm
  if (liveBackups > 0) failed.add("BACKUP_RUNNING");
  const portable = await scalar(db, sql`SELECT
    (SELECT COUNT(*) FROM portable_imports WHERE state IN ('queued', 'running'))
    + (SELECT COUNT(*) FROM portable_exports WHERE state IN ('queued', 'running')) AS n`);
  if (portable > 0) failed.add("PORTABLE_TRANSFER_OPEN");
  if (await scalar(db, sql`SELECT COUNT(*) AS n FROM trash_purge_runs WHERE status = 'running'`) > 0) failed.add("TRASH_PURGE_OPEN");
  return { failed, staleBackups };
}

/** B6.3: inside the confirm transaction, move stale `running` backup rows to `unknown` (retention never prunes it). */
export async function reconcileStaleBackups(tx: Tx, now: Date): Promise<number> {
  const stale = await rows<{ id: number }>(tx, sql`SELECT b.id FROM backup_archives b WHERE ${staleBackupPredicate(now)} FOR UPDATE`);
  if (stale.length === 0) return 0;
  await tx.execute(sql`UPDATE backup_archives SET state = 'unknown', reason_code = 'STALE_RUNNING', updated_at = ${now}
    WHERE id IN (${sql.join(stale.map((r) => sql`${r.id}`), sql`, `)}) AND state = 'running'`);
  return stale.length;
}

/* ------------------------------------------------------------------------------------------- evidence (D8, B4) */

/** Administrators who receive the direct notices: active, verified address, not trashed or purged. Ids ascending. */
export async function noticeRecipients(db: DbOrTx): Promise<{ id: number; publicId: string }[]> {
  return rows<{ id: number; publicId: string }>(db, sql`SELECT id, public_id AS publicId FROM users
    WHERE role = 'admin' AND status = 'active' AND email_verified_at IS NOT NULL AND trashed_at IS NULL AND purged_at IS NULL
    ORDER BY id`);
}

export async function enabledSiemDestinations(db: DbOrTx): Promise<{ publicId: string; name: string }[]> {
  return rows<{ publicId: string; name: string }>(db, sql`SELECT public_id AS publicId, name FROM siem_destinations WHERE enabled = 1 ORDER BY id`);
}

export async function siemDestinationNames(db: DbOrTx): Promise<Map<string, string>> {
  const all = await rows<{ publicId: string; name: string }>(db, sql`SELECT public_id AS publicId, name FROM siem_destinations`);
  return new Map(all.map((d) => [d.publicId, d.name]));
}

/** B4.3: the closed list from observability maintainer of configuration changes to the two evidence channels. */
export const CHANNEL_CHANGE_EVENTS = [
  // L-I: a destination added or re-enabled is a change to the evidence channel too.
  "siem.destination.created", "siem.destination.enabled",
  "siem.destination.updated", "siem.destination.deleted", "integration.smtp.updated", "integration.graph.updated",
] as const;
export const CHANNEL_FEATURE_KEYS = ["integrations.smtp", "integrations.graph"] as const;
export const CHANNEL_SETTING_KEYS = [
  "integrations.smtp.config", "integrations.smtp.password", "integrations.graph.config", "integrations.graph.client_secret",
  "jobs.mail.routing", "jobs.mail.sender", "jobs.mail.capture",
] as const;

const list = (values: readonly string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `);

/**
 * Lead's ruling on L-I: events that create an administrator. An administrator created or promoted in the last 24 hours
 * is a channel change, and its mailbox does not count toward evidence independence. Accounts have no e-mail change
 * path today (the address is set at creation), so creation covers a re-addressed administrator.
 */
export const ADMIN_CREATION_EVENTS = ["admin.staff.created", "identity.account.provisioned", "identity.sso.provisioned"] as const;
/**
 * Events that make a SIEM destination deliver somewhere new: added, re-enabled, or edited (L-L: an update can change
 * the endpoint or re-enable it while the public id and created_at stay old, so every update counts as recent).
 */
export const DESTINATION_ACTIVATION_EVENTS = ["siem.destination.created", "siem.destination.enabled", "siem.destination.updated"] as const;

/**
 * Lead's ruling on L-I (b): the channels changed in the last 24 hours. They are still notified, but they do not count
 * toward independence. Read from the kept audit trail (and the rows' own creation time), so the answer follows the
 * server clock, not a client.
 */
export async function recentChannels(db: DbOrTx, now: Date): Promise<{ users: Set<string>; destinations: Set<string> }> {
  const since = new Date(now.getTime() - 24 * 3_600_000);
  const userRows = await rows<{ p: string }>(db, sql`SELECT resource_public_id AS p FROM audit_events
    WHERE occurred_at >= ${since} AND occurred_at <= ${now} AND resource_public_id IS NOT NULL AND (
      (event_name IN (${list(ADMIN_CREATION_EVENTS)}) AND JSON_UNQUOTE(JSON_EXTRACT(attributes, '$.role')) = 'admin')
      OR (event_name = 'admin.staff.role_changed' AND JSON_UNQUOTE(JSON_EXTRACT(attributes, '$.to_role')) = 'admin'))
    UNION SELECT public_id AS p FROM users WHERE role = 'admin' AND (
      (created_at >= ${since} AND created_at <= ${now})
      -- N-q: reactivated (any status change) or address verified in the window.
      OR (status_changed_at >= ${since} AND status_changed_at <= ${now})
      OR (email_verified_at >= ${since} AND email_verified_at <= ${now}))`);
  const destinationRows = await rows<{ p: string }>(db, sql`SELECT resource_public_id AS p FROM audit_events
    WHERE occurred_at >= ${since} AND occurred_at <= ${now} AND resource_public_id IS NOT NULL
      AND event_name IN (${list(DESTINATION_ACTIVATION_EVENTS)})
    UNION SELECT public_id AS p FROM siem_destinations WHERE created_at >= ${since} AND created_at <= ${now}`);
  return { users: new Set(userRows.map((r) => r.p)), destinations: new Set(destinationRows.map((r) => r.p)) };
}

/** Number of evidence-channel configuration changes in the 24 hours before `now`, read from the kept audit log. */
export async function recentChannelChanges(db: DbOrTx, now: Date): Promise<number> {
  const since = new Date(now.getTime() - 24 * 3_600_000);
  return scalar(db, sql`SELECT COUNT(*) AS n FROM audit_events WHERE occurred_at >= ${since} AND occurred_at <= ${now} AND (
    event_name IN (${list(CHANNEL_CHANGE_EVENTS)})
    OR (event_name IN (${list(ADMIN_CREATION_EVENTS)}) AND JSON_UNQUOTE(JSON_EXTRACT(attributes, '$.role')) = 'admin')
    OR (event_name = 'admin.staff.role_changed' AND JSON_UNQUOTE(JSON_EXTRACT(attributes, '$.to_role')) = 'admin')
    OR (event_name = 'platform.feature.changed'
      AND JSON_UNQUOTE(JSON_EXTRACT(attributes, '$.setting_key')) IN (${list(CHANNEL_FEATURE_KEYS)}))
    OR (event_name = 'platform.setting.changed'
      AND JSON_UNQUOTE(JSON_EXTRACT(attributes, '$.setting_key')) IN (${list(CHANNEL_SETTING_KEYS)})))`);
}

export async function lastVerifiedBackupAt(db: DbOrTx): Promise<Date | null> {
  const [row] = await rows<{ at: Date | string | null }>(db, sql`SELECT MAX(last_verified_at) AS at FROM backup_archives
    WHERE verification_status = 'verified'`);
  return row?.at ? new Date(row.at) : null;
}
