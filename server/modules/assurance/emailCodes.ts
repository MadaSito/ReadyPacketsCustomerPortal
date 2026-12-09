/**
 * Increment 17 (D4, R4, R11, R18): one-time e-mail codes as a second factor.
 *
 * A code is 6 decimal digits from OS randomness (rejection sampling, no modulo bias). Only a keyed digest bound
 * to user, session, purpose and issuance id is stored, plus a keyed digest of the verified mailbox the code was
 * issued for. The clear code exists only inside the jobs module's purpose-scoped encrypted mail payload.
 *
 * Lock order (R3): [local-administrator policy] -> users -> user_sessions -> assurance_accounts -> assurance_email_codes.
 * Every function here touches assurance_email_codes last; pruning touches only that table.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { and, desc, eq, gt, inArray, isNull, lte } from "drizzle-orm";
import type { ModuleDeps } from "../../container.js";
import { DomainError } from "../../core/errors.js";
import { ulid, ULID_PATTERN } from "../../core/ids.js";
import type { Tx } from "../../core/types.js";
import { assuranceAccounts, assuranceEmailCodes, type EmailCodePurpose } from "./schema.js";
import type { AssuranceAccount } from "./store.js";

export const EMAIL_CODE_TTL_MS = 10 * 60_000;
export const EMAIL_CODE_RESEND_MS = 60_000;
export const EMAIL_CODE_MAX_ATTEMPTS = 5;
export const EMAIL_CODE_SEND_WINDOW_MS = 15 * 60_000;
export const EMAIL_CODE_SENDS_PER_WINDOW = 5;
export const EMAIL_CODE_DAY_MS = 24 * 60 * 60_000;
export const EMAIL_CODE_SENDS_PER_DAY = 20;
export const EMAIL_CODE_FAILURES_PER_DAY = 30;
export const EMAIL_CODE_COOLDOWN_THRESHOLD = 10;
const COOLDOWN_BASE_MS = 30_000;
const COOLDOWN_MAX_MS = 3_600_000;
/** Saturation bound for the consecutive counter (column is unsigned int). */
const FAILURE_SATURATION = 1_000_000;

const CODE_PURPOSE = "assurance.email_code.v1";
const MAILBOX_PURPOSE = "assurance.email_code.mailbox.v1";
const DIGITS = /^[0-9]{6}$/;
/** Largest multiple of 10^6 below 2^32: values at or above it are rejected, so every code is equally likely. */
const SAMPLE_LIMIT = Math.floor(2 ** 32 / 1_000_000) * 1_000_000;

/** 6 digits, uniformly distributed. `source` is injectable for tests only. */
export function generateEmailCode(source: (size: number) => Buffer = randomBytes): string {
  for (let i = 0; i < 64; i += 1) {
    const value = source(4).readUInt32BE(0);
    if (value < SAMPLE_LIMIT) return String(value % 1_000_000).padStart(6, "0");
  }
  // Probability of reaching here is below 2^-300; fail closed rather than bias.
  throw new Error("EMAIL_CODE_RANDOMNESS_UNAVAILABLE");
}

export interface CodeBinding {
  userId: number;
  sessionId: string;
  purpose: EmailCodePurpose;
  issueId: string;
}

export function codeDigest(deps: ModuleDeps, binding: CodeBinding, code: string): string {
  return deps.crypto.blindIndex(`${binding.userId}:${binding.sessionId}:${binding.purpose}:${binding.issueId}:${code}`, CODE_PURPOSE);
}

export function mailboxDigest(deps: ModuleDeps, userId: number, address: string): string {
  return deps.crypto.blindIndex(`${userId}:${address.normalize("NFC").trim().toLowerCase()}`, MAILBOX_PURPOSE);
}

/** Constant-time for equal-length hex digests; unequal lengths still run one comparison. */
export function digestsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) {
    timingSafeEqual(left, left);
    return false;
  }
  return timingSafeEqual(left, right);
}

function window(values: unknown, now: number, spanMs: number, cap: number): number[] {
  if (!Array.isArray(values)) return [];
  return values
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > now - spanMs && value <= now)
    .sort((a, b) => a - b)
    .slice(-cap);
}

const seconds = (ms: number) => Math.max(1, Math.ceil(ms / 1000));

export type SendLimit =
  | { reason: "EMAIL_CODE_RESEND_TOO_SOON" | "EMAIL_CODE_SEND_LIMIT" | "EMAIL_CODE_DAILY_LIMIT"; retryAfterSeconds: number };

/** Returns the first limit that applies, or null. Caller holds the assurance account row lock. */
export async function sendLimit(tx: Tx, account: AssuranceAccount, sessionId: string, now: Date): Promise<SendLimit | null> {
  const at = +now;
  const failures = window(account.emailCodeFailureTimes, at, EMAIL_CODE_DAY_MS, EMAIL_CODE_FAILURES_PER_DAY);
  if (failures.length >= EMAIL_CODE_FAILURES_PER_DAY) {
    return { reason: "EMAIL_CODE_DAILY_LIMIT", retryAfterSeconds: seconds(failures[0]! + EMAIL_CODE_DAY_MS - at) };
  }
  const day = window(account.emailCodeSendTimes, at, EMAIL_CODE_DAY_MS, EMAIL_CODE_SENDS_PER_DAY);
  if (day.length >= EMAIL_CODE_SENDS_PER_DAY) {
    return { reason: "EMAIL_CODE_DAILY_LIMIT", retryAfterSeconds: seconds(day[0]! + EMAIL_CODE_DAY_MS - at) };
  }
  const [last] = await tx.select({ createdAt: assuranceEmailCodes.createdAt }).from(assuranceEmailCodes)
    .where(and(eq(assuranceEmailCodes.userId, account.userId), eq(assuranceEmailCodes.sessionId, sessionId)))
    .orderBy(desc(assuranceEmailCodes.createdAt)).limit(1);
  if (last && +last.createdAt + EMAIL_CODE_RESEND_MS > at) {
    return { reason: "EMAIL_CODE_RESEND_TOO_SOON", retryAfterSeconds: seconds(+last.createdAt + EMAIL_CODE_RESEND_MS - at) };
  }
  const recent = day.filter((value) => value > at - EMAIL_CODE_SEND_WINDOW_MS);
  if (recent.length >= EMAIL_CODE_SENDS_PER_WINDOW) {
    return { reason: "EMAIL_CODE_SEND_LIMIT", retryAfterSeconds: seconds(recent[recent.length - EMAIL_CODE_SENDS_PER_WINDOW]! + EMAIL_CODE_SEND_WINDOW_MS - at) };
  }
  return null;
}

/** Retire every live issuance matching `where` and cancel its queued mail payload. Returns the count. */
async function retireWhere(deps: ModuleDeps, tx: Tx, where: ReturnType<typeof and>, now: Date): Promise<number> {
  const live = await tx.select({ id: assuranceEmailCodes.id, publicId: assuranceEmailCodes.publicId }).from(assuranceEmailCodes)
    .where(and(where, isNull(assuranceEmailCodes.retiredAt))).limit(200).for("update");
  if (live.length === 0) return 0;
  await tx.update(assuranceEmailCodes).set({ retiredAt: now })
    .where(inArray(assuranceEmailCodes.id, live.map((row) => row.id)));
  for (const row of live) await purgeMail(deps, tx, row.publicId);
  return live.length;
}

/** Retiring the issuance already stops any handoff (the guard checks it); this also drops the queued payload. */
async function purgeMail(deps: ModuleDeps, tx: Tx, issueId: string): Promise<void> {
  try {
    await deps.services.jobAdmin.purgeEmailCode(issueId, tx);
  } catch (error) {
    // No mail engine mounted means nothing was ever queued.
    if (!(error instanceof DomainError && error.reasonCode === "MAIL_ADMIN_UNAVAILABLE")) throw error;
  }
}

export interface IssueInput {
  account: AssuranceAccount;
  sessionId: string;
  purpose: EmailCodePurpose;
  address: string;
  name: string;
  now: Date;
}

/** Issues a code (caller already checked eligibility and limits under the account lock) and queues its mail. */
export async function issueEmailCode(deps: ModuleDeps, tx: Tx, input: IssueInput): Promise<{ issueId: string; expiresAt: Date }> {
  const { account, sessionId, purpose, now } = input;
  const userId = account.userId;
  // A new code replaces the previous one for the same session and purpose.
  await retireWhere(deps, tx, and(eq(assuranceEmailCodes.userId, userId), eq(assuranceEmailCodes.sessionId, sessionId),
    eq(assuranceEmailCodes.purpose, purpose)), now);
  const issueId = ulid(+now);
  const code = generateEmailCode();
  const expiresAt = new Date(+now + EMAIL_CODE_TTL_MS);
  await tx.insert(assuranceEmailCodes).values({
    publicId: issueId, userId, sessionId, purpose,
    codeHash: codeDigest(deps, { userId, sessionId, purpose, issueId }, code),
    mailboxHash: mailboxDigest(deps, userId, input.address),
    expiresAt, createdAt: now,
  });
  const sends = [...window(account.emailCodeSendTimes, +now, EMAIL_CODE_DAY_MS, EMAIL_CODE_SENDS_PER_DAY - 1), +now];
  await tx.update(assuranceAccounts).set({ emailCodeSendTimes: sends, updatedAt: now }).where(eq(assuranceAccounts.id, account.id));
  await deps.services.jobAdmin.enqueueEmailCode({
    issueId, userId, name: input.name, code, minutes: EMAIL_CODE_TTL_MS / 60_000, expiresAt,
  }, tx);
  return { issueId, expiresAt };
}

export type VerifyOutcome =
  | { result: "valid" }
  | { result: "invalid"; locked?: "EMAIL_CODE_COOLDOWN" | "EMAIL_CODE_DAILY_LIMIT" }
  | { result: "limited"; reason: "EMAIL_CODE_COOLDOWN" | "EMAIL_CODE_DAILY_LIMIT"; retryAfterSeconds: number };

export interface VerifyInput {
  account: AssuranceAccount;
  sessionId: string;
  purpose: EmailCodePurpose;
  code: string;
  /** The account's current verified address (null when unverified: nothing can match). */
  address: string | null;
  now: Date;
}

const DUMMY_DIGEST = "0".repeat(64);

/**
 * Atomic consume of the current issuance. Every failure (wrong, expired, used, superseded, never issued, other
 * mailbox) is uniform and counted before the caller raises its error. A delay that is already running refuses
 * without counting, so probing during a delay does not extend it. Only a valid code clears the consecutive
 * counter; the rolling 24 h budgets are never cleared.
 */
export async function verifyEmailCode(deps: ModuleDeps, tx: Tx, input: VerifyInput): Promise<VerifyOutcome> {
  const { account, sessionId, purpose, now } = input;
  const at = +now;
  const failures = window(account.emailCodeFailureTimes, at, EMAIL_CODE_DAY_MS, EMAIL_CODE_FAILURES_PER_DAY);
  if (failures.length >= EMAIL_CODE_FAILURES_PER_DAY) {
    return { result: "limited", reason: "EMAIL_CODE_DAILY_LIMIT", retryAfterSeconds: seconds(failures[0]! + EMAIL_CODE_DAY_MS - at) };
  }
  if (account.emailCodeLockedUntil && +account.emailCodeLockedUntil > at) {
    return { result: "limited", reason: "EMAIL_CODE_COOLDOWN", retryAfterSeconds: seconds(+account.emailCodeLockedUntil - at) };
  }
  const [issue] = await tx.select().from(assuranceEmailCodes).where(and(
    eq(assuranceEmailCodes.userId, account.userId), eq(assuranceEmailCodes.sessionId, sessionId),
    eq(assuranceEmailCodes.purpose, purpose), isNull(assuranceEmailCodes.retiredAt),
  )).orderBy(desc(assuranceEmailCodes.id)).limit(1).for("update");
  const usable = !!issue && +issue.expiresAt > at && issue.attempts < EMAIL_CODE_MAX_ATTEMPTS && input.address !== null
    && digestsEqual(issue.mailboxHash, mailboxDigest(deps, account.userId, input.address));
  const wellFormed = DIGITS.test(input.code);
  const expected = issue
    ? issue.codeHash
    : DUMMY_DIGEST;
  const candidate = issue && wellFormed
    ? codeDigest(deps, { userId: account.userId, sessionId, purpose, issueId: issue.publicId }, input.code)
    : codeDigest(deps, { userId: account.userId, sessionId, purpose, issueId: "0".repeat(26) }, "000000");
  // Always one keyed digest and one constant-time comparison, whether or not an issuance exists.
  const matches = digestsEqual(expected, candidate) && usable && wellFormed && !!issue;
  if (matches) {
    const [consumed] = await tx.update(assuranceEmailCodes).set({ retiredAt: now })
      .where(and(eq(assuranceEmailCodes.id, issue.id), isNull(assuranceEmailCodes.retiredAt)));
    if (consumed.affectedRows === 1) {
      await tx.update(assuranceAccounts).set({ emailCodeFailures: 0, emailCodeLockedUntil: null, updatedAt: now })
        .where(eq(assuranceAccounts.id, account.id));
      return { result: "valid" };
    }
  }
  if (issue) {
    const attempts = Math.min(issue.attempts + 1, EMAIL_CODE_MAX_ATTEMPTS);
    await tx.update(assuranceEmailCodes).set({
      attempts, ...(attempts >= EMAIL_CODE_MAX_ATTEMPTS || +issue.expiresAt <= at ? { retiredAt: now } : {}),
    }).where(eq(assuranceEmailCodes.id, issue.id));
    if (attempts >= EMAIL_CODE_MAX_ATTEMPTS) await purgeMail(deps, tx, issue.publicId);
  }
  const consecutive = Math.min(account.emailCodeFailures + 1, FAILURE_SATURATION);
  const cooldownMs = consecutive < EMAIL_CODE_COOLDOWN_THRESHOLD
    ? 0
    : Math.min(COOLDOWN_MAX_MS, COOLDOWN_BASE_MS * 2 ** Math.min(consecutive - EMAIL_CODE_COOLDOWN_THRESHOLD, 20));
  const failureTimes = [...failures.slice(-(EMAIL_CODE_FAILURES_PER_DAY - 1)), at];
  await tx.update(assuranceAccounts).set({
    emailCodeFailures: consecutive, emailCodeLockedUntil: cooldownMs ? new Date(at + cooldownMs) : null,
    emailCodeFailureTimes: failureTimes, updatedAt: now,
  }).where(eq(assuranceAccounts.id, account.id));
  const locked = failureTimes.length >= EMAIL_CODE_FAILURES_PER_DAY ? "EMAIL_CODE_DAILY_LIMIT" as const
    : consecutive === EMAIL_CODE_COOLDOWN_THRESHOLD ? "EMAIL_CODE_COOLDOWN" as const : undefined;
  return locked ? { result: "invalid", locked } : { result: "invalid" };
}

/** R3: method change, credential reset, password change, session end. Omitted sessionIds = all of the user's. */
export async function invalidateEmailCodes(
  deps: ModuleDeps, tx: Tx, input: { userId: number; sessionIds?: readonly string[] },
): Promise<number> {
  if (input.sessionIds && input.sessionIds.length === 0) return 0;
  const now = deps.clock.now();
  let total = 0;
  // Bounded batches: a user has at most two live issuances per session.
  for (let i = 0; i < 50; i += 1) {
    const retired = await retireWhere(deps, tx, and(
      eq(assuranceEmailCodes.userId, input.userId),
      input.sessionIds ? inArray(assuranceEmailCodes.sessionId, [...input.sessionIds]) : undefined,
    ), now);
    total += retired;
    if (retired < 200) break;
  }
  return total;
}

/** R4 delivery guard state read (no row locks; called by jobs immediately before the provider handoff). */
export async function liveIssuance(deps: ModuleDeps, issueId: string, userId: number) {
  if (!ULID_PATTERN.test(issueId) || !Number.isSafeInteger(userId)) return null;
  const now = deps.clock.now();
  const [issue] = await deps.db.select().from(assuranceEmailCodes).where(and(
    eq(assuranceEmailCodes.publicId, issueId), eq(assuranceEmailCodes.userId, userId),
    isNull(assuranceEmailCodes.retiredAt), gt(assuranceEmailCodes.expiresAt, now),
  )).limit(1);
  if (!issue || issue.attempts >= EMAIL_CODE_MAX_ATTEMPTS) return null;
  // Must still be the current issuance for its session and purpose.
  const [latest] = await deps.db.select({ id: assuranceEmailCodes.id }).from(assuranceEmailCodes).where(and(
    eq(assuranceEmailCodes.userId, userId), eq(assuranceEmailCodes.sessionId, issue.sessionId),
    eq(assuranceEmailCodes.purpose, issue.purpose),
  )).orderBy(desc(assuranceEmailCodes.id)).limit(1);
  return latest?.id === issue.id ? issue : null;
}

export async function retireIssuance(deps: ModuleDeps, issueId: string, userId: number): Promise<void> {
  if (!ULID_PATTERN.test(issueId) || !Number.isSafeInteger(userId)) return;
  await deps.db.update(assuranceEmailCodes).set({ retiredAt: deps.clock.now() }).where(and(
    eq(assuranceEmailCodes.publicId, issueId), eq(assuranceEmailCodes.userId, userId), isNull(assuranceEmailCodes.retiredAt),
  ));
}

/** Pruning touches only this table, in its own transaction, so it cannot deadlock with issuance or reset. */
export async function pruneEmailCodes(tx: Tx, now: Date): Promise<number> {
  const [result] = await tx.delete(assuranceEmailCodes).where(lte(assuranceEmailCodes.expiresAt, now)).limit(500);
  return result.affectedRows;
}
