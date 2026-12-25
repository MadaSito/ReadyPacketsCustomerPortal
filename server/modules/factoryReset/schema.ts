/**
 * Increment 25 (D9.1, A4, B2, B6, B10.1): the factory-reset run table. Owner: assurance maintainer.
 *
 * Invariants:
 *  - One open run at a time: `active_slot` is 1 while the run holds the gate (scheduled, running, paused, or failed
 *    after start) and NULL otherwise, under a unique index.
 *  - The gate decision itself is a pure time comparison over this row (B6.1): a `scheduled` run whose
 *    `start_deadline` has passed is not held even before the lazy move to `expired`. `start_deadline` is written at
 *    confirm, so it is never NULL (B10.1).
 *  - Run rows are never deleted. No personal data is stored: actor ids are numeric references, recipients are
 *    recorded by public id, destinations by name, counts only.
 *  - No foreign keys, so the run table never constrains a reset stage.
 */
import { char, index, int, mediumtext, mysqlEnum, mysqlTable, tinyint, uniqueIndex, varchar } from "drizzle-orm/mysql-core";
import { createdAtColumn, idColumn, publicIdColumn, refColumn, updatedAtColumn, utcDateTime, versionColumn } from "../../db/columns.js";

export const FACTORY_RESET_RUN_STATES = [
  "scheduled", "cancelled", "expired", "running", "paused", "failed", "completed", "abandoned",
] as const;
export type FactoryResetRunState = (typeof FACTORY_RESET_RUN_STATES)[number];

export const FACTORY_RESET_STAGES = [
  "revoke_sessions", "external_records_report", "orders", "files", "messages", "billing_and_policies",
  "commerce_and_community", "portable_and_trash", "customer_ids", "accounts", "jobs_and_mail",
  "backups", "configuration", "objects_sweep", "verify", "report",
] as const;
export type FactoryResetStage = (typeof FACTORY_RESET_STAGES)[number];

export const FACTORY_RESET_EVIDENCE_STATES = ["pending", "sent", "none_acknowledged", "failed"] as const;
export type FactoryResetEvidenceState = (typeof FACTORY_RESET_EVIDENCE_STATES)[number];

export const FACTORY_RESET_ABANDONED_BY = ["administrator", "host_operator"] as const;

export const factoryResetRuns = mysqlTable(
  "factory_reset_runs",
  {
    id: idColumn(),
    publicId: publicIdColumn(),
    state: mysqlEnum("state", FACTORY_RESET_RUN_STATES).notNull(),
    stage: mysqlEnum("stage", FACTORY_RESET_STAGES),
    stageIndex: int("stage_index", { unsigned: true }).notNull().default(0),
    /** `{ staff, backups, configuration }` booleans exactly as bound in the preview token. */
    optionsJson: varchar("options_json", { length: 128 }).notNull(),
    fingerprint: char("fingerprint", { length: 64 }).notNull(),
    /** SHA-256 of the preview token: single use (D3). */
    previewTokenHash: char("preview_token_hash", { length: 64 }).notNull(),
    actorUserId: refColumn("actor_user_id").notNull(),
    actorSessionId: char("actor_session_id", { length: 26 }).notNull(),
    /** Acknowledgements the token required and the actor gave (closed list). */
    acknowledgementsJson: varchar("acknowledgements_json", { length: 256 }).notNull(),
    confirmedAt: utcDateTime("confirmed_at").notNull(),
    windowEndsAt: utcDateTime("window_ends_at").notNull(),
    startDeadline: utcDateTime("start_deadline").notNull(),
    startedAt: utcDateTime("started_at"),
    finishedAt: utcDateTime("finished_at"),
    leaseOwner: varchar("lease_owner", { length: 64 }),
    leaseSessionId: char("lease_session_id", { length: 26 }),
    leaseUserId: refColumn("lease_user_id"),
    fencingToken: int("fencing_token", { unsigned: true }).notNull().default(0),
    leaseExpiresAt: utcDateTime("lease_expires_at"),
    countsJson: mediumtext("counts_json").notNull(),
    notRemovedJson: mediumtext("not_removed_json").notNull(),
    evidenceState: mysqlEnum("evidence_state", FACTORY_RESET_EVIDENCE_STATES).notNull(),
    evidenceCompletedAt: utcDateTime("evidence_completed_at"),
    /** Per-recipient (public id) and per-destination (name) results; no addresses. */
    evidenceJson: mediumtext("evidence_json").notNull(),
    /** Audit sequence of `platform.factory_reset.confirmed` (B3: sealed before transmit). */
    confirmedEventSeq: refColumn("confirmed_event_seq"),
    confirmedEventId: char("confirmed_event_id", { length: 26 }),
    lastReasonCode: varchar("last_reason_code", { length: 40 }),
    manifestVersion: char("manifest_version", { length: 32 }).notNull(),
    abandonedBy: mysqlEnum("abandoned_by", FACTORY_RESET_ABANDONED_BY),
    correlationId: varchar("correlation_id", { length: 64 }),
    activeSlot: tinyint("active_slot", { unsigned: true }),
    version: versionColumn(),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    uniqueIndex("factory_reset_runs_active_slot_uq").on(t.activeSlot),
    uniqueIndex("factory_reset_runs_token_uq").on(t.previewTokenHash),
    index("factory_reset_runs_state_ix").on(t.state, t.id),
  ],
);
