/**
 * Increment 17 — identity's side of the per-user verification method (contract D1, D2, R1, R2, R9, R14-R16, R19, R20).
 *
 *  - initialMfaMethod: the method stored at the single user-insert point (auth.insertUser).
 *  - users.mfaMethodInTx / setMfaMethodInTx / isEmailCodeSessionLive: ports for the assurance module.
 *  - forceAuthenticatorInTx: promotion to administrator, Entra linking and host recovery.
 *  - default setting get/set for the administrator "Sign-in verification" card.
 *
 * The STORED value is never authority on its own; every decision uses effectiveMfaMethod (shared/mfaMethod.ts).
 * `users.mfa_email_capable_since` is stamped (if empty) in the same transaction that stores `email` or `both`
 * and is NEVER cleared by anything in this module (R20). No value here is ever a code, an address or a name.
 */
import { and, count, eq, inArray, isNotNull, ne } from "drizzle-orm";
import type { ModuleDeps } from "../../container.js";
import { DomainError, forbidden, notFound, validation } from "../../core/errors.js";
import type { DbOrTx, SessionPrincipal, Tx } from "../../core/types.js";
import type { AuthMethod, UserRole } from "../../../shared/domain.js";
import {
  MFA_DEFAULT_CHOICES, MFA_METHODS, effectiveMfaMethod, firstChoiceOf, firstChoiceOffer, isChoosingAccount, sessionEffectiveMfaMethod,
  SELF_CHANGE_OFF, type FirstChoiceOption, type MfaDefaultChoice, type MfaMethod, type MfaPendingKind, type MfaProof, type SelfChangeView,
} from "../../../shared/mfaMethod.js";
import { readSetting, writeSetting } from "../platform/settingsRegistry.js";
import { liveUserPredicate } from "./live.js";
import { ssoIdentities, userSessions, users, type UserRow, type UserSessionRow, type UserStatus } from "./schema.js";
import { MFA_CUSTOMER_METHODS, MFA_CUSTOMER_SELF_CHANGE, MFA_DEFAULT_METHOD_CUSTOMER } from "./settings.js";

/** Increment 23 (D5.7): the cooling window after a password reset/change, an administrator Reset MFA or an address change. */
export const MFA_CHANGE_COOLING_MS = 24 * 60 * 60 * 1000;

export const isMfaMethod = (value: unknown): value is MfaMethod => typeof value === "string" && (MFA_METHODS as readonly string[]).includes(value);

/** Origins that create a LOCAL customer account and therefore take the new-customer default (or an import value). */
const DEFAULT_ORIGINS: ReadonlySet<string> = new Set(["register", "admin", "import"]);

/**
 * R2/R9/R14: the method stored on a NEW account. Only a local customer created by registration, an administrator
 * or an import gets the default (or, for an import, its explicit value). Staff, administrators, SSO just-in-time,
 * bootstrap, demo and any unknown origin: `authenticator`. Unknown values: `authenticator`.
 */
export function initialMfaMethod(input: { role: UserRole; origin: string; defaultMethod: MfaDefaultChoice; explicit?: MfaMethod | undefined }): MfaMethod {
  if (input.role !== "customer" || !DEFAULT_ORIGINS.has(input.origin)) return "authenticator";
  if (input.explicit !== undefined) return isMfaMethod(input.explicit) ? input.explicit : "authenticator";
  // Increment 23: "choose" stores the safest value until the customer's first proof records the chosen one.
  return isMfaMethod(input.defaultMethod) ? input.defaultMethod : "authenticator";
}

/**
 * Increment 23 (D3.6): a NEW local customer (registration, administrator create, import WITHOUT a value) created
 * while the default is "choose" is waiting to choose. Everyone else — staff, administrators, SSO, bootstrap, demo,
 * an import with an explicit method — is not. Existing accounts never become choosing.
 */
export function initialChoicePending(input: { role: UserRole; origin: string; defaultMethod: MfaDefaultChoice; explicit?: MfaMethod | undefined }): boolean {
  return input.role === "customer" && DEFAULT_ORIGINS.has(input.origin) && input.explicit === undefined && input.defaultMethod === "choose";
}

/** Increment 23: the fixed, name-free label used in the security notices. */
export function mfaMethodLabel(method: MfaMethod): string {
  return method === "email" ? "e-mail codes" : method === "both" ? "an authenticator app or e-mail codes" : "an authenticator app";
}

export const emailCapable = (method: MfaMethod) => method === "email" || method === "both";

export interface MfaMethodState {
  stored: MfaMethod;
  effective: MfaMethod;
  role: UserRole;
  authSource: AuthMethod;
  status: UserStatus;
  /** The address is verified LOCALLY (users.email_verified_at); an SSO claim never sets it. */
  emailVerified: boolean;
  /** R19/R20 marker. Internal: never exported, never displayed (only through a promotion refusal reason). */
  emailCapableSince: Date | null;
  /** Increment 23 (D3.1): a local customer waiting for its first method (stored stays `authenticator`). */
  choicePending: boolean;
  /** Increment 23 (D5.7): no move that adds e-mail before this instant (UTC). null = no cooling. */
  changeCoolingUntil: Date | null;
  /**
   * Increment 23 (M3): the pending value of the session named by `{ sessionId }` (null without one, or when the
   * session is not this user's). When a session is named, `effective` is the SESSION-effective method (D3.3).
   */
  sessionPending: { kind: MfaPendingKind; method: MfaMethod } | null;
}

type StateRow = Pick<UserRow, "role" | "authSource" | "status" | "mfaMethod" | "emailVerifiedAt" | "mfaEmailCapableSince">
  & Partial<Pick<UserRow, "mfaChoicePendingSince" | "mfaChangeCoolingUntil">>;
type PendingSession = Pick<UserSessionRow, "authMethod"> & { mfaPendingKind?: MfaPendingKind | null; mfaPendingMethod?: MfaMethod | null };

export function mfaStateOf(row: StateRow, session?: PendingSession | null): MfaMethodState {
  const stored = isMfaMethod(row.mfaMethod) ? row.mfaMethod : "authenticator";
  const user = { role: row.role, authSource: row.authSource, mfaMethod: stored, mfaChoicePendingSince: row.mfaChoicePendingSince ?? null };
  const pendingKind = session?.mfaPendingKind ?? null;
  const pendingMethod = session?.mfaPendingMethod ?? null;
  return {
    stored,
    effective: session ? sessionEffectiveMfaMethod(user, session) : effectiveMfaMethod(user),
    role: row.role,
    authSource: row.authSource,
    status: row.status,
    emailVerified: row.emailVerifiedAt !== null,
    emailCapableSince: row.mfaEmailCapableSince ?? null,
    choicePending: isChoosingAccount(user),
    changeCoolingUntil: row.mfaChangeCoolingUntil ?? null,
    sessionPending: pendingKind && pendingMethod && isMfaMethod(pendingMethod) ? { kind: pendingKind, method: pendingMethod } : null,
  };
}

/** Port at `deps.services.assurance` (assurance maintainer). Absent in isolated harnesses. */
type AssuranceEmailPorts = {
  invalidateEmailCodesInTx?: (tx: Tx, input: { userId: number; sessionIds?: readonly string[] }) => Promise<number>;
  getAssuranceState?: (userId: number, tx?: DbOrTx) => Promise<{ strongFactorEnrolled?: boolean; totpEnrolled?: boolean; passkeyCount?: number }>;
  promotionEligibilityInTx?: (tx: Tx, userId: number) => Promise<{ eligible: true } | { eligible: false; reason: "used_email_codes" | "no_authenticator" }>;
  selfChangeState?: (principal: SessionPrincipal) => Promise<SelfChangeView>;
};

export const PROMOTION_MESSAGES = {
  used_email_codes: "This account has used e-mail codes, so it cannot be made an administrator. Create a separate administrator account for this person.",
  no_authenticator: "This account has no authenticator app or passkey. Ask the user to set one up, then promote it.",
} as const;

export function createMfaMethodService(
  deps: ModuleDeps,
  sessions: {
    revokeAllForUserLockedInTx(tx: Tx, userId: number, reason: string, actorUserId?: number): Promise<number>;
    getState(sessionId: string, opts?: { tx?: DbOrTx }): Promise<{ userId: number; live: boolean; mfaProof?: MfaProof | null; authMethod: AuthMethod; mfaPendingKind?: MfaPendingKind | null; mfaPendingMethod?: MfaMethod | null } | null>;
  },
) {
  const assurance = () => (deps.services as unknown as { assurance?: AssuranceEmailPorts }).assurance;

  async function lockUser(tx: Tx, userId: number): Promise<UserRow> {
    const [row] = await tx.select().from(users).where(and(eq(users.id, userId), liveUserPredicate())).limit(1).for("update");
    if (!row) throw notFound("USER_NOT_FOUND");
    return row;
  }

  /** Columns that store `method`; stamps the R19 marker if empty when e-mail-capable; never clears it. */
  function storeColumns(row: Pick<UserRow, "mfaEmailCapableSince" | "version">, method: MfaMethod, now: Date) {
    return {
      mfaMethod: method,
      ...(emailCapable(method) && !row.mfaEmailCapableSince ? { mfaEmailCapableSince: now } : {}),
      version: row.version + 1,
    };
  }

  /** Stores `method` on the LOCKED row; clears a pending choice (and every session's first_choice value). */
  async function store(tx: Tx, row: UserRow, method: MfaMethod): Promise<void> {
    const previous = mfaStateOf(row).stored;
    await tx.update(users).set({ ...storeColumns(row, method, deps.clock.now()), mfaChoicePendingSince: null }).where(eq(users.id, row.id));
    if (row.mfaChoicePendingSince !== null) await clearSessionPending(tx, row.id, { kind: "first_choice" });
    deps.logger.info("identity.mfa_method.stored", { userPublicId: row.publicId, from: previous, to: method });
  }

  async function liveSessionOf(db: DbOrTx, userId: number, sessionId: string): Promise<PendingSession | null> {
    const [session] = await db
      .select({ authMethod: userSessions.authMethod, mfaPendingKind: userSessions.mfaPendingKind, mfaPendingMethod: userSessions.mfaPendingMethod, revokedAt: userSessions.revokedAt, absoluteExpiresAt: userSessions.absoluteExpiresAt })
      .from(userSessions)
      .where(and(eq(userSessions.publicId, sessionId), eq(userSessions.userId, userId)))
      .limit(1);
    if (!session || session.revokedAt !== null || session.absoluteExpiresAt.getTime() <= deps.clock.now().getTime()) return null;
    return session;
  }

  async function clearSessionPending(tx: Tx, userId: number, opts: { kind?: MfaPendingKind; exceptSessionId?: string }): Promise<string[]> {
    const where = and(
      eq(userSessions.userId, userId),
      isNotNull(userSessions.mfaPendingKind),
      opts.kind ? eq(userSessions.mfaPendingKind, opts.kind) : undefined,
      opts.exceptSessionId ? ne(userSessions.publicId, opts.exceptSessionId) : undefined,
    );
    const held = await tx.select({ id: userSessions.id, publicId: userSessions.publicId }).from(userSessions).where(where);
    if (held.length === 0) return [];
    await tx.update(userSessions).set({ mfaPendingKind: null, mfaPendingMethod: null }).where(inArray(userSessions.id, held.map((s) => s.id)));
    return held.map((s) => s.publicId);
  }

  /**
   * Increment 23 (D5.8 M2, L5): queued in the caller's transaction, regardless of notification preferences (like
   * auth.password_changed). The vars are fixed labels only — never the address, a code or a link with a token.
   */
  async function queueNotice(tx: Tx, row: Pick<UserRow, "id" | "publicId">, input: { kind: "chosen" | "changed"; method: MfaMethod; factorsRemoved: boolean }): Promise<void> {
    const at = deps.clock.now().getTime();
    const template = input.kind === "chosen" ? "auth.mfa_method_chosen" : "auth.mfa_method_changed";
    await deps.mailer.enqueue(
      {
        template,
        to: { userId: row.id },
        vars: input.kind === "chosen"
          ? { method: mfaMethodLabel(input.method) }
          : { method: mfaMethodLabel(input.method), removed: input.factorsRemoved ? " Your authenticator app, passkeys and recovery codes were removed." : "" },
        idempotencyKey: `${template}:${row.publicId}:${at}`,
      },
      tx,
    );
  }

  async function mailReady(): Promise<boolean> {
    try {
      const jobAdmin = (deps.services as unknown as { jobAdmin?: { getEmailCodeMailReadiness?: () => Promise<{ ready?: boolean }> } }).jobAdmin;
      return typeof jobAdmin?.getEmailCodeMailReadiness === "function" && (await jobAdmin.getEmailCodeMailReadiness()).ready === true;
    } catch {
      return false;
    }
  }

  /** Increment 23 (LA3): settings + notices + the waiting count (never names or addresses). */
  async function settingsView(db: DbOrTx): Promise<MfaSettingsView> {
    const defaultMethod = await readSetting(deps.settings, MFA_DEFAULT_METHOD_CUSTOMER);
    const customerMethods = await readSetting(deps.settings, MFA_CUSTOMER_METHODS);
    const customerSelfChange = await readSetting(deps.settings, MFA_CUSTOMER_SELF_CHANGE);
    const [waiting] = await db.select({ n: count() }).from(users)
      .where(and(eq(users.role, "customer"), eq(users.authSource, "local"), isNotNull(users.mfaChoicePendingSince), liveUserPredicate()));
    const emailOffered = customerMethods.some(emailCapable) || emailCapable(defaultMethod as MfaMethod);
    const notices = mfaSettingsNotices({ defaultMethod, customerMethods, customerSelfChange, mailReady: emailOffered ? await mailReady() : true });
    return { method: defaultMethod === "choose" ? "authenticator" : defaultMethod, defaultMethod, customerMethods, customerSelfChange, notices, customersWaitingToChoose: Number(waiting?.n ?? 0) };
  }

  async function stampCooling(tx: Tx, userId: number): Promise<Date> {
    const [row] = await tx.select({ id: users.id, until: users.mfaChangeCoolingUntil }).from(users).where(eq(users.id, userId)).limit(1).for("update");
    if (!row) throw notFound("USER_NOT_FOUND");
    const next = new Date(deps.clock.now().getTime() + MFA_CHANGE_COOLING_MS);
    const until = row.until && row.until.getTime() > next.getTime() ? row.until : next;
    await tx.update(users).set({ mfaChangeCoolingUntil: until }).where(eq(users.id, row.id));
    return until;
  }

  /** Increment 23 (D3.6, N3): clears the pending-choice flag and every session's pending value. Returns their ids. */
  async function clearChoice(tx: Tx, userId: number): Promise<string[]> {
    await tx.update(users).set({ mfaChoicePendingSince: null }).where(and(eq(users.id, userId), isNotNull(users.mfaChoicePendingSince)));
    return clearSessionPending(tx, userId, {});
  }

  async function invalidateAllEmailCodes(tx: Tx, userId: number): Promise<void> {
    const port = assurance();
    if (typeof port?.invalidateEmailCodesInTx === "function") await port.invalidateEmailCodesInTx(tx, { userId });
  }

  /** Increment 17 (review L1): a VERIFIED Entra binding makes the account external for verification purposes. */
  async function hasVerifiedEntraLinkInTx(db: DbOrTx, userId: number): Promise<boolean> {
    if (!Number.isSafeInteger(userId)) return true; // fail closed
    const [link] = await db
      .select({ id: ssoIdentities.id })
      .from(ssoIdentities)
      .where(and(eq(ssoIdentities.userId, userId), eq(ssoIdentities.provider, "entra"), isNotNull(ssoIdentities.verifiedAt)))
      .limit(1);
    return link !== undefined;
  }

  return {
    /** Review L2: retires EVERY outstanding e-mail code of the user (all purposes, current session included). */
    invalidateAllEmailCodesInTx: (tx: Tx, userId: number) => invalidateAllEmailCodes(tx, userId),

    /** Increment 23 (D3.6, N3): role change away from customer — pending choice and every session's pending value end. */
    clearChoiceInTx: (tx: Tx, userId: number) => clearChoice(tx, userId),

    /** Port (assurance): true when the account has a verified Entra link. Plain read inside the caller's tx. */
    hasVerifiedEntraLinkInTx,

    /** Port: live account's method state, no lock (callers read under their own user lock). null when unknown/gone. */
    async mfaMethodInTx(db: DbOrTx, userId: number, opts: { sessionId?: string } = {}): Promise<MfaMethodState | null> {
      if (!Number.isSafeInteger(userId)) return null;
      const [row] = await db.select().from(users).where(and(eq(users.id, userId), liveUserPredicate())).limit(1);
      if (!row) return null;
      // Increment 23 (D3.3): with a session id, the session-effective method. A session id that is not this user's,
      // unknown, ended or malformed gives the user-level value (fail safe: `authenticator` while choosing).
      const session = typeof opts.sessionId === "string" && opts.sessionId.length > 0 && opts.sessionId.length <= 64
        ? await liveSessionOf(db, userId, opts.sessionId)
        : null;
      return mfaStateOf(row, session);
    },

    /**
     * Increment 23 port (transaction only, M3): writes or clears THIS session's pending value. The caller holds the
     * users row lock; the session row is locked here. Returns false (nothing written) when the session is not a
     * live local session of this user. Both columns are written together (the DB CHECK enforces it).
     */
    async setSessionPendingInTx(tx: Tx, input: { userId: number; sessionId: string; pending: { kind: MfaPendingKind; method: MfaMethod } | null }): Promise<boolean> {
      if (input.pending && !isMfaMethod(input.pending.method)) throw validation("MFA_METHOD_INVALID", "Choose a valid verification method.");
      const [row] = await tx
        .select({ id: userSessions.id, authMethod: userSessions.authMethod, revokedAt: userSessions.revokedAt, absoluteExpiresAt: userSessions.absoluteExpiresAt })
        .from(userSessions)
        .where(and(eq(userSessions.publicId, input.sessionId), eq(userSessions.userId, input.userId)))
        .limit(1)
        .for("update");
      if (!row || row.revokedAt !== null || row.absoluteExpiresAt.getTime() <= deps.clock.now().getTime() || row.authMethod !== "local") return false;
      await tx.update(userSessions)
        .set({ mfaPendingKind: input.pending?.kind ?? null, mfaPendingMethod: input.pending?.method ?? null })
        .where(eq(userSessions.id, row.id));
      return true;
    },

    /**
     * Increment 23 port (transaction only, M3/N3): clears the pending values of the user's sessions — of one kind or
     * both — optionally except one. Returns the public ids of the sessions that held a value (their pending TOTP
     * setups and e-mail codes are the caller's to retire).
     */
    clearSessionPendingInTx: (tx: Tx, userId: number, opts: { kind?: MfaPendingKind; exceptSessionId?: string } = {}) => clearSessionPending(tx, userId, opts),

    /**
     * Increment 23 port (transaction only, D3.5, L3, L6): the first-sign-in record. The caller holds user → session
     * locks (the proof's transaction) and calls it TWICE: with `commit: false` BEFORE evaluating the code (a refusal
     * then answers without looking at it) and with `commit: true` after the proof succeeded (same transaction).
     *  - null: the account is not choosing — nothing to record (today's flow).
     *  - otherwise re-checks under lock: a local customer, not Entra-linked, a live local session, the chosen method
     *    (`first_choice` value, or `authenticator` when no step was shown) still in S2 (authenticator always) and,
     *    for e-mail, a verified address. Throws the D6 refusal (DomainError) otherwise.
     *  - `commit: true`: stores the method (marker stamped for e-mail), clears the flag and every session's
     *    `first_choice` value, and queues the mandatory notice mail (L5). Returns the other sessions' ids.
     */
    async firstChoiceInTx(tx: Tx, userId: number, sessionId: string, opts: { commit: boolean }): Promise<{ method: MfaMethod; otherSessionIds: string[] } | null> {
      const row = await lockUser(tx, userId);
      if (!isChoosingAccount(row)) return null;
      const session = await liveSessionOf(tx, userId, sessionId);
      if (!session || session.authMethod !== "local") throw new DomainError("FORBIDDEN", "EXTERNAL_SESSION", "This sign-in cannot set a verification method.");
      const chosen: MfaMethod = firstChoiceOf(session) ?? "authenticator";
      if (await hasVerifiedEntraLinkInTx(tx, row.id)) throw new DomainError("CONFLICT", "EXTERNAL_ACCOUNT_UNSUPPORTED", "Accounts that sign in with an external identity provider use an authenticator app or passkey.");
      const allowed = await readSetting(deps.settings, MFA_CUSTOMER_METHODS, tx);
      if (chosen !== "authenticator" && !allowed.includes(chosen)) throw new DomainError("CONFLICT", "MFA_METHOD_NOT_OFFERED", "That verification method is no longer offered. Choose again.");
      if (emailCapable(chosen) && row.emailVerifiedAt === null) throw new DomainError("CONFLICT", "EMAIL_NOT_VERIFIED", "Verify your e-mail address first.");
      if (!opts.commit) return { method: chosen, otherSessionIds: [] };
      await store(tx, row, chosen);
      const others = await clearSessionPending(tx, userId, { exceptSessionId: sessionId, kind: "first_choice" });
      await tx.update(userSessions).set({ mfaPendingKind: null, mfaPendingMethod: null })
        .where(and(eq(userSessions.publicId, sessionId), eq(userSessions.userId, userId)));
      await queueNotice(tx, row, { kind: "chosen", method: chosen, factorsRemoved: false });
      deps.logger.info("identity.mfa_method.chosen", { userPublicId: row.publicId, method: chosen });
      return { method: chosen, otherSessionIds: others };
    },

    /** Increment 23 port (transaction only, D5.8 M2): the mandatory security notice mail of a self-service change. */
    queueMethodNoticeInTx: async (tx: Tx, userId: number, input: { method: MfaMethod; factorsRemoved: boolean }) => {
      const [row] = await tx.select().from(users).where(eq(users.id, userId)).limit(1);
      if (!row) throw notFound("USER_NOT_FOUND");
      await queueNotice(tx, row, { kind: "changed", ...input });
    },

    /**
     * Increment 23 port (transaction only, LA1): starts / extends the D5.7 cooling window to max(current, now + 24 h).
     * Called by every password reset (both token kinds), password change, administrator Reset MFA and — a rule for
     * future code — ANY e-mail address change path. Not called at self-registration or activation.
     */
    stampChangeCoolingInTx: (tx: Tx, userId: number) => stampCooling(tx, userId),

    /**
     * Port (transaction only): stores `method`. Locks the users row FOR UPDATE (no-op if the caller, which holds
     * policy → user, already has it). Refuses (zero trust, whatever the caller checked) an e-mail-capable method for
     * an administrator (ADMIN_REQUIRES_AUTHENTICATOR) or an external account (EXTERNAL_ACCOUNT_UNSUPPORTED).
     * Stamps mfa_email_capable_since if empty when storing email/both; never clears it. Does NOT revoke sessions,
     * remove factors, invalidate codes or audit — the caller (assurance's admin change) does, as agreed.
     */
    async setMfaMethodInTx(tx: Tx, userId: number, method: MfaMethod, _opts: { actorUserId?: number } = {}): Promise<{ previous: MfaMethod; changed: boolean }> {
      if (!isMfaMethod(method)) throw validation("MFA_METHOD_INVALID", "Choose a valid verification method.");
      const row = await lockUser(tx, userId);
      const previous = mfaStateOf(row).stored;
      if (emailCapable(method) && row.role === "admin") {
        throw new DomainError("CONFLICT", "ADMIN_REQUIRES_AUTHENTICATOR", "Administrators always use an authenticator app or passkey.");
      }
      if (emailCapable(method) && (row.authSource !== "local" || (await hasVerifiedEntraLinkInTx(tx, row.id)))) {
        throw new DomainError("CONFLICT", "EXTERNAL_ACCOUNT_UNSUPPORTED", "Accounts that sign in with an external identity provider use an authenticator app or passkey.");
      }
      // Increment 23 (D2.3): storing a method always ends a pending first-sign-in choice (and its session values).
      if (previous === method && (!emailCapable(method) || row.mfaEmailCapableSince) && row.mfaChoicePendingSince === null) return { previous, changed: false };
      await store(tx, row, method);
      // Ending a pending first-sign-in choice records the method too (LA2 "last change"), even when it is unchanged.
      return { previous, changed: previous !== method || row.mfaChoicePendingSince !== null };
    },

    /**
     * Promotion to administrator, Entra linking, host recovery (R1, R3, R9, R16): store `authenticator` on the
     * LOCKED row (the caller locked policy → user), retire every outstanding e-mail code of the user and — when
     * `revokeSessions` — end every session (R10). Returns whether the stored value changed and sessions ended.
     */
    async forceAuthenticatorInTx(tx: Tx, row: UserRow, opts: { reason: string; revokeSessions: boolean; actorUserId?: number }): Promise<{ changed: boolean; sessionsRevoked: number }> {
      const previous = mfaStateOf(row).stored;
      const changed = previous !== "authenticator";
      if (changed) {
        // Re-read the version under the caller's lock (the caller may have written the row in this transaction).
        const [current] = await tx.select({ version: users.version }).from(users).where(eq(users.id, row.id)).limit(1);
        await tx.update(users).set({ mfaMethod: "authenticator", version: (current?.version ?? row.version) + 1 }).where(eq(users.id, row.id));
      }
      // Increment 23 (D3.6, N3): a pending choice and every session's pending value (both kinds) end here.
      await clearChoice(tx, row.id);
      await invalidateAllEmailCodes(tx, row.id);
      const sessionsRevoked = opts.revokeSessions ? await sessions.revokeAllForUserLockedInTx(tx, row.id, opts.reason, opts.actorUserId) : 0;
      if (changed) deps.logger.info("identity.mfa_method.forced_authenticator", { userPublicId: row.publicId, from: previous, reason: opts.reason });
      return { changed, sessionsRevoked };
    },

    /**
     * R16/R19/R20: refuses promotion of `row` to administrator unless the marker is empty and an authenticator app
     * or passkey is enrolled (assurance decides, under policy → user → assurance account). Caller holds the locks.
     * A missing assurance port fails closed (refused as no_authenticator).
     */
    async assertPromotionEligibleInTx(tx: Tx, row: UserRow): Promise<void> {
      if (row.mfaEmailCapableSince) throw promotionRefused("used_email_codes");
      const port = assurance();
      if (typeof port?.promotionEligibilityInTx !== "function") throw promotionRefused("no_authenticator");
      const verdict = await port.promotionEligibilityInTx(tx, row.id);
      if (!verdict.eligible) throw promotionRefused(verdict.reason === "used_email_codes" ? "used_email_codes" : "no_authenticator");
    },

    /**
     * identity.me `mfa` block (agreed with the client). Reads the live account, the caller's session (accepted proof
     * only — a proof the effective method does not accept is reported as null) and whether an authenticator app or
     * passkey is enrolled. Never includes the address, a code or the marker.
     */
    async overview(principal: SessionPrincipal): Promise<MeMfa> {
      const [row] = await deps.db.select().from(users).where(and(eq(users.id, principal.userId), liveUserPredicate())).limit(1);
      if (!row) throw notFound("USER_NOT_FOUND");
      const session = await sessions.getState(principal.sessionId);
      const sessionLocal = session !== null && session.userId === row.id && session.authMethod === "local";
      // Increment 23 (D3.3): session-effective (a choosing session reports the method it chose).
      const state = mfaStateOf(row, session && session.userId === row.id ? session : null);
      const port = assurance();
      let authenticatorEnrolled = false;
      if (typeof port?.getAssuranceState === "function") {
        const a = await port.getAssuranceState(row.id);
        authenticatorEnrolled = a.strongFactorEnrolled ?? (a.totpEnrolled === true || (a.passkeyCount ?? 0) > 0);
      }
      const emailAllowed = state.effective !== "authenticator" && sessionLocal;
      return {
        storedMethod: state.stored,
        effectiveMethod: state.effective,
        authenticatorAllowed: state.effective !== "email",
        emailAllowed,
        emailVerified: state.emailVerified,
        emailAvailable: emailAllowed && state.emailVerified,
        authenticatorEnrolled,
        sessionProof: session && session.userId === row.id && session.live ? (session.mfaProof ?? null) : null,
        adminRule: row.role === "admin" || row.authSource !== "local",
        // Increment 23 (D4): the offered list only while the first pending step is the choice (mail read here,
        // outside any transaction); this session's pending value.
        choice: principal.pendingSteps[0] === "choose_mfa_method" && state.choicePending
          ? { methods: firstChoiceOffer({ allowed: await readSetting(deps.settings, MFA_CUSTOMER_METHODS), emailVerified: state.emailVerified, mailReady: await mailReady() }).methods }
          : null,
        pending: session && session.userId === row.id ? state.sessionPending : null,
        // Increment 23 (D4): assurance computes it (step-up families, factors, windows); off when the port is absent.
        selfChange: typeof port?.selfChangeState === "function" ? await port.selfChangeState(principal) : SELF_CHANGE_OFF,
      };
    },

    /**
     * Sign-in verification settings — administrator only (live role). Increment 23 (D2, LA3): S1 (`method` kept for
     * back-compat = `defaultMethod`), S2, S3, server-computed notices and the count of customers waiting to choose.
     * Mail readiness is read on its own connection (never inside a transaction).
     */
    async getDefault(principal: SessionPrincipal): Promise<MfaSettingsView> {
      if (principal.role !== "admin" || principal.state !== "full") throw forbidden("CAPABILITY_NOT_GRANTED");
      return settingsView(deps.db);
    },

    /** Read inside the user-insert transaction (through that transaction's connection). */
    readDefaultInTx: (tx: Tx) => readSetting(deps.settings, MFA_DEFAULT_METHOD_CUSTOMER, tx),

    /**
     * Sets S1/S2/S3 (R14/R15, increment 23 D2). `authorizeInTx` re-validates the actor under lock: live session, no
     * pending steps, capability platform.settings.manage with a FRESH step-up (identity treats e-mail-derived
     * step-up as absent for administrators). The live role must be `admin` (R1). Each changed setting writes its own
     * name-free audit event in the same transaction. A bare method string is the increment 17 call shape.
     */
    async setDefault(
      principal: SessionPrincipal,
      input: MfaDefaultChoice | MfaSettingsInput,
      authorizeInTx: (tx: Tx, principal: SessionPrincipal, capability: "platform.settings.manage") => Promise<unknown>,
    ): Promise<MfaSettingsView & { changed: boolean }> {
      const patch: MfaSettingsInput = typeof input === "string" ? { method: input } : input;
      if (patch.method === undefined && patch.customerMethods === undefined && patch.customerSelfChange === undefined) {
        throw validation("MFA_SETTINGS_EMPTY", "Change at least one setting.");
      }
      if (patch.method !== undefined && !(MFA_DEFAULT_CHOICES as readonly string[]).includes(patch.method)) throw validation("MFA_METHOD_INVALID", "Choose a valid verification method.");
      if (patch.customerMethods !== undefined) {
        const list = patch.customerMethods;
        if (!Array.isArray(list) || list.length === 0 || list.some((m) => !isMfaMethod(m)) || new Set(list).size !== list.length) {
          throw validation("MFA_METHOD_INVALID", "Choose valid verification methods.");
        }
        if (!list.includes("authenticator")) throw new DomainError("VALIDATION", "AUTHENTICATOR_ALWAYS_ALLOWED", "The authenticator app is always allowed.");
      }
      if (patch.customerSelfChange !== undefined && typeof patch.customerSelfChange !== "boolean") throw validation("MFA_SETTINGS_INVALID", "Choose on or off.");
      if (principal.role !== "admin") throw forbidden("CAPABILITY_NOT_GRANTED");
      const changed = await deps.db.transaction(async (tx) => {
        await authorizeInTx(tx, principal, "platform.settings.manage");
        const [actor] = await tx.select({ role: users.role }).from(users).where(eq(users.id, principal.userId)).limit(1);
        if (actor?.role !== "admin") throw forbidden("CAPABILITY_NOT_GRANTED");
        let any = false;
        if (patch.method !== undefined) {
          const previous = await readSetting(deps.settings, MFA_DEFAULT_METHOD_CUSTOMER, tx);
          if (previous !== patch.method) {
            any = true;
            await writeSetting(deps.settings, MFA_DEFAULT_METHOD_CUSTOMER, patch.method, tx);
            await deps.audit.record(
              {
                category: "admin", eventName: "admin.settings.mfa_default_changed", action: "update", outcome: "completed",
                resource: { type: "setting" },
                attributes: { setting_key: MFA_DEFAULT_METHOD_CUSTOMER.key, from_method: previous, to_method: patch.method },
              },
              tx,
            );
          }
        }
        if (patch.customerMethods !== undefined) {
          const previous = await readSetting(deps.settings, MFA_CUSTOMER_METHODS, tx);
          const next = MFA_METHODS.filter((m) => patch.customerMethods!.includes(m));
          if (previous.join(",") !== next.join(",")) {
            any = true;
            await writeSetting(deps.settings, MFA_CUSTOMER_METHODS, next, tx);
            await deps.audit.record(
              {
                category: "admin", eventName: "admin.settings.mfa_customer_methods_changed", action: "update", outcome: "completed",
                resource: { type: "setting" },
                attributes: { setting_key: MFA_CUSTOMER_METHODS.key, from_methods: previous.join(","), to_methods: next.join(",") },
              },
              tx,
            );
          }
        }
        if (patch.customerSelfChange !== undefined) {
          const previous = await readSetting(deps.settings, MFA_CUSTOMER_SELF_CHANGE, tx);
          if (previous !== patch.customerSelfChange) {
            any = true;
            await writeSetting(deps.settings, MFA_CUSTOMER_SELF_CHANGE, patch.customerSelfChange, tx);
            await deps.audit.record(
              {
                category: "admin", eventName: "admin.settings.mfa_self_change_changed", action: "update", outcome: "completed",
                resource: { type: "setting" },
                attributes: { setting_key: MFA_CUSTOMER_SELF_CHANGE.key, from_enabled: previous, to_enabled: patch.customerSelfChange },
              },
              tx,
            );
          }
        }
        return any;
      });
      return { ...(await settingsView(deps.db)), changed };
    },
  };
}
export type MfaMethodService = ReturnType<typeof createMfaMethodService>;

export interface MeMfa {
  storedMethod: MfaMethod;
  effectiveMethod: MfaMethod;
  /** effective method is not `email`. */
  authenticatorAllowed: boolean;
  /** effective method is not `authenticator` AND this is a local-password session. */
  emailAllowed: boolean;
  emailVerified: boolean;
  /** emailAllowed && emailVerified. */
  emailAvailable: boolean;
  authenticatorEnrolled: boolean;
  /** What this session proved, only when the effective method accepts it. */
  sessionProof: MfaProof | null;
  /** Administrator or external (Entra) account: always the authenticator. */
  adminRule: boolean;
  /** Increment 23 (D4): present only while the first pending step is choose_mfa_method. */
  choice: { methods: FirstChoiceOption[] } | null;
  /** Increment 23 (D4): this session's pending value. */
  pending: { kind: MfaPendingKind; method: MfaMethod } | null;
  /** Increment 23 (D4, LA1): what this session may change itself to (server-computed availability and times). */
  selfChange: SelfChangeView;
}

export interface MfaSettingsInput { method?: MfaDefaultChoice; customerMethods?: MfaMethod[]; customerSelfChange?: boolean }
export type MfaSettingsNoticeCode = "CHOICE_SINGLE_METHOD" | "EMAIL_MAIL_NOT_READY" | "SELF_CHANGE_NOTHING_TO_SWITCH";
export interface MfaSettingsView {
  /** Back-compat (increment 17 card): the method a new customer is STORED with — defaultMethod, `authenticator` for "choose". */
  method: MfaMethod;
  defaultMethod: MfaDefaultChoice;
  customerMethods: MfaMethod[];
  customerSelfChange: boolean;
  notices: { code: MfaSettingsNoticeCode; message: string }[];
  customersWaitingToChoose: number;
}

/**
 * Increment 23 (LA3), pure: the warnings the settings card shows. (a) "choose" with a single allowed method;
 * (b) e-mail offered (S1 or S2) while the mail route is not ready; (c) self-change on with a single allowed method.
 */
export function mfaSettingsNotices(input: { defaultMethod: MfaDefaultChoice; customerMethods: readonly MfaMethod[]; customerSelfChange: boolean; mailReady: boolean }): MfaSettingsView["notices"] {
  const notices: MfaSettingsView["notices"] = [];
  const single = input.customerMethods.length < 2;
  if (input.defaultMethod === "choose" && !input.customerMethods.includes("email")) {
    notices.push({ code: "CHOICE_SINGLE_METHOD", message: "Customers will not be asked to choose, because only the authenticator app can be chosen at first sign-in." });
  }
  const emailOffered = input.customerMethods.some(emailCapable) || input.defaultMethod === "email" || input.defaultMethod === "both";
  if (emailOffered && !input.mailReady) {
    notices.push({ code: "EMAIL_MAIL_NOT_READY", message: "E-mail codes are offered, but outgoing mail is not ready. Customers cannot use e-mail codes until mail delivery works." });
  }
  if (input.customerSelfChange && single) {
    notices.push({ code: "SELF_CHANGE_NOTHING_TO_SWITCH", message: "Customers can change their method, but only one method is allowed, so there is nothing to switch to." });
  }
  return notices;
}

export const promotionRefused = (reason: "used_email_codes" | "no_authenticator") =>
  new DomainError("CONFLICT", "PROMOTION_REQUIRES_AUTHENTICATOR", PROMOTION_MESSAGES[reason], { reason });
