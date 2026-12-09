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
import { and, eq, isNotNull } from "drizzle-orm";
import type { ModuleDeps } from "../../container.js";
import { DomainError, forbidden, notFound, validation } from "../../core/errors.js";
import type { DbOrTx, SessionPrincipal, Tx } from "../../core/types.js";
import type { AuthMethod, UserRole } from "../../../shared/domain.js";
import { MFA_METHODS, effectiveMfaMethod, type MfaMethod, type MfaProof } from "../../../shared/mfaMethod.js";
import { readSetting, writeSetting } from "../platform/settingsRegistry.js";
import { liveUserPredicate } from "./live.js";
import { ssoIdentities, users, type UserRow, type UserStatus } from "./schema.js";
import { MFA_DEFAULT_METHOD_CUSTOMER } from "./settings.js";

export const isMfaMethod = (value: unknown): value is MfaMethod => typeof value === "string" && (MFA_METHODS as readonly string[]).includes(value);

/** Origins that create a LOCAL customer account and therefore take the new-customer default (or an import value). */
const DEFAULT_ORIGINS: ReadonlySet<string> = new Set(["register", "admin", "import"]);

/**
 * R2/R9/R14: the method stored on a NEW account. Only a local customer created by registration, an administrator
 * or an import gets the default (or, for an import, its explicit value). Staff, administrators, SSO just-in-time,
 * bootstrap, demo and any unknown origin: `authenticator`. Unknown values: `authenticator`.
 */
export function initialMfaMethod(input: { role: UserRole; origin: string; defaultMethod: MfaMethod; explicit?: MfaMethod | undefined }): MfaMethod {
  if (input.role !== "customer" || !DEFAULT_ORIGINS.has(input.origin)) return "authenticator";
  if (input.explicit !== undefined) return isMfaMethod(input.explicit) ? input.explicit : "authenticator";
  return isMfaMethod(input.defaultMethod) ? input.defaultMethod : "authenticator";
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
}

export function mfaStateOf(row: Pick<UserRow, "role" | "authSource" | "status" | "mfaMethod" | "emailVerifiedAt" | "mfaEmailCapableSince">): MfaMethodState {
  const stored = isMfaMethod(row.mfaMethod) ? row.mfaMethod : "authenticator";
  return {
    stored,
    effective: effectiveMfaMethod({ role: row.role, authSource: row.authSource, mfaMethod: stored }),
    role: row.role,
    authSource: row.authSource,
    status: row.status,
    emailVerified: row.emailVerifiedAt !== null,
    emailCapableSince: row.mfaEmailCapableSince ?? null,
  };
}

/** Port at `deps.services.assurance` (assurance_builder). Absent in isolated harnesses. */
type AssuranceEmailPorts = {
  invalidateEmailCodesInTx?: (tx: Tx, input: { userId: number; sessionIds?: readonly string[] }) => Promise<number>;
  getAssuranceState?: (userId: number, tx?: DbOrTx) => Promise<{ strongFactorEnrolled?: boolean; totpEnrolled?: boolean; passkeyCount?: number }>;
  promotionEligibilityInTx?: (tx: Tx, userId: number) => Promise<{ eligible: true } | { eligible: false; reason: "used_email_codes" | "no_authenticator" }>;
};

export const PROMOTION_MESSAGES = {
  used_email_codes: "This account has used e-mail codes, so it cannot be made an administrator. Create a separate administrator account for this person.",
  no_authenticator: "This account has no authenticator app or passkey. Ask the user to set one up, then promote it.",
} as const;

export function createMfaMethodService(
  deps: ModuleDeps,
  sessions: {
    revokeAllForUserLockedInTx(tx: Tx, userId: number, reason: string, actorUserId?: number): Promise<number>;
    getState(sessionId: string, opts?: { tx?: DbOrTx }): Promise<{ userId: number; live: boolean; mfaProof?: MfaProof | null; authMethod: AuthMethod } | null>;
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

    /** Port (assurance): true when the account has a verified Entra link. Plain read inside the caller's tx. */
    hasVerifiedEntraLinkInTx,

    /** Port: live account's method state, no lock (callers read under their own user lock). null when unknown/gone. */
    async mfaMethodInTx(db: DbOrTx, userId: number): Promise<MfaMethodState | null> {
      if (!Number.isSafeInteger(userId)) return null;
      const [row] = await db.select().from(users).where(and(eq(users.id, userId), liveUserPredicate())).limit(1);
      return row ? mfaStateOf(row) : null;
    },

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
      if (previous === method && (!emailCapable(method) || row.mfaEmailCapableSince)) return { previous, changed: false };
      await tx.update(users).set(storeColumns(row, method, deps.clock.now())).where(eq(users.id, row.id));
      deps.logger.info("identity.mfa_method.stored", { userPublicId: row.publicId, from: previous, to: method });
      return { previous, changed: previous !== method };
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
      const state = mfaStateOf(row);
      const session = await sessions.getState(principal.sessionId);
      const sessionLocal = session !== null && session.userId === row.id && session.authMethod === "local";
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
      };
    },

    /** Default for new customers — administrator only (live role), read under the caller's request. */
    async getDefault(principal: SessionPrincipal): Promise<{ method: MfaMethod }> {
      if (principal.role !== "admin" || principal.state !== "full") throw forbidden("CAPABILITY_NOT_GRANTED");
      return { method: await readSetting(deps.settings, MFA_DEFAULT_METHOD_CUSTOMER) };
    },

    /** Read inside the user-insert transaction (through that transaction's connection). */
    readDefaultInTx: (tx: Tx) => readSetting(deps.settings, MFA_DEFAULT_METHOD_CUSTOMER, tx),

    /**
     * Sets the default (R14/R15). `authorizeInTx` re-validates the actor under lock: live session, no pending
     * steps, capability platform.settings.manage with a FRESH step-up (identity treats e-mail-derived step-up as
     * absent for administrators). The live role must be `admin` (R1). Audited name-free in the same transaction.
     */
    async setDefault(
      principal: SessionPrincipal,
      method: MfaMethod,
      authorizeInTx: (tx: Tx, principal: SessionPrincipal, capability: "platform.settings.manage") => Promise<unknown>,
    ): Promise<{ method: MfaMethod; changed: boolean }> {
      if (!isMfaMethod(method)) throw validation("MFA_METHOD_INVALID", "Choose a valid verification method.");
      if (principal.role !== "admin") throw forbidden("CAPABILITY_NOT_GRANTED");
      return deps.db.transaction(async (tx) => {
        await authorizeInTx(tx, principal, "platform.settings.manage");
        const [actor] = await tx.select({ role: users.role }).from(users).where(eq(users.id, principal.userId)).limit(1);
        if (actor?.role !== "admin") throw forbidden("CAPABILITY_NOT_GRANTED");
        const previous = await readSetting(deps.settings, MFA_DEFAULT_METHOD_CUSTOMER, tx);
        if (previous === method) return { method, changed: false };
        await writeSetting(deps.settings, MFA_DEFAULT_METHOD_CUSTOMER, method, tx);
        await deps.audit.record(
          {
            category: "admin", eventName: "admin.settings.mfa_default_changed", action: "update", outcome: "completed",
            resource: { type: "setting" },
            attributes: { setting_key: MFA_DEFAULT_METHOD_CUSTOMER.key, from_method: previous, to_method: method },
          },
          tx,
        );
        return { method, changed: true };
      });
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
}

export const promotionRefused = (reason: "used_email_codes" | "no_authenticator") =>
  new DomainError("CONFLICT", "PROMOTION_REQUIRES_AUTHENTICATOR", PROMOTION_MESSAGES[reason], { reason });
