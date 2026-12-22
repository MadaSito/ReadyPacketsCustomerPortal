import { char, index, int, json, mysqlEnum, mysqlTable, text, uniqueIndex, varchar } from "drizzle-orm/mysql-core";
import { createdAtColumn, idColumn, publicIdColumn, refColumn, updatedAtColumn, utcDateTime } from "../../db/columns.js";
import { users } from "../identity/schema.js";

/** Singleton inserted on first use; held across transactions that can reduce local admin coverage. */
export const assuranceLocalAdminPolicy = mysqlTable("assurance_local_admin_policy", {
  id: int("id", { unsigned: true }).primaryKey(),
});

/** One serialization point per account for credential lifecycle and one-time proof use. */
export const assuranceAccounts = mysqlTable("assurance_accounts", {
  id: idColumn(),
  publicId: publicIdColumn(),
  userId: refColumn("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  totpSecretEnc: text("totp_secret_enc"),
  lastTotpStep: refColumn("last_totp_step"),
  totpFailures: int("totp_failures", { unsigned: true }).notNull().default(0),
  totpLockedUntil: utcDateTime("totp_locked_until"),
  emailCodeFailures: int("email_code_failures", { unsigned: true }).notNull().default(0),
  emailCodeLockedUntil: utcDateTime("email_code_locked_until"),
  emailCodeSendTimes: json("email_code_send_times").$type<number[]>(),
  emailCodeFailureTimes: json("email_code_failure_times").$type<number[]>(),
  /** Increment 23 (D5.7): epoch-ms of committed self-service method changes in the rolling 24 h window. */
  mfaSelfChangeTimes: json("mfa_self_change_times").$type<number[]>(),
  /** Increment 23 (LA2): last stored-method change and who made it; NULL = none recorded since 0020. Written only by
   * `recordMethodChangeInTx` in the same transaction as the method write. */
  mfaMethodChangedAt: utcDateTime("mfa_method_changed_at"),
  mfaMethodChangeSource: mysqlEnum("mfa_method_change_source", ["self_service", "administrator", "first_sign_in"]),
  pendingTotpSecretEnc: text("pending_totp_secret_enc"),
  pendingTotpSessionId: char("pending_totp_session_id", { length: 26 }),
  pendingTotpExpiresAt: utcDateTime("pending_totp_expires_at"),
  recoverySetId: char("recovery_set_id", { length: 26 }),
  recoveryAcknowledgedAt: utcDateTime("recovery_acknowledged_at"),
  createdAt: createdAtColumn(),
  updatedAt: updatedAtColumn(),
}, (t) => [
  uniqueIndex("uq_assurance_accounts_user").on(t.userId),
  index("ix_assurance_pending_totp_expiry").on(t.pendingTotpExpiresAt),
]);

/** Increment 23 (review M3): `method_change` proves the mailbox for a self-service change and nothing else. */
export const EMAIL_CODE_PURPOSES = ["challenge", "step_up", "method_change"] as const;
export type EmailCodePurpose = (typeof EMAIL_CODE_PURPOSES)[number];

/** Only the purpose-bound digest is stored here. Recoverable data lives solely in the guarded mail outbox. */
export const assuranceEmailCodes = mysqlTable("assurance_email_codes", {
  id: idColumn(),
  publicId: publicIdColumn(),
  userId: refColumn("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  sessionId: char("session_id", { length: 26 }).notNull(),
  purpose: mysqlEnum("purpose", EMAIL_CODE_PURPOSES).notNull(),
  codeHash: char("code_hash", { length: 64 }).notNull(),
  mailboxHash: char("mailbox_hash", { length: 64 }).notNull(),
  attempts: int("attempts", { unsigned: true }).notNull().default(0),
  retiredAt: utcDateTime("retired_at"),
  expiresAt: utcDateTime("expires_at").notNull(),
  createdAt: createdAtColumn(),
}, (t) => [
  index("ix_assurance_email_code_session").on(t.userId, t.sessionId, t.createdAt),
  index("ix_assurance_email_code_expiry").on(t.expiresAt),
]);

export const assuranceRecoveryCodes = mysqlTable("assurance_recovery_codes", {
  id: idColumn(),
  publicId: publicIdColumn(),
  userId: refColumn("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  codeHash: varchar("code_hash", { length: 128 }).notNull(),
  usedAt: utcDateTime("used_at"),
  createdAt: createdAtColumn(),
}, (t) => [uniqueIndex("uq_assurance_recovery_user_hash").on(t.userId, t.codeHash)]);

export const assurancePasskeys = mysqlTable("assurance_passkeys", {
  id: idColumn(),
  publicId: publicIdColumn(),
  userId: refColumn("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  credentialId: varchar("credential_id", { length: 1400 }).notNull(),
  credentialIndex: char("credential_index", { length: 64 }).notNull(),
  publicKey: text("public_key").notNull(),
  counter: int("counter", { unsigned: true }).notNull(),
  nameEnc: text("name_enc").notNull(),
  lastUsedAt: utcDateTime("last_used_at"),
  createdAt: createdAtColumn(),
  updatedAt: updatedAtColumn(),
}, (t) => [
  uniqueIndex("uq_assurance_passkey_credential").on(t.credentialIndex),
  index("ix_assurance_passkey_user").on(t.userId),
]);

export const assuranceChallenges = mysqlTable("assurance_challenges", {
  id: idColumn(),
  publicId: publicIdColumn(),
  userId: refColumn("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  sessionId: char("session_id", { length: 26 }).notNull(),
  purpose: mysqlEnum("purpose", ["challenge", "step_up", "register", "recovery_reissue"]).notNull(),
  challengeHash: varchar("challenge_hash", { length: 128 }).notNull(),
  expiresAt: utcDateTime("expires_at").notNull(),
  createdAt: createdAtColumn(),
}, (t) => [
  uniqueIndex("uq_assurance_challenge_session_purpose").on(t.userId, t.sessionId, t.purpose),
  index("ix_assurance_challenge_expiry").on(t.expiresAt),
]);
