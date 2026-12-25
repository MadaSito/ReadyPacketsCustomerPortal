/**
 * Server-side sessions + the authoritative SessionResolver.
 *
 *  - bearer token: 256-bit random, stored only as FieldCrypto.hashToken(token)
 *  - per-session CSRF secret, encrypted at rest; browser token = deriveSessionCsrfToken(sessionId, secret)
 *  - idle + absolute expiry read from settings on EVERY resolve (policy changes affect existing sessions)
 *  - rotation (new token + new CSRF secret, same session id) on login, MFA verified, step-up, password change,
 *    e-mail verification
 *  - every resolve re-checks revocation, expiry, account status and re-derives pendingSteps
 */
import { assertFactoryResetNotHeld } from "../factoryReset/gate.js";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne, notInArray, or, type SQL } from "drizzle-orm";
import type { ModuleDeps } from "../../container.js";
import { DomainError, forbidden, notFound } from "../../core/errors.js";
import { randomToken, ulid } from "../../core/ids.js";
import { getRequestContext } from "../../core/requestContext.js";
import type { DbOrTx, SessionCredentials, SessionPrincipal, SessionResolver, Tx } from "../../core/types.js";
import { deriveSessionCsrfToken } from "../../security/csrf.js";
import type { AuthMethod, TransitionStep, UserRole } from "../../../shared/domain.js";
import { STEP_UP_FACTORS, sessionEffectiveMfaMethod, type MfaMethod, type MfaPendingKind, type MfaProof, type StepUpFactor } from "../../../shared/mfaMethod.js";
import { readSetting } from "../platform/settingsRegistry.js";
import { deviceSummary } from "./normalize.js";
import { liveUserPredicate } from "./live.js";
import { ssoIdentities, userSessions, users, type UserRow, type UserSessionRow, type UserStatus } from "./schema.js";
import { SESSION_ABSOLUTE_HOURS, SESSION_IDLE_MINUTES } from "./settings.js";
import { effectiveMethodOf, proofAccepted, type TransitionService } from "./transitions.js";
import { admission, type RequestFacts, type Restrictions, type SessionPolicy, type SignInLog } from "./sessionPolicy.js";
import type { SignInEventKind } from "./schema.js";

export interface IssuedSession {
  token: string;
  csrfToken: string;
  absoluteExpiresAt: Date;
}

export interface SessionState {
  sessionId: string;
  userId: number;
  userPublicId: string;
  role: UserRole;
  userStatus: UserStatus;
  live: boolean;
  revokedAt: Date | null;
  /** Increment 17: null unless the recorded proof is accepted for the account's effective method (acceptedProofs). */
  mfaVerifiedAt: Date | null;
  stepUpAt: Date | null;
  mfaProof: MfaProof | null;
  stepUpProof: MfaProof | null;
  absoluteExpiresAt: Date;
  authMethod: AuthMethod;
  /** Increment 23 (M3): this session's pending method (both null or both set). */
  mfaPendingKind: MfaPendingKind | null;
  mfaPendingMethod: MfaMethod | null;
  /** Increment 23 (M1): the factor family of the accepted step-up (null when no accepted step-up). */
  stepUpFactor: StepUpFactor | null;
}

/**
 * Increment 17 (R1, R10): the session's MFA / step-up timestamps as AUTHORITY. A timestamp counts only with a recorded
 * proof that is accepted for the account's CURRENT effective method on this session (proofAccepted): an e-mail proof
 * is worthless once the account is an administrator, external, or set to `authenticator`, and on any non-local
 * session; a NULL proof never counts. Every reader that hands timestamps to other modules goes through this.
 */
/**
 * Increment 23 (review F2): the step-up factor as read back. It counts only when it agrees with the accepted
 * step-up proof (`email_code` ⇔ `email`; `totp`/`passkey`/`recovery_code` ⇔ `strong`). On any disagreement, for
 * example a row written by an older build that updated `step_up_proof` but left a stale factor, it is NULL
 * (fails closed: the self-change step-up check then refuses).
 */
export function acceptedStepUpFactor(factor: StepUpFactor | null | undefined, proof: MfaProof | null | undefined): StepUpFactor | null {
  if (!factor || !proof || !(STEP_UP_FACTORS as readonly string[]).includes(factor)) return null;
  return (factor === "email_code") === (proof === "email") ? factor : null;
}

export function acceptedProofs(
  session: Pick<UserSessionRow, "mfaVerifiedAt" | "stepUpAt" | "authMethod"> & Partial<Pick<UserSessionRow, "mfaProof" | "stepUpProof" | "mfaPendingKind" | "mfaPendingMethod">>,
  user: Pick<UserRow, "role"> & Partial<Pick<UserRow, "authSource" | "mfaMethod" | "mfaChoicePendingSince">>,
): { mfaVerifiedAt: Date | null; stepUpAt: Date | null; mfaProof: MfaProof | null; stepUpProof: MfaProof | null } {
  // Increment 23 (D3.3): session-aware — a choosing account's session is judged by the method it chose.
  const effective = session.authMethod === "local" ? sessionMethodOf(user, session) : "authenticator";
  const mfaOk = session.mfaVerifiedAt !== null && proofAccepted(session.mfaProof, effective, session.authMethod);
  const stepOk = mfaOk && session.stepUpAt !== null && proofAccepted(session.stepUpProof, effective, session.authMethod);
  return {
    mfaVerifiedAt: mfaOk ? session.mfaVerifiedAt : null,
    stepUpAt: stepOk ? session.stepUpAt : null,
    mfaProof: mfaOk ? (session.mfaProof ?? null) : null,
    stepUpProof: stepOk ? (session.stepUpProof ?? null) : null,
  };
}

/** Increment 23 (D3.3): the session-aware effective method of a (possibly partial) row pair; fail-safe defaults. */
export function sessionMethodOf(
  user: Pick<UserRow, "role"> & Partial<Pick<UserRow, "authSource" | "mfaMethod" | "mfaChoicePendingSince">>,
  session: Partial<Pick<UserSessionRow, "authMethod" | "mfaPendingKind" | "mfaPendingMethod">> | null | undefined,
): MfaMethod {
  if (!session) return effectiveMethodOf(user);
  return sessionEffectiveMfaMethod(
    { role: user.role, authSource: user.authSource ?? "entra", mfaMethod: user.mfaMethod ?? "authenticator", mfaChoicePendingSince: user.mfaChoicePendingSince ?? null },
    session,
  );
}

/** Increment 17 (R6/R10): a later e-mail proof never re-labels a strong session; a strong proof upgrades it. */
export function combineProof(previous: MfaProof | null | undefined, next: MfaProof): MfaProof {
  return previous === "strong" || next === "strong" ? "strong" : "email";
}

/** Port at `deps.services.assurance.invalidateEmailCodesInTx` (assurance maintainer). Absent in isolated harnesses. */
type EmailCodeInvalidationPort = { invalidateEmailCodesInTx?: (tx: Tx, input: { userId: number; sessionIds?: readonly string[] }) => Promise<number> };

export interface SessionListItem {
  sessionId: string;
  current: boolean;
  createdAt: Date;
  lastSeenAt: Date;
  expiresAt: Date;
  deviceSummary: string | null;
  authMethod: AuthMethod;
  country: string | null;
  /** The address the session signed in from (own sessions only; decrypted server-side). */
  ipAddress: string | null;
}

/** Revocation reason → sign-in log kind. */
export function signInKindForReason(reason: string): SignInEventKind {
  if (reason === "logout" || reason === "user_revoked" || reason === "user_revoked_others") return "sign_out";
  if (reason === "idle_timeout" || reason === "absolute_timeout") return "expiry";
  return "forced_end";
}

/** Refusal of a new session by the restrictions (raised inside the login transaction; logged after rollback). */
export const sessionRestricted = (reasonCode: "RESTRICTION_IP" | "RESTRICTION_COUNTRY") =>
  new DomainError("FORBIDDEN", "SESSION_RESTRICTED", "Sign-in is not allowed from your current network or location. Contact your administrator.", {
    restriction: reasonCode,
  });

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;
const LAST_SEEN_WRITE_INTERVAL_MS = 60 * 1000;
const END_BATCH = 1000;
/**
 * device_summary marker of a service-internal ops session (openOpsSession). deviceSummary() only ever yields
 * "<Browser> on <OS>", so no user agent can produce it; the resolver also refuses such rows outright.
 */
export const OPS_SESSION_MARKER = "ops:demo_seed";
const OPS_SESSION_TTL_MS = 10 * 60 * 1000;
/** Steps an ops session for a not-yet-enrolled demo_seed account may skip (the human enrols at first sign-in). */
const OPS_WAIVABLE_STEPS: ReadonlySet<TransitionStep> = new Set(["enroll_mfa", "acknowledge_recovery_codes", "change_password", "complete_onboarding", "accept_policy"]);
const csrfAad = (publicId: string) => `user_sessions.csrf:${publicId}`;
const ipAad = (publicId: string) => `user_sessions.ip:${publicId}`;

export const sessionNotCurrent = () =>
  new DomainError("UNAUTHENTICATED", "SESSION_NOT_CURRENT", "Your session has ended. Please sign in again.");

export function createSessionService(deps: ModuleDeps, transitions: TransitionService, centre: { policy: SessionPolicy; log: SignInLog }) {
  const db = (tx?: DbOrTx) => tx ?? deps.db;

  /*
   * Session policy (idle/absolute), read on every use so policy changes affect existing sessions. Inside a
   * transaction the read goes through THAT transaction's connection (readSetting(..., tx)) — never through the
   * settings pool while a connection is held (one-connection pools would deadlock — review ID-06).
   */
  async function policy(tx?: DbOrTx, role?: UserRole, loaded?: Restrictions) {
    const t = tx as Tx | undefined;
    const [idleMinutes, absoluteHours, restrictions] = await Promise.all([
      readSetting(deps.settings, SESSION_IDLE_MINUTES, t),
      readSetting(deps.settings, SESSION_ABSOLUTE_HOURS, t),
      loaded ?? (role ? centre.policy.load(tx) : null),
    ]);
    // Increment 04: per-role lifetimes replace the global settings for that role while restrictions are on.
    const perRole = role && restrictions?.enabled && !centre.policy.breakGlass() ? restrictions : null;
    const idle = (perRole && role ? perRole.idleMinutes[role] : null) ?? idleMinutes;
    const absolute = (perRole && role ? perRole.absoluteHours[role] : null) ?? absoluteHours;
    return { idleMs: idle * 60_000, absoluteMs: absolute * 3_600_000 };
  }

  /** Sign-in log row for every session ended by revoke()/revokeAllForUser()/resolver expiry. */
  function endEvents(rows: { publicId: string; userId: number; role: UserRole; authMethod: AuthMethod; deviceSummary: string | null }[], reason: string, actorUserId?: number) {
    // Explicit actor (session centre) wins; otherwise the request's resolved actor.
    const actor = actorUserId !== undefined ? { userId: actorUserId } : getRequestContext()?.actor;
    const kind = signInKindForReason(reason);
    // Rows describe OTHER sessions: never stamp them with the caller's address/country.
    const facts: RequestFacts | undefined = kind === "forced_end" || kind === "expiry" ? { ip: null, country: null } : undefined;
    return rows.map((row) => ({
      kind,
      reasonCode: reason.toUpperCase().slice(0, 40),
      userId: row.userId,
      role: row.role,
      authMethod: row.authMethod,
      sessionPublicId: row.publicId,
      deviceSummary: row.deviceSummary === OPS_SESSION_MARKER ? null : row.deviceSummary,
      actorUserId: kind === "forced_end" && actor && actor.userId !== row.userId ? actor.userId : null,
      ...(facts ? { facts } : {}),
    }));
  }

  type EndRow = { id: number; publicId: string; userId: number; role: UserRole; authMethod: AuthMethod; deviceSummary: string | null };

  /**
   * Increment 17 (R3): ending a session retires its outstanding e-mail codes and purges their queued mail, in the
   * same transaction, AFTER the user/session locks (assurance rows come last in the lock order). Grouped per user.
   * Verification and the pre-handoff guard also re-check session liveness, so this is defence in depth.
   */
  async function invalidateEmailCodes(tx: Tx, rows: readonly EndRow[]): Promise<void> {
    const port = (deps.services as unknown as { assurance?: EmailCodeInvalidationPort }).assurance?.invalidateEmailCodesInTx;
    if (typeof port !== "function") return;
    const byUser = new Map<number, string[]>();
    for (const row of rows) byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), row.publicId]);
    for (const [userId, sessionIds] of [...byUser.entries()].sort((a, b) => a[0] - b[0])) {
      await port.call((deps.services as unknown as { assurance: EmailCodeInvalidationPort }).assurance, tx, { userId, sessionIds });
    }
  }

  /**
   * Ends every unrevoked session matching `condition`, in id-ordered batches until none remain (no silent
   * cap). Inside a transaction the batch is locked FOR UPDATE first, so every selected row is really ended by
   * this call and logged exactly once; outside a transaction each row is ended by its own compare-and-set
   * update and logged only when that update changed it (idempotent under concurrency).
   */
  async function endWhere(tx: DbOrTx, condition: SQL | undefined, reason: string, inTx: boolean, onRow?: (row: EndRow) => void, actorUserId?: number): Promise<number> {
    let lastId = 0;
    let ended = 0;
    for (;;) {
      // Only user_sessions rows are locked (a role condition is a non-locking subquery on users), so this never
      // takes users locks out of the canonical ascending order.
      const query = tx
        .select({ id: userSessions.id, publicId: userSessions.publicId, userId: userSessions.userId, authMethod: userSessions.authMethod, deviceSummary: userSessions.deviceSummary })
        .from(userSessions)
        .where(and(condition, isNull(userSessions.revokedAt), gt(userSessions.id, lastId)))
        .orderBy(asc(userSessions.id))
        .limit(END_BATCH);
      const locked = inTx ? await query.for("update") : await query;
      if (locked.length === 0) break;
      const owners = await tx.select({ id: users.id, role: users.role }).from(users).where(inArray(users.id, [...new Set(locked.map((r) => r.userId))]));
      const roleOf = new Map(owners.map((o) => [o.id, o.role]));
      const rows: EndRow[] = locked.map((r) => ({ ...r, role: roleOf.get(r.userId) ?? "customer" }));
      lastId = rows[rows.length - 1]!.id;
      const now = deps.clock.now();
      const done: EndRow[] = [];
      if (inTx) {
        await tx.update(userSessions).set({ revokedAt: now, revokeReason: reason.slice(0, 40) }).where(inArray(userSessions.id, rows.map((r) => r.id)));
        done.push(...rows);
      } else {
        for (const row of rows) {
          const [result] = (await tx
            .update(userSessions)
            .set({ revokedAt: now, revokeReason: reason.slice(0, 40) })
            .where(and(eq(userSessions.id, row.id), isNull(userSessions.revokedAt)))) as unknown as [{ affectedRows?: number }];
          if ((result?.affectedRows ?? 0) === 1) done.push(row);
        }
      }
      ended += done.length;
      done.forEach((row) => onRow?.(row));
      if (inTx && done.length > 0) await invalidateEmailCodes(tx as Tx, done);
      const events = endEvents(done, reason, actorUserId);
      if (inTx) await centre.log.recordMany(events, tx as Tx);
      else for (const event of events) await centre.log.note(event);
      if (rows.length < END_BATCH) break;
    }
    return ended;
  }

  /** Live = not revoked, not idle-expired, not absolute-expired (stored OR current policy), user active. */
  function isLive(
    session: UserSessionRow,
    user: Pick<UserRow, "status"> & Partial<Pick<UserRow, "trashedAt" | "purgedAt">>,
    now: Date,
    p: { idleMs: number; absoluteMs: number },
  ): boolean {
    if (session.revokedAt !== null) return false;
    if (user.status !== "active") return false;
    // Increment 09 (D2): a trashed or tombstoned account never has a live session (defence in depth: trash also
    // suspends and revokes; this holds even if a row was edited out of band).
    if ((user.trashedAt ?? null) !== null || (user.purgedAt ?? null) !== null) return false;
    const t = now.getTime();
    if (t >= session.absoluteExpiresAt.getTime()) return false;
    if (t >= session.authenticatedAt.getTime() + p.absoluteMs) return false;
    if (t - session.lastSeenAt.getTime() > p.idleMs) return false;
    return true;
  }

  function issued(publicId: string, token: string, csrfSecret: string, absoluteExpiresAt: Date): IssuedSession {
    return { token, csrfToken: deriveSessionCsrfToken(publicId, csrfSecret), absoluteExpiresAt };
  }

  async function sessionRow(tx: DbOrTx, sessionId: string, forUpdate: boolean | "share" = false): Promise<UserSessionRow | null> {
    const query = tx.select().from(userSessions).where(eq(userSessions.publicId, sessionId)).limit(1);
    const mode = forUpdate === "share" ? "share" : forUpdate ? "update" : null;
    const rows = mode ? await (query as unknown as { for(mode: "update" | "share"): Promise<UserSessionRow[]> }).for(mode) : await query;
    return rows[0] ?? null;
  }

  /**
   * Rotation, optionally recording a proof. The ONLY writer of mfa_proof / step_up_proof on an existing session
   * (R10), under the session row lock. Token rotation alone never touches the proof (it survives rotation).
   *  - `mfa`: mfaVerifiedAt = now, mfa_proof = combineProof(old, proof).
   *  - `step_up`: as `mfa`, plus stepUpAt = now and step_up_proof = proof (a strong step-up therefore also upgrades
   *    mfa_proof; an e-mail step-up never downgrades a strong mfa_proof).
   */
  async function rotateWith(sessionId: string, mark: { kind: "mfa" | "step_up"; proof: MfaProof; factor?: StepUpFactor | undefined } | null, tx?: Tx): Promise<IssuedSession> {
    const run = async (t: Tx) => {
      const row = await sessionRow(t, sessionId, true);
      const now = deps.clock.now();
      if (!row || row.revokedAt !== null || row.absoluteExpiresAt.getTime() <= now.getTime()) throw sessionNotCurrent();
      if (mark && mark.proof === "email" && row.authMethod !== "local") {
        // R9: e-mail proof is never recorded on an Entra session (assurance refuses earlier; fail closed here too).
        throw new DomainError("FORBIDDEN", "FACTOR_NOT_ALLOWED", "This verification method is not available for this sign-in.");
      }
      // Increment 23 (M1): a step-up also records its factor family (NULL when the caller did not say).
      const patch: Partial<Pick<UserSessionRow, "mfaVerifiedAt" | "stepUpAt" | "mfaProof" | "stepUpProof" | "stepUpFactor">> = mark
        ? {
            mfaVerifiedAt: now,
            mfaProof: combineProof(row.mfaVerifiedAt !== null ? row.mfaProof : null, mark.proof),
            ...(mark.kind === "step_up" ? { stepUpAt: now, stepUpProof: mark.proof, stepUpFactor: stepUpFactorOf(mark) } : {}),
          }
        : {};
      const token = randomToken(32);
      const csrfSecret = randomToken(32);
      await t
        .update(userSessions)
        .set({
          ...patch,
          tokenHash: deps.crypto.hashToken(token),
          csrfSecretEnc: deps.crypto.encrypt(csrfSecret, csrfAad(row.publicId)),
          rotatedAt: now,
          lastSeenAt: now,
        })
        .where(eq(userSessions.id, row.id));
      return issued(row.publicId, token, csrfSecret, row.absoluteExpiresAt);
    };
    return tx ? run(tx) : deps.db.transaction(run);
  }

  /** Increment 23 (M1): the family must agree with the proof (an e-mail code is never `strong`); else NULL. */
  function stepUpFactorOf(mark: { proof: MfaProof; factor?: StepUpFactor | undefined }): StepUpFactor | null {
    if (mark.factor === undefined || !(STEP_UP_FACTORS as readonly string[]).includes(mark.factor)) return null;
    return (mark.factor === "email_code") === (mark.proof === "email") ? mark.factor : null;
  }

  /** Ops sessions exist only outside production, and only for accounts provisioned by the demo seeder. */
  function opsSessionAllowed(user: Pick<UserRow, "origin" | "status">): boolean {
    return deps.config.deploymentProfile !== "production" && user.origin === "demo_seed" && user.status === "active";
  }

  /** Transitional: until every caller passes `proof`, a missing proof is recorded as strong (logged, never silent). */
  /** Increment 17 (R10): every caller states what the session proved. Missing or unknown ⇒ refused (never assumed). */
  function proofOf(opts: { proof: MfaProof }): MfaProof {
    if (opts?.proof === "strong" || opts?.proof === "email") return opts.proof;
    deps.logger.warn("identity.session.proof_invalid", {});
    throw new Error("identity.sessions: proof required"); // programming error → generic 500, nothing marked
  }

  const service = {
    policy,

    /**
     * Current idle policy plus this session's effective absolute expiry (stored expiry or current policy,
     * whichever is sooner) — what identity.me reports so the client can warn before expiry.
     */
    async timing(sessionId: string, opts: { tx?: DbOrTx } = {}): Promise<{ idleTimeoutSeconds: number; absoluteExpiresAt: Date } | null> {
      const [joined] = await db(opts.tx)
        .select({ row: userSessions, role: users.role })
        .from(userSessions)
        .innerJoin(users, eq(users.id, userSessions.userId))
        .where(eq(userSessions.publicId, sessionId))
        .limit(1);
      if (!joined) return null;
      const row = joined.row;
      const p = await policy(opts.tx, joined.role);
      return {
        idleTimeoutSeconds: Math.floor(p.idleMs / 1000),
        absoluteExpiresAt: new Date(Math.min(row.absoluteExpiresAt.getTime(), row.authenticatedAt.getTime() + p.absoluteMs)),
      };
    },

    /**
     * Service-internal (ops scripts only; never on tRPC/HTTP): a short-lived FULL principal for a
     * demo_seed account so the seeder can call module services that run sessions.assertCurrent.
     * Refused in production and for any account not provisioned with reason demo_seed. The bearer token
     * is never returned (its hash is of a discarded random value) and the resolver refuses ops rows, so
     * the session cannot be presented over HTTP. Audited `identity.session.ops_opened` in the same tx.
     * Callers revoke it with sessions.revoke(sessionId, "demo_seed_complete") when done.
     */
    async openOpsSession(userId: number, opts: { reason: "demo_seed"; tx?: Tx }): Promise<SessionPrincipal> {
      if (opts.reason !== "demo_seed") throw new DomainError("FORBIDDEN", "OPS_SESSION_FORBIDDEN", "Ops sessions are not available.");
      if (deps.config.deploymentProfile === "production") {
        throw new DomainError("FORBIDDEN", "OPS_SESSION_FORBIDDEN", "Ops sessions are not available in production.");
      }
      const run = async (tx: Tx): Promise<SessionPrincipal> => {
        const [user] = await tx.select().from(users).where(eq(users.id, userId)).limit(1).for("update");
        if (!user || !opsSessionAllowed(user)) {
          throw new DomainError("FORBIDDEN", "OPS_SESSION_FORBIDDEN", "Ops sessions are only available for demo accounts.");
        }
        const now = deps.clock.now();
        // Increment 25 (D10.3): no session for a non-administrator while a factory reset holds the gate.
        if (user.role !== "admin") await assertFactoryResetNotHeld(tx, now);
        const csrfSecret = randomToken(32);
        const publicId = ulid(now.getTime());
        await tx.insert(userSessions).values({
          publicId,
          userId: user.id,
          tokenHash: deps.crypto.hashToken(randomToken(32)),
          csrfSecretEnc: deps.crypto.encrypt(csrfSecret, csrfAad(publicId)),
          authMethod: "local",
          authenticatedAt: now,
          lastSeenAt: now,
          absoluteExpiresAt: new Date(now.getTime() + OPS_SESSION_TTL_MS),
          mfaVerifiedAt: now,
          stepUpAt: now,
          mfaProof: "strong",
          stepUpProof: "strong",
          deviceSummary: OPS_SESSION_MARKER,
        });
        const pendingSteps = (await transitions.derive(user, { mfaVerifiedAt: now, mfaProof: "strong", authMethod: "local" }, tx)).filter((step) => !OPS_WAIVABLE_STEPS.has(step));
        if (pendingSteps.length > 0) {
          throw new DomainError("CONFLICT", "OPS_SESSION_NOT_READY", "The demo account is not ready for an ops session.");
        }
        await deps.audit.record(
          {
            category: "security",
            eventName: "identity.session.ops_opened",
            action: "create",
            outcome: "completed",
            actor: { role: "system" },
            resource: { type: "session", publicId },
            attributes: { reason: opts.reason, user_public_id: user.publicId, ttl_seconds: OPS_SESSION_TTL_MS / 1000 },
          },
          tx,
        );
        return {
          sessionId: publicId,
          userId: user.id,
          userPublicId: user.publicId,
          role: user.role,
          state: "full",
          pendingSteps: [],
          authMethod: "local",
          authenticatedAt: now,
          mfaVerifiedAt: now,
          stepUpAt: now,
          csrfSecret,
        };
      };
      return opts.tx ? run(opts.tx) : deps.db.transaction(run);
    },

    /** Creates a new session row for a freshly authenticated user. Call inside the login transaction. */
    async create(
      tx: Tx,
      user: Pick<UserRow, "id" | "role">,
      options: { authMethod: AuthMethod; userAgent?: string; mfaVerifiedAt?: Date | null },
    ): Promise<{ sessionId: string; issued: IssuedSession }> {
      const now = deps.clock.now();
      // Increment 25 (D10.3): no session for a non-administrator while a factory reset holds the gate.
      if (user.role !== "admin") await assertFactoryResetNotHeld(tx, now);
      const restrictions = await centre.policy.load(tx);
      const facts = centre.policy.requestFacts();
      const refusal = admission(restrictions, user.role, facts.ip, facts.country, centre.policy.breakGlass());
      if (refusal) throw sessionRestricted(refusal);
      const p = await policy(tx, user.role, restrictions);
      const token = randomToken(32);
      const csrfSecret = randomToken(32);
      const absoluteExpiresAt = new Date(now.getTime() + p.absoluteMs);
      const publicId = ulid(now.getTime());
      await tx.insert(userSessions).values({
        publicId,
        userId: user.id,
        tokenHash: deps.crypto.hashToken(token),
        csrfSecretEnc: deps.crypto.encrypt(csrfSecret, csrfAad(publicId)),
        authMethod: options.authMethod,
        authenticatedAt: now,
        lastSeenAt: now,
        absoluteExpiresAt,
        mfaVerifiedAt: options.mfaVerifiedAt ?? null,
        // Increment 17: a session born verified is an Entra session with trusted MFA (strong) — never e-mail.
        mfaProof: options.mfaVerifiedAt ? "strong" : null,
        deviceSummary: deviceSummary(options.userAgent),
        ipAddressEnc: facts.ip ? deps.crypto.encrypt(facts.ip, ipAad(publicId)) : null,
        country: facts.country,
      });
      await centre.log.record(
        { kind: "success", userId: user.id, role: user.role, authMethod: options.authMethod, sessionPublicId: publicId, deviceSummary: deviceSummary(options.userAgent), facts },
        tx,
      );
      // Concurrent-session limit: the newest sessions win; the oldest live ones beyond the limit are ended.
      const max = restrictions.enabled && !centre.policy.breakGlass() ? restrictions.maxConcurrentPerUser : null;
      if (max !== null && max > 0) {
        // Effective liveness in SQL (current per-role policy), newest `max` kept (the new session included),
        // every other live session ended through endWhere — batched, no total cap. The users row lock taken
        // by the login transaction serialises concurrent sign-ins of this user.
        const live = and(
          eq(userSessions.userId, user.id),
          isNull(userSessions.revokedAt),
          gt(userSessions.absoluteExpiresAt, now),
          gt(userSessions.lastSeenAt, new Date(now.getTime() - p.idleMs)),
          gt(userSessions.authenticatedAt, new Date(now.getTime() - p.absoluteMs)),
          or(isNull(userSessions.deviceSummary), ne(userSessions.deviceSummary, OPS_SESSION_MARKER)),
        );
        const keep = await tx
          .select({ id: userSessions.id })
          .from(userSessions)
          .where(live)
          .orderBy(desc(userSessions.lastSeenAt), desc(userSessions.id))
          .limit(max);
        const keepIds = keep.map((row) => row.id);
        await endWhere(tx, and(live, keepIds.length > 0 ? notInArray(userSessions.id, keepIds) : undefined), "concurrency_limit", true);
      }
      return { sessionId: publicId, issued: issued(publicId, token, csrfSecret, absoluteExpiresAt) };
    },

    rotate: (sessionId: string, opts: { tx?: Tx } = {}) => rotateWith(sessionId, null, opts.tx),
    /** Increment 17 (R10): `proof` is what the session just proved (`strong` = app/passkey/recovery/Entra MFA). */
    markMfaVerified: (sessionId: string, opts: { tx?: Tx; proof: MfaProof }) => rotateWith(sessionId, { kind: "mfa", proof: proofOf(opts) }, opts.tx),
    /** Increment 23 (M1): `factor` = the family that proved it (totp | passkey | recovery_code | email_code). */
    markStepUp: (sessionId: string, opts: { tx?: Tx; proof: MfaProof; factor?: StepUpFactor }) => rotateWith(sessionId, { kind: "step_up", proof: proofOf(opts), factor: opts.factor }, opts.tx),

    /**
     * Increment 23 (D5.6, L4): the session KEPT after a self-service method change, inside the commit transaction.
     * Rotates the token and CSRF secret (anti-fixation), sets `mfa_proof` to the proof just made for the new factor
     * (replacing, not combining: the old method's proof no longer describes this account), clears the step-up proof,
     * time and factor and the pending value. The sign-in time and absolute expiry are never touched.
     */
    async keepAfterMethodChange(sessionId: string, opts: { tx: Tx; proof: MfaProof }): Promise<IssuedSession> {
      const proof = proofOf(opts);
      const row = await sessionRow(opts.tx, sessionId, true);
      const now = deps.clock.now();
      if (!row || row.revokedAt !== null || row.absoluteExpiresAt.getTime() <= now.getTime() || row.authMethod !== "local") throw sessionNotCurrent();
      const token = randomToken(32);
      const csrfSecret = randomToken(32);
      await opts.tx.update(userSessions).set({
        mfaVerifiedAt: now, mfaProof: proof, stepUpAt: null, stepUpProof: null, stepUpFactor: null,
        mfaPendingKind: null, mfaPendingMethod: null,
        tokenHash: deps.crypto.hashToken(token), csrfSecretEnc: deps.crypto.encrypt(csrfSecret, csrfAad(row.publicId)),
        rotatedAt: now, lastSeenAt: now,
      }).where(eq(userSessions.id, row.id));
      return issued(row.publicId, token, csrfSecret, row.absoluteExpiresAt);
    },

    /** Ends one session. Without `tx` it opens its own transaction (sign-out, resolver expiry) so R3 invalidation runs. */
    async revoke(sessionId: string, reason: string, opts: { tx?: Tx } = {}): Promise<void> {
      if (opts.tx) await endWhere(opts.tx, eq(userSessions.publicId, sessionId), reason, true);
      else await deps.db.transaction((t) => endWhere(t, eq(userSessions.publicId, sessionId), reason, true));
    },

    async revokeAllForUser(userId: number, opts: { exceptSessionId?: string; reason: string; tx?: Tx; actorUserId?: number }): Promise<number> {
      const conditions = [eq(userSessions.userId, userId), isNull(userSessions.revokedAt)];
      if (opts.exceptSessionId) conditions.push(ne(userSessions.publicId, opts.exceptSessionId));
      // Review L3: without a caller transaction, open one so ending sessions always retires their e-mail codes.
      if (opts.tx) return endWhere(opts.tx, and(...conditions), opts.reason, true, undefined, opts.actorUserId);
      return deps.db.transaction((t) => endWhere(t, and(...conditions), opts.reason, true, undefined, opts.actorUserId));
    },

    /**
     * Increment 17 (R10, R16): ends EVERY session of the user (no exception) inside `tx`, holding the users row lock
     * first (user → session order), so a concurrent sign-in / proof write for this user serialises behind it.
     * Retires outstanding e-mail codes through the shared session-ending routine. Used by method change, promotion,
     * Entra linking and host recovery. (revokeAny ends ONE session without the owner lock: ending is monotonic and
     * takes only the session row, so it cannot invert the lock order.)
     */
    async revokeAllForUserLockedInTx(tx: Tx, userId: number, reason: string, actorUserId?: number): Promise<number> {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).limit(1).for("update");
      return endWhere(tx, and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt)), reason, true, undefined, actorUserId);
    },

    /** Package D: ends every live CUSTOMER session (bounded batches). Caller authorises + audits in `tx`. */
    async revokeAllCustomers(reason: string, tx: Tx, actorUserId?: number): Promise<number> {
      const customers = tx.select({ id: users.id }).from(users).where(eq(users.role, "customer"));
      return endWhere(tx, and(inArray(userSessions.userId, customers), gt(userSessions.absoluteExpiresAt, deps.clock.now())), reason, true, undefined, actorUserId);
    },

    /** Package D: ends one session of any user (admin). Returns the row it ended, or null when none was live. */
    async revokeAny(sessionId: string, reason: string, tx: Tx, actorUserId?: number): Promise<{ userId: number } | null> {
      let owner: number | null = null;
      const ended = await endWhere(tx, eq(userSessions.publicId, sessionId), reason, true, (row) => (owner = row.userId), actorUserId);
      return ended === 1 && owner !== null ? { userId: owner } : null;
    },

    isLive,
    ipOf(row: Pick<UserSessionRow, "publicId" | "ipAddressEnc">): string | null {
      if (!row.ipAddressEnc) return null;
      try {
        return deps.crypto.decrypt(row.ipAddressEnc, ipAad(row.publicId));
      } catch {
        return null;
      }
    },

    /**
     * Increment 17 port (assurance, R3/R8): may this session receive / redeem an e-mail code? True only when the
     * session is live (same liveness rules as assertCurrent; no CSRF here), belongs to `userId`, is a LOCAL-password
     * session (not an ops session), and the live account is active, local, verified-address, with an effective method
     * that allows e-mail. Plain read; callers re-check under their own locks. Never throws for unknown input.
     */
    async isEmailCodeSessionLive(dbOrTx: DbOrTx, input: { sessionId: string; userId: number; purpose?: string }): Promise<boolean> {
      if (typeof input.sessionId !== "string" || input.sessionId.length === 0 || input.sessionId.length > 64) return false;
      if (!Number.isSafeInteger(input.userId)) return false;
      const [joined] = await dbOrTx
        .select({ session: userSessions, user: users })
        .from(userSessions)
        .innerJoin(users, eq(users.id, userSessions.userId))
        .where(and(eq(userSessions.publicId, input.sessionId), eq(userSessions.userId, input.userId), liveUserPredicate()))
        .limit(1);
      if (!joined) return false;
      const { session, user } = joined;
      if (session.deviceSummary === OPS_SESSION_MARKER) return false;
      if (session.authMethod !== "local" || user.authSource !== "local" || user.status !== "active") return false;
      if (user.emailVerifiedAt === null) return false;
      if (input.purpose === "method_change") {
        // Increment 23 (M3): a method-change code proves the TARGET — only a customer's session with a self_change
        // pending value whose target is e-mail-capable may receive one.
        if (user.role !== "customer" || session.mfaPendingKind !== "self_change") return false;
        if (session.mfaPendingMethod !== "email" && session.mfaPendingMethod !== "both") return false;
      } else if (sessionMethodOf(user, session) === "authenticator") return false;
      // Review L1: a verified Entra link makes the account external — no e-mail codes.
      const [link] = await dbOrTx
        .select({ id: ssoIdentities.id })
        .from(ssoIdentities)
        .where(and(eq(ssoIdentities.userId, user.id), eq(ssoIdentities.provider, "entra"), isNotNull(ssoIdentities.verifiedAt)))
        .limit(1);
      if (link) return false;
      return isLive(session, user, deps.clock.now(), await policy(dbOrTx, user.role));
    },

    async getState(sessionId: string, opts: { tx?: DbOrTx } = {}): Promise<SessionState | null> {
      const [joined] = await db(opts.tx)
        .select({ session: userSessions, user: users })
        .from(userSessions)
        .innerJoin(users, eq(users.id, userSessions.userId))
        .where(eq(userSessions.publicId, sessionId))
        .limit(1);
      if (!joined) return null;
      const p = await policy(opts.tx, joined.user.role);
      return {
        sessionId,
        userId: joined.user.id,
        userPublicId: joined.user.publicId,
        role: joined.user.role,
        userStatus: joined.user.status,
        live: isLive(joined.session, joined.user, deps.clock.now(), p),
        revokedAt: joined.session.revokedAt,
        ...acceptedProofs(joined.session, joined.user),
        absoluteExpiresAt: joined.session.absoluteExpiresAt,
        authMethod: joined.session.authMethod,
        mfaPendingKind: joined.session.mfaPendingKind ?? null,
        mfaPendingMethod: joined.session.mfaPendingMethod ?? null,
        stepUpFactor: acceptedProofs(joined.session, joined.user).stepUpAt ? (joined.session.stepUpFactor ?? null) : null,
      };
    },

    /**
     * Locks users row then session row; rejects stale principals (revoked/expired/inactive, role or CSRF
     * secret changed by an in-flight rotation). Returns the PERSISTED authority re-derived inside tx.
     */
    async assertCurrent(
      principal: SessionPrincipal,
      tx: Tx,
      opts: { lock?: "update" | "share" } = {},
    ): Promise<{ pendingSteps: TransitionStep[]; role: UserRole; stepUpAt: Date | null; mfaVerifiedAt: Date | null; mfaProof: MfaProof | null; stepUpProof: MfaProof | null; stepUpFactor: StepUpFactor | null }> {
      const lock = opts.lock ?? "update";
      const [user] = await tx.select().from(users).where(eq(users.id, principal.userId)).limit(1).for(lock);
      const row = await sessionRow(tx, principal.sessionId, lock === "share" ? "share" : true);
      if (!user || !row || row.userId !== user.id) throw sessionNotCurrent();
      if (!isLive(row, user, deps.clock.now(), await policy(tx, user.role))) throw sessionNotCurrent();
      if (user.role !== principal.role) throw sessionNotCurrent();
      if (row.authMethod !== principal.authMethod) throw sessionNotCurrent();
      let secret: string;
      try {
        secret = deps.crypto.decrypt(row.csrfSecretEnc, csrfAad(row.publicId));
      } catch {
        throw sessionNotCurrent();
      }
      if (secret !== principal.csrfSecret) throw sessionNotCurrent();
      let pendingSteps = await transitions.derive(user, row, tx);
      if (row.deviceSummary === OPS_SESSION_MARKER) {
        if (!opsSessionAllowed(user)) throw sessionNotCurrent();
        pendingSteps = pendingSteps.filter((step) => !OPS_WAIVABLE_STEPS.has(step));
      }
      const proofs = acceptedProofs(row, user);
      return {
        pendingSteps, role: user.role, stepUpAt: proofs.stepUpAt, mfaVerifiedAt: proofs.mfaVerifiedAt, mfaProof: proofs.mfaProof, stepUpProof: proofs.stepUpProof,
        // Increment 23 (M1): the step-up's factor family, only while the step-up itself is accepted.
        stepUpFactor: proofs.stepUpAt ? acceptedStepUpFactor(row.stepUpFactor, proofs.stepUpProof) : null,
      };
    },

    /**
     * Increment 12 (D2): the narrow gate for procedures a REMEDIATION session may call (the welcome wizard runner).
     * Inside `tx`: users row (FOR SHARE by default, FOR UPDATE with `lock: "update"`) then the session row, the
     * same liveness/role/auth-method/CSRF checks as assertCurrent, then the pending steps RE-DERIVED from
     * authoritative state (so MFA / SSO assurance is the live one, not the request's snapshot). The first pending
     * step must be one of `allowed`; otherwise FORBIDDEN TRANSITION_STEP_NOT_AVAILABLE. A stale session is
     * UNAUTHENTICATED SESSION_NOT_CURRENT.
     */
    async assertCurrentStepInTx(
      principal: SessionPrincipal,
      allowed: readonly TransitionStep[],
      tx: Tx,
      opts: { lock?: "update" | "share" } = {},
    ): Promise<{ pendingSteps: TransitionStep[]; role: UserRole; mfaVerifiedAt: Date | null }> {
      const current = await service.assertCurrent(principal, tx, { lock: opts.lock ?? "share" });
      const first = current.pendingSteps[0];
      if (first === undefined || !allowed.includes(first)) throw forbidden("TRANSITION_STEP_NOT_AVAILABLE");
      return { pendingSteps: current.pendingSteps, role: current.role, mfaVerifiedAt: current.mfaVerifiedAt };
    },

    /**
     * Server-side only (background jobs acting for the session that requested them; never tRPC/HTTP).
     * Re-hydrates the FULL principal of a session that is live right now, with the same liveness rules as
     * assertCurrent (user active, idle/absolute policy, not revoked, role and auth method from the persisted
     * rows, real CSRF secret) so the result passes assertCurrent inside the job's own transaction. Refuses
     * (SESSION_NOT_CURRENT) a session that is not live or does not belong to `expectedUserId`, and
     * (ACCOUNT_STEP_PENDING) one with pending account steps. Does not touch lastSeenAt (a job is not
     * user activity). With `tx`, locks users then the session row (assertCurrent's order). Never logs the secret.
     */
    async principalForJob(sessionId: string, expectedUserId: number, opts: { tx?: Tx } = {}): Promise<SessionPrincipal> {
      const lock = opts.tx !== undefined;
      const conn = db(opts.tx);
      if (typeof sessionId !== "string" || sessionId.length === 0 || !Number.isSafeInteger(expectedUserId)) throw sessionNotCurrent();
      const userQuery = conn.select().from(users).where(eq(users.id, expectedUserId)).limit(1);
      const [user] = lock ? await (userQuery as unknown as { for(mode: "update"): Promise<UserRow[]> }).for("update") : await userQuery;
      const row = await sessionRow(conn, sessionId, lock);
      if (!user || !row || row.userId !== user.id) throw sessionNotCurrent();
      if (!isLive(row, user, deps.clock.now(), await policy(opts.tx, user.role))) throw sessionNotCurrent();
      if (row.deviceSummary === OPS_SESSION_MARKER && !opsSessionAllowed(user)) throw sessionNotCurrent();
      let csrfSecret: string;
      try {
        csrfSecret = deps.crypto.decrypt(row.csrfSecretEnc, csrfAad(row.publicId));
      } catch {
        throw sessionNotCurrent();
      }
      let pendingSteps = await transitions.derive(user, row, opts.tx);
      if (row.deviceSummary === OPS_SESSION_MARKER) pendingSteps = pendingSteps.filter((step) => !OPS_WAIVABLE_STEPS.has(step));
      if (pendingSteps.length > 0) throw new DomainError("REMEDIATION_REQUIRED", "ACCOUNT_STEP_PENDING", "Please finish securing your account to continue.");
      return {
        sessionId: row.publicId,
        userId: user.id,
        userPublicId: user.publicId,
        role: user.role,
        state: "full",
        pendingSteps: [],
        authMethod: row.authMethod,
        authenticatedAt: row.authenticatedAt,
        mfaVerifiedAt: acceptedProofs(row, user).mfaVerifiedAt,
        stepUpAt: acceptedProofs(row, user).stepUpAt,
        csrfSecret,
      };
    },

    async listForUser(userId: number, currentSessionId: string, role?: UserRole): Promise<SessionListItem[]> {
      const now = deps.clock.now();
      const p = await policy(undefined, role);
      const rows = await deps.db
        .select()
        .from(userSessions)
        .where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt), gt(userSessions.absoluteExpiresAt, now)))
        .limit(100);
      return rows
        .filter((row) => isLive(row, { status: "active" }, now, p))
        .sort((a, b) => b.lastSeenAt.getTime() - a.lastSeenAt.getTime())
        .map((row) => ({
          sessionId: row.publicId,
          current: row.publicId === currentSessionId,
          createdAt: row.authenticatedAt,
          lastSeenAt: row.lastSeenAt,
          expiresAt: new Date(Math.min(row.absoluteExpiresAt.getTime(), row.lastSeenAt.getTime() + p.idleMs, row.authenticatedAt.getTime() + p.absoluteMs)),
          deviceSummary: row.deviceSummary,
          authMethod: row.authMethod,
          country: row.country,
          ipAddress: service.ipOf(row),
        }));
    },

    /** Revoke one of the caller's own sessions; anything else is NOT_FOUND (no existence oracle). */
    async revokeOwn(userId: number, sessionId: string, tx: Tx): Promise<void> {
      const row = await sessionRow(tx, sessionId, true);
      if (!row || row.userId !== userId || row.revokedAt !== null) throw notFound("SESSION_NOT_FOUND");
      await tx.update(userSessions).set({ revokedAt: deps.clock.now(), revokeReason: "user_revoked" }).where(eq(userSessions.id, row.id));
    },

    async countLive(userId?: number): Promise<number> {
      const now = deps.clock.now();
      const conditions = [isNull(userSessions.revokedAt), gt(userSessions.absoluteExpiresAt, now)];
      if (userId !== undefined) conditions.push(eq(userSessions.userId, userId));
      const rows = await deps.db.select({ id: userSessions.id }).from(userSessions).where(and(...conditions)).limit(10_000);
      return rows.length;
    },
  };

  const resolver: SessionResolver = {
    async resolve(credentials: SessionCredentials): Promise<SessionPrincipal | null> {
      try {
        if (credentials.transport === "preview-header" && !deps.config.previewTransportEnabled) return null;
        const token = credentials.token;
        if (typeof token !== "string" || !TOKEN_SHAPE.test(token)) return null;
        const [joined] = await deps.db
          .select({ session: userSessions, user: users })
          .from(userSessions)
          .innerJoin(users, eq(users.id, userSessions.userId))
          .where(eq(userSessions.tokenHash, deps.crypto.hashToken(token)))
          .limit(1);
        if (!joined) return null;
        const { session, user } = joined;
        if (session.deviceSummary === OPS_SESSION_MARKER) return null; // ops sessions never ride HTTP
        const now = deps.clock.now();
        const restrictions = await centre.policy.load();
        const p = await policy(undefined, user.role, restrictions);
        if (!isLive(session, user, now, p)) {
          if (session.revokedAt === null) {
            const reason = user.status !== "active" ? "account_inactive" : now.getTime() - session.lastSeenAt.getTime() > p.idleMs ? "idle_timeout" : "absolute_timeout";
            await service.revoke(session.publicId, reason);
          }
          return null;
        }
        // Increment 04: restrictions are re-checked on every request (address / country may change mid-session).
        const facts = centre.policy.requestFacts();
        const refusal = admission(restrictions, user.role, facts.ip, facts.country, centre.policy.breakGlass());
        if (refusal) {
          await service.revoke(session.publicId, refusal === "RESTRICTION_IP" ? "restriction_ip" : "restriction_country");
          return null;
        }
        const pendingSteps = await transitions.derive(user, session);
        if (now.getTime() - session.lastSeenAt.getTime() >= LAST_SEEN_WRITE_INTERVAL_MS) {
          await deps.db.update(userSessions).set({ lastSeenAt: now }).where(eq(userSessions.id, session.id));
        }
        return {
          sessionId: session.publicId,
          userId: user.id,
          userPublicId: user.publicId,
          role: user.role,
          state: pendingSteps.length === 0 ? "full" : "remediation",
          pendingSteps,
          authMethod: session.authMethod,
          authenticatedAt: session.authenticatedAt,
          mfaVerifiedAt: acceptedProofs(session, user).mfaVerifiedAt,
          stepUpAt: acceptedProofs(session, user).stepUpAt,
          csrfSecret: deps.crypto.decrypt(session.csrfSecretEnc, csrfAad(session.publicId)),
        };
      } catch (error) {
        // Fail closed (unknown session) — e.g. assurance or key material unavailable. Never throw.
        deps.logger.warn("identity.session.resolve_failed", { errorName: error instanceof Error ? error.name : "unknown" });
        return null;
      }
    },
  };

  return { ...service, resolver };
}
export type SessionService = ReturnType<typeof createSessionService>;
