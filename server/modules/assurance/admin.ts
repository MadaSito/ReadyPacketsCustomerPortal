import { roleHasCapability } from "../../../shared/capabilities.js";
import type { ModuleDeps } from "../../container.js";
import { conflict, DomainError, forbidden, notFound } from "../../core/errors.js";
import { TOTP_FAILURE_LIMIT } from "./breakGlass.js";
import type { SessionPrincipal, Tx } from "../../core/types.js";
import type { MfaMethod } from "../../../shared/mfaMethod.js";
import { invalidateEmailCodes } from "./emailCodes.js";
import type { AdminCredentialInput, AdminMfaTarget, AdminSetMfaMethodInput } from "./input.js";
import { assertCurrent, requireFresh, strongVerificationRequired, throttle, type CurrentSession } from "./policy.js";
import { allowsEmail, identityMfa } from "./ports.js";
import { lastMethodChangeInTx, writeStoredMethodInTx } from "./methodChange.js";
import { getPasskeys, getState, lockAccount } from "./store.js";

type IdentityUser = NonNullable<Awaited<ReturnType<ModuleDeps["services"]["identity"]["getUserByPublicId"]>>>;
const capability = "customers.credentials.administer";
const ok = { ok: true } as const;

function adminRequiresAuthenticator(): DomainError {
  return conflict("ADMIN_REQUIRES_AUTHENTICATOR", "Administrators always use an authenticator app or passkey.");
}

function externalUnsupported(): DomainError {
  return conflict("EXTERNAL_ACCOUNT_UNSUPPORTED", "Accounts that sign in through an external identity provider use their provider or an authenticator app.");
}

function targetOf(input: AdminMfaTarget): { publicId: string; kind: "customer" | "staff" } {
  return "customerId" in input ? { publicId: input.customerId, kind: "customer" } : { publicId: input.staffId, kind: "staff" };
}

export function createCredentialAdmin(deps: ModuleDeps) {
  async function emailMailReady(): Promise<boolean> {
    try {
      return (await deps.services.jobAdmin.getEmailCodeMailReadiness()).ready === true;
    } catch {
      return false;
    }
  }

  async function deny(actor: SessionPrincipal, reasonCode: string, targetPublicId?: string) {
    await deps.audit.record({
      eventName: "admin.credentials.denied", category: "security", action: "authorize",
      outcome: "denied", severity: "WARN", reasonCode, actor: { userId: actor.userId, role: actor.role },
      resource: { type: "user", publicId: targetPublicId },
    });
  }

  interface ScopeOptions {
    /** Verification-method procedures: live administrator role only (R1). */
    adminOnly?: boolean;
    /** Reach external accounts too (setMfaMethod answers EXTERNAL_ACCOUNT_UNSUPPORTED itself). */
    allowExternal?: boolean;
    /** Which kind of account the target public ID must be. */
    targetKind?: "customer" | "staff";
  }

  function authorize(actor: SessionPrincipal, options: ScopeOptions = {}) {
    if (options.adminOnly && actor.role !== "admin") throw forbidden("ADMIN_ROLE_REQUIRED");
    if (!roleHasCapability(actor.role, capability)) throw forbidden("CAPABILITY_NOT_GRANTED");
    requireFresh(actor, deps.clock.now());
  }

  /**
   * Lead ruling (c): acting on another account is never authorised by e-mail-derived proof, and that cannot be
   * laundered by enrolling an app after an e-mail step-up: an actor whose account was ever e-mail-capable is refused.
   */
  async function requireStrongActor(actor: SessionPrincipal, current: CurrentSession, tx: Tx) {
    if (current.mfaProof === "email" || current.stepUpProof === "email") throw strongVerificationRequired();
    const facts = await identityMfa(deps).mfaMethodInTx(tx, actor.userId);
    if (!facts || facts.emailCapableSince !== null) throw strongVerificationRequired();
  }

  function kindMatches(target: IdentityUser, kind: ScopeOptions["targetKind"]) {
    return kind === undefined || (kind === "customer" ? target.role === "customer" : target.role !== "customer");
  }

  async function scope<T>(
    actor: SessionPrincipal, customerId: string, work: (tx: Tx, target: IdentityUser) => Promise<T>,
    preflight?: (candidate: IdentityUser) => Promise<void>, options: ScopeOptions = {},
  ): Promise<T> {
    try {
      authorize(actor, options);
      if (actor.userPublicId === customerId) throw forbidden("CANNOT_ADMINISTER_SELF");
      await throttle(deps, actor.userId);
      const identity = deps.services.identity;
      // This lookup only establishes lock order. Re-read the target authoritatively under lock.
      const candidate = await identity.getUserByPublicId(customerId);
      if (!candidate || (candidate.role === "admin" && actor.role !== "admin") || !kindMatches(candidate, options.targetKind))
        throw notFound("USER_NOT_FOUND");
      if (preflight) await preflight(candidate);
      return await deps.db.transaction(async (tx) => {
        await deps.services.assurance.lockLocalAdministratorPolicy(tx);
        // Two admins acting on one another must not acquire user locks in opposite order.
        let current: CurrentSession | undefined;
        if (actor.userId < candidate.id) current = await assertCurrent(deps, actor, tx);
        const target = await identity.getUserByPublicId(customerId, { tx, forUpdate: true });
        if (!target || target.id !== candidate.id || (target.role === "admin" && actor.role !== "admin")
          || !kindMatches(target, options.targetKind))
          throw notFound("USER_NOT_FOUND");
        if (actor.userId > candidate.id) current = await assertCurrent(deps, actor, tx);
        authorize(actor, options);
        await requireStrongActor(actor, current!, tx);
        if (target.authSource !== "local" && !options.allowExternal)
          throw conflict("LOCAL_ACCOUNT_REQUIRED", "This account uses an external identity provider.");
        if (target.status !== "active")
          throw conflict("TARGET_ACCOUNT_NOT_ACTIVE", "Credential administration is available only for active accounts.");
        return work(tx, target);
      });
    } catch (error) {
      if (error instanceof DomainError
        && ["NOT_FOUND", "FORBIDDEN", "STEP_UP_REQUIRED", "CONFLICT", "NOT_CONFIGURED"].includes(error.code)) {
        await deny(actor, error.reasonCode, customerId);
      }
      throw error;
    }
  }

  return {
    async administerCredential(actor: SessionPrincipal, input: AdminCredentialInput): Promise<{ ok: true; temporaryPassword?: string }> {
      function requireVerifiedAddress(target: IdentityUser) {
        if (!target.emailVerified) throw conflict("TARGET_EMAIL_UNVERIFIED", "Set-password email requires a verified address.");
      }
      return scope(actor, input.customerId, async (tx, target) => {
        const identity = deps.services.identity;
        if (input.mode === "email_link") requireVerifiedAddress(target);
        await identity.sessions.revokeAllForUser(target.id, { reason: "ADMIN_CREDENTIAL_CHANGE", tx });
        let generatedPassword: string | undefined;
        if (input.mode === "email_link") {
          // Never pass an emailed reset link back to the administrator, even in preview.
          if (target.role === "admin") await deps.services.assurance.assertLocalAdministratorMayLoseAccess(tx, target.id);
          await identity.issueAdminSetPasswordLink(target.id, { tx });
        } else {
          if (input.mode === "generate_temporary") generatedPassword = identity.generateTemporaryPassword();
          const password = input.mode === "enter_temporary" ? input.password : generatedPassword!;
          await identity.setPassword(target.id, password, { mustChange: true, tx });
        }
        await deps.audit.record({
          category: "admin", eventName: input.mode === "email_link" ? "admin.credentials.set_link_queued"
            : input.mode === "generate_temporary" ? "admin.credentials.temporary_generated" : "admin.credentials.temporary_set",
          action: "update", outcome: "completed", actor: { role: actor.role, userId: actor.userId },
          resource: { type: "user", publicId: target.publicId },
        }, tx);
        await deps.services.engagement.notify({
          userId: target.id, kind: "security.credential_changed", title: "Your password was changed by an administrator",
          body: "An administrator started a password change for your ReadyPackets account and signed out your sessions. Contact support if this was unexpected.",
          link: "/account/security", skipEmail: input.mode === "email_link",
        }, tx);
        return generatedPassword ? { ...ok, temporaryPassword: generatedPassword } : ok;
      }, input.mode === "email_link" ? async (target) => {
        requireVerifiedAddress(target);
        // The settings lookup can borrow its own pooled connection. Do not hold a
        // transaction during this advisory check; target eligibility is rechecked under lock.
        if (!(await deps.services.jobAdmin.getMailReadiness()).ready) {
          throw new DomainError("NOT_CONFIGURED", "MAIL_NOT_READY", "Set-password email is unavailable. Configure email delivery or use a temporary password.");
        }
      } : undefined);
    },
    async resetMfa(actor: SessionPrincipal, customerId: string) {
      return scope(actor, customerId, async (tx, target) => {
        await deps.services.identity.sessions.revokeAllForUser(target.id, { reason: "ADMIN_MFA_RESET", tx });
        await deps.services.assurance.resetSecondFactors(target.id, tx);
        // Increment 23 (D2.3, L2, LA1): every session's pending value ends; moves adding e-mail cool for 24 h.
        await identityMfa(deps).clearSessionPendingInTx(tx, target.id);
        await identityMfa(deps).stampChangeCoolingInTx(tx, target.id);
        await deps.audit.record({
          category: "admin", eventName: "admin.credentials.mfa_reset", action: "update", outcome: "completed",
          actor: { role: actor.role, userId: actor.userId }, resource: { type: "user", publicId: target.publicId },
        }, tx);
        await deps.services.engagement.notify({
          userId: target.id, kind: "security.mfa_reset", title: "Your authentication factors were reset",
          body: "An administrator reset your authenticators and signed out your sessions. Set up a new authenticator app at your next sign-in. Contact support if this was unexpected.",
          link: "/account/security",
        }, tx);
        return ok;
      });
    },
    /** `{ ready }` for the set-password e-mail option; same strong-actor rule as every procedure here. */
    async mailReadiness(actor: SessionPrincipal): Promise<{ ready: boolean }> {
      authorize(actor);
      const readiness = await deps.services.jobAdmin.getMailReadiness();
      await deps.db.transaction(async (tx) => requireStrongActor(actor, await assertCurrent(deps, actor, tx), tx));
      return { ready: readiness.ready === true };
    },
    /** Admin UI read (Credentials tab, staff list). Administrator role and strong actor proof; no step-up needed. */
    async getMfaMethod(actor: SessionPrincipal, input: AdminMfaTarget) {
      if (actor.role !== "admin") throw forbidden("ADMIN_ROLE_REQUIRED");
      if (!roleHasCapability(actor.role, capability)) throw forbidden("CAPABILITY_NOT_GRANTED");
      const { publicId, kind } = targetOf(input);
      const mailReady = await emailMailReady();
      return deps.db.transaction(async (tx) => {
        const current = await assertCurrent(deps, actor, tx);
        await requireStrongActor(actor, current, tx);
        const target = await deps.services.identity.getUserByPublicId(publicId, { tx });
        if (!target || !kindMatches(target, kind)) throw notFound("USER_NOT_FOUND");
        const facts = await identityMfa(deps).mfaMethodInTx(tx, target.id);
        if (!facts) throw notFound("USER_NOT_FOUND");
        const state = await getState(tx, target.id);
        const external = facts.authSource !== "local" || await identityMfa(deps).hasVerifiedEntraLinkInTx(tx, target.id);
        return {
          method: facts.stored, effectiveMethod: facts.effective, role: facts.role, external,
          emailVerified: facts.emailVerified, mailReady, totpEnrolled: state.totpEnrolled, passkeyCount: state.passkeyCount,
          self: target.id === actor.userId,
          emailMethodsAllowed: facts.role !== "admin" && !external,
          /** Increment 23 (LA2): "Waiting for the customer to choose at next sign-in" (stored method is authenticator). */
          choicePending: facts.choicePending === true,
          lastChange: await lastMethodChangeInTx(tx, target.id),
        };
      });
    },
    /**
     * D2/R1/R9/R10: set a user's stored verification method. Any change revokes ALL the user's sessions and
     * invalidates outstanding e-mail codes; to `email` removes app, passkeys and recovery codes through the reset
     * routine (last-local-administrator guard applies). Lock order: policy -> users -> sessions -> assurance account
     * -> e-mail codes.
     */
    async setMfaMethod(actor: SessionPrincipal, input: AdminSetMfaMethodInput): Promise<{ ok: true; method: MfaMethod; sessionsRevoked: number }> {
      const { publicId, kind } = targetOf(input);
      const method = input.method;
      const wantsEmail = allowsEmail(method);
      return scope(actor, publicId, async (tx, target) => {
        const identity = deps.services.identity;
        const ports = identityMfa(deps);
        const facts = await ports.mfaMethodInTx(tx, target.id);
        if (!facts) throw notFound("USER_NOT_FOUND");
        if (wantsEmail) {
          if (facts.role === "admin") throw adminRequiresAuthenticator();
          if (facts.authSource !== "local") throw externalUnsupported();
          // Advisory L1: under the user lock, a verified Entra link counts as external even on a local account.
          if (await ports.hasVerifiedEntraLinkInTx(tx, target.id)) throw externalUnsupported();
          if (!facts.emailVerified) throw conflict("EMAIL_NOT_VERIFIED", "This account's e-mail address is not verified, so e-mail codes cannot be used.");
        }
        if (facts.stored === method) return { ok: true as const, method, sessionsRevoked: 0 };
        const sessionsRevoked = await identity.sessions.revokeAllForUser(target.id, { reason: "ADMIN_MFA_METHOD_CHANGE", tx });
        const factorsRemoved = method === "email";
        if (factorsRemoved) await deps.services.assurance.resetSecondFactors(target.id, tx);
        await writeStoredMethodInTx(deps, tx, target.id, method, "administrator", { actorUserId: actor.userId });
        await invalidateEmailCodes(deps, tx, { userId: target.id });
        await deps.audit.record({
          category: "admin", eventName: "admin.user.mfa_method_changed", action: "update", outcome: "completed",
          actor: { role: actor.role, userId: actor.userId }, resource: { type: "user", publicId: target.publicId },
          attributes: { previous_method: facts.stored, method, factors_removed: factorsRemoved },
          safeCounts: { revoked_count: sessionsRevoked },
        }, tx);
        await deps.services.engagement.notify({
          userId: target.id, kind: "security.mfa_method_changed", title: "Your sign-in verification method was changed",
          body: "An administrator changed how you verify your sign-in and signed out your sessions. Contact support if this was unexpected.",
          link: "/account/security",
        }, tx);
        deps.logger.info("assurance.mfa_method.changed", { method, previousMethod: facts.stored, sessionsRevoked, factorsRemoved });
        return { ok: true as const, method, sessionsRevoked };
      }, wantsEmail ? async (candidate) => {
        // Advisory, outside any transaction; eligibility is rechecked under lock.
        if (candidate.role === "admin") throw adminRequiresAuthenticator();
        if (candidate.authSource !== "local") throw externalUnsupported();
        if (!candidate.emailVerified) throw conflict("EMAIL_NOT_VERIFIED", "This account's e-mail address is not verified, so e-mail codes cannot be used.");
        if (!await emailMailReady()) {
          throw new DomainError("NOT_CONFIGURED", "MAIL_NOT_READY", "E-mail codes need a working outgoing mail route. Configure e-mail delivery first.");
        }
      } : undefined, { adminOnly: true, allowExternal: true, targetKind: kind });
    },
    /**
     * R16/R19/R20 port for identity's role change (caller holds policy lock -> target user lock, same tx):
     * refused unless the account was never e-mail-capable AND has an enrolled authenticator app or passkey.
     */
    async promotionEligibilityInTx(tx: Tx, userId: number): Promise<{ eligible: true } | { eligible: false; reason: "used_email_codes" | "no_authenticator" }> {
      const facts = await identityMfa(deps).mfaMethodInTx(tx, userId);
      if (!facts) return { eligible: false, reason: "no_authenticator" };
      if (facts.emailCapableSince !== null) return { eligible: false, reason: "used_email_codes" };
      const account = await lockAccount(tx, userId, deps.clock.now());
      const passkeys = await getPasskeys(tx, userId);
      const strong = (account.totpSecretEnc !== null && account.totpFailures < TOTP_FAILURE_LIMIT) || passkeys.length > 0;
      return strong ? { eligible: true } : { eligible: false, reason: "no_authenticator" };
    },
  };
}
