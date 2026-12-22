import type { z } from "zod";
import { and, eq, isNull } from "drizzle-orm";
import { Secret } from "otpauth";
import QRCode from "qrcode";
import type { ModuleDeps } from "../../container.js";
import { isFirstChoiceMethod, firstChoiceOffer, type MfaMethod, type MfaProof, type StepUpFactor } from "../../../shared/mfaMethod.js";
import { readSetting } from "../platform/settingsRegistry.js";
import { MFA_CUSTOMER_METHODS } from "../identity/settings.js";
import { getRequestContext } from "../../core/requestContext.js";
import { conflict, DomainError, forbidden, notFound } from "../../core/errors.js";
import type { AuditEventInput, DbOrTx, SafeAttributeValue, SessionPrincipal, Tx } from "../../core/types.js";
import { rateLimitAddress } from "../../security/rateLimitAddress.js";
import { TOTP_FAILURE_LIMIT } from "./breakGlass.js";
import {
  EMAIL_CODE_RESEND_MS, EMAIL_CODE_TTL_MS, invalidateEmailCodes, issueEmailCode, liveIssuance, mailboxDigest, digestsEqual,
  retireIssuance, sendLimit, verifyEmailCode,
} from "./emailCodes.js";
import type { reissueFactor, SecondFactorInput, SendEmailCodeInput } from "./input.js";
import { recordMethodChangeInTx } from "./methodChange.js";
import * as passkeys from "./passkeys.js";
import { assertCurrent, badProof, isFull, requireFresh, requireFull, requireTransition, throttle, type CurrentSession } from "./policy.js";
import { allowsAuthenticator, allowsEmail, identityMfa, proofSessions, type MfaMethodFacts } from "./ports.js";
import { assuranceAccounts, assurancePasskeys, assuranceRecoveryCodes, type EmailCodePurpose } from "./schema.js";
import {
  getPasskeys, getState, lockAccount, recoveryCount, recoveryHash, replaceRecoveryCodes, secretAad, totp, totpStep,
  TOTP_TTL_MS, type AssuranceAccount,
} from "./store.js";

type EventOptions = Partial<Pick<AuditEventInput, "action" | "outcome" | "reasonCode" | "severity">> & {
  attributes?: Record<string, SafeAttributeValue>;
};
type ReissueFactor = z.infer<typeof reissueFactor>;
type LimitReason = "EMAIL_CODE_COOLDOWN" | "EMAIL_CODE_DAILY_LIMIT";
/** Proof result: true/false, or an e-mail delay that is already running (refused without counting). */
type ProofResult = boolean | { limited: LimitReason; retryAfterSeconds: number };
type AuditActor = Pick<SessionPrincipal, "userId" | "userPublicId" | "role">;
interface AuthenticationBinding {
  sessionId?: string;
  purpose?: passkeys.AuthenticationPurpose;
  /** True only when the caller established that the bound session is a live local-password session. */
  localSession?: boolean;
}

const clearedPending = { pendingTotpSecretEnc: null, pendingTotpExpiresAt: null, pendingTotpSessionId: null } as const;
const clearedTotpFailures = { totpFailures: 0, totpLockedUntil: null } as const;
const TOTP_COOLDOWN_THRESHOLD = 10;
const ok = { ok: true } as const;
const EMAIL_PURPOSES: ReadonlySet<string> = new Set<EmailCodePurpose>(["challenge", "step_up"]);

function rateLimited(reasonCode: string, retryAfterSeconds: number, message = "Too many attempts. Wait and try again."): DomainError {
  return new DomainError("RATE_LIMITED", reasonCode, message, { retryAfterSeconds });
}

function emailCodeNotAllowed(): DomainError {
  return new DomainError("FORBIDDEN", "EMAIL_CODE_NOT_ALLOWED", "E-mail codes are not available for this account or sign-in.");
}

function authenticatorNotAllowed(): DomainError {
  return new DomainError("FORBIDDEN", "AUTHENTICATOR_NOT_ALLOWED",
    "This account signs in with e-mail codes. An administrator can change its verification method.");
}

function recoveryNeedsStrongProof(): DomainError {
  return new DomainError("FORBIDDEN", "RECOVERY_CODES_REQUIRE_STRONG_PROOF",
    "Verify with your authenticator app or passkey to see recovery codes.");
}

/** Increment 23 (L3/L6): a first-choice re-check refused under lock; the caller's transaction rolls back. */
class ChoiceRefusal extends Error {
  constructor(readonly refusal: DomainError) { super(refusal.reasonCode); }
}
const CHOICE_REFUSALS: ReadonlySet<string> = new Set(["MFA_METHOD_NOT_OFFERED", "EMAIL_NOT_VERIFIED", "EXTERNAL_ACCOUNT_UNSUPPORTED", "EXTERNAL_SESSION"]);

function choiceError(reason: "MFA_METHOD_NOT_OFFERED" | "EMAIL_NOT_VERIFIED" | "MAIL_NOT_READY" | "MFA_METHOD_ALREADY_SET" | "NOT_A_CUSTOMER" | "EXTERNAL_SESSION" | "EXTERNAL_ACCOUNT_UNSUPPORTED" | "MFA_CHANGE_NOT_STARTED"): DomainError {
  switch (reason) {
    case "MFA_METHOD_NOT_OFFERED": return conflict(reason, "That verification method is not offered.");
    case "EMAIL_NOT_VERIFIED": return conflict(reason, "Verify your e-mail address before using e-mail codes.");
    case "MAIL_NOT_READY": return new DomainError("NOT_CONFIGURED", reason, "E-mail codes are unavailable right now. Choose the authenticator app or try again later.");
    case "MFA_METHOD_ALREADY_SET": return conflict(reason, "Your verification method is already set.");
    case "NOT_A_CUSTOMER": return new DomainError("FORBIDDEN", reason, "Only customer accounts can choose their verification method.");
    case "EXTERNAL_SESSION": return new DomainError("FORBIDDEN", reason, "This sign-in cannot change the verification method.");
    case "EXTERNAL_ACCOUNT_UNSUPPORTED": return conflict(reason, "Accounts that sign in with an external identity provider use an authenticator app or passkey.");
    default: return conflict(reason, "Choose a verification method first.");
  }
}

export function createFactorService(deps: ModuleDeps) {
  async function record(eventName: string, tx: Tx | undefined, actor?: AuditActor, options?: EventOptions, passkeyId?: string) {
    await deps.audit.record({
      category: "security", eventName, action: options?.action ?? "authenticate", outcome: options?.outcome ?? "completed",
      severity: options?.severity, reasonCode: options?.reasonCode,
      ...(options?.attributes && { attributes: options.attributes }),
      ...(actor && { actor: { userId: actor.userId, role: actor.role } }),
      ...(passkeyId ? { resource: { type: "passkey", publicId: passkeyId } }
        : actor ? { resource: { type: "user", publicId: actor.userPublicId } } : {}),
    }, tx);
  }

  async function actorTx<T>(
    actor: SessionPrincipal, work: (tx: Tx, account: AssuranceAccount, now: Date, current: CurrentSession) => Promise<T>,
    guardLocalAdmin = false,
  ): Promise<T> {
    return deps.db.transaction(async (tx) => {
      if (guardLocalAdmin) await deps.services.assurance.lockLocalAdministratorPolicy(tx);
      const current = await assertCurrent(deps, actor, tx);
      const now = deps.clock.now();
      return work(tx, await lockAccount(tx, actor.userId, now), now, current);
    });
  }

  /** Increment 23 (D3.3): with a session id, the SESSION-effective method (a choosing session's chosen method). */
  async function methodFacts(db: DbOrTx, userId: number, sessionId?: string): Promise<MfaMethodFacts> {
    const facts = await identityMfa(deps).mfaMethodInTx(db, userId, sessionId ? { sessionId } : {});
    if (!facts) throw new DomainError("UNAUTHENTICATED", "SESSION_NOT_CURRENT", "Your session has ended. Sign in again.");
    return facts;
  }

  /** R12: authenticator, passkey and recovery-code mutations need a method that includes the authenticator family. */
  async function requireAuthenticatorFamily(db: DbOrTx, userId: number, sessionId?: string): Promise<void> {
    if (!allowsAuthenticator((await methodFacts(db, userId, sessionId)).effective)) throw authenticatorNotAllowed();
  }

  /** Checked before the transaction, under the user lock at the start, and again before commit. */
  async function familyTx<T>(
    actor: SessionPrincipal, work: (tx: Tx, account: AssuranceAccount, now: Date, current: CurrentSession) => Promise<T>,
    guardLocalAdmin = false,
  ): Promise<T> {
    await requireAuthenticatorFamily(deps.db, actor.userId, actor.sessionId);
    return actorTx(actor, async (tx, account, now, current) => {
      await requireAuthenticatorFamily(tx, actor.userId, actor.sessionId);
      const result = await work(tx, account, now, current);
      await requireAuthenticatorFamily(tx, actor.userId, actor.sessionId);
      return result;
    }, guardLocalAdmin);
  }

  /**
   * Increment 23 (D3.5, L6): the first-sign-in re-check under the proof's locks. `commit: false` runs BEFORE the
   * code is evaluated; `commit: true` after it succeeded, in the same transaction. A refusal becomes ChoiceRefusal
   * (the transaction rolls back — proof included, L3 — and choiceDenied runs).
   */
  async function choiceGate(tx: Tx, actor: SessionPrincipal, commit: boolean): Promise<{ method: MfaMethod; otherSessionIds: string[] } | null> {
    try {
      return await identityMfa(deps).firstChoiceInTx(tx, actor.userId, actor.sessionId, { commit });
    } catch (error) {
      if (error instanceof DomainError && CHOICE_REFUSALS.has(error.reasonCode)) throw new ChoiceRefusal(error);
      throw error;
    }
  }

  /** D3.5 steps 3-5 (assurance side): audit, retire other sessions' setups and codes, in-app notice. Same tx. */
  async function choiceRecorded(tx: Tx, actor: SessionPrincipal, account: AssuranceAccount, now: Date, method: MfaMethod): Promise<void> {
    if (account.pendingTotpSessionId && account.pendingTotpSessionId !== actor.sessionId) {
      await tx.update(assuranceAccounts).set({ ...clearedPending, updatedAt: now }).where(eq(assuranceAccounts.id, account.id));
    }
    // This session's code (if any) was just redeemed; every other session's codes are retired.
    await invalidateEmailCodes(deps, tx, { userId: actor.userId });
    await recordMethodChangeInTx(tx, actor.userId, "first_sign_in", now);
    await record("auth.mfa_method.chosen", tx, actor, { action: "update", attributes: { method, source: "first_sign_in" } });
    await deps.services.engagement.notify({
      userId: actor.userId, kind: "security.mfa_method_chosen", title: "Two-step verification is set up",
      body: `Two-step verification is now set up for your account: ${method === "email" ? "e-mail codes" : "an authenticator app"}. If this was not you, reset your password and contact support.`,
      link: "/account/security", skipEmail: true,
    }, tx);
  }

  /**
   * L3/L6: after a refused first-choice re-check (the proof's transaction rolled back), a second transaction clears
   * this session's pending value, retires its pending TOTP setup and e-mail codes, and audits the refusal.
   */
  async function choiceDenied(actor: SessionPrincipal, refusal: DomainError): Promise<never> {
    try {
      await deps.db.transaction(async (tx) => {
        await assertCurrent(deps, actor, tx);
        const now = deps.clock.now();
        await identityMfa(deps).setSessionPendingInTx(tx, { userId: actor.userId, sessionId: actor.sessionId, pending: null });
        const account = await lockAccount(tx, actor.userId, now);
        if (account.pendingTotpSessionId === actor.sessionId) {
          await tx.update(assuranceAccounts).set({ ...clearedPending, updatedAt: now }).where(eq(assuranceAccounts.id, account.id));
        }
        await invalidateEmailCodes(deps, tx, { userId: actor.userId, sessionIds: [actor.sessionId] });
        await record("auth.mfa_method.choice_denied", tx, actor, { action: "update", outcome: "denied", reasonCode: refusal.reasonCode, severity: "WARN" });
      });
    } catch (error) {
      deps.logger.warn("assurance.mfa_choice.deny_cleanup_failed", { reasonCode: error instanceof DomainError ? error.reasonCode : "ERROR" });
    }
    throw refusal;
  }

  const onChoiceRefusal = (actor: SessionPrincipal) => (error: unknown): Promise<never> =>
    error instanceof ChoiceRefusal ? choiceDenied(actor, error.refusal) : Promise.reject(error);

  async function emailAudit(eventName: string, tx: Tx | undefined, actor: AuditActor, purpose: string, options: EventOptions = {}) {
    await record(eventName, tx, actor, { ...options, attributes: { purpose, factor: "email_code" } });
  }

  function authorizeTotpEnrollment(actor: SessionPrincipal, now: Date) {
    if (isFull(actor)) requireFresh(actor, now);
    else requireTransition(actor, "enroll_mfa");
  }

  async function countTotpFailure(tx: Tx, account: AssuranceAccount, now: Date, actor?: AuditActor): Promise<void> {
    const nextFailures = account.totpFailures + 1;
    const needsHardLock = nextFailures === TOTP_FAILURE_LIMIT;
    const protectLastAdmin = needsHardLock && actor?.role === "admin" && (await getPasskeys(tx, actor.userId)).length === 0
      && await deps.services.assurance.wouldLoseLastLocalAdministrator(tx, actor.userId);
    const hardLock = needsHardLock && !protectLastAdmin;
    // Keep attempts at one per maximum cooldown after reaching the cap; never reset or extend a running cooldown.
    const totpFailures = protectLastAdmin ? TOTP_FAILURE_LIMIT - 1 : nextFailures;
    const cooldownMs = totpFailures < TOTP_COOLDOWN_THRESHOLD
      ? 0
      : Math.min(3_600_000, 30_000 * 2 ** (totpFailures - TOTP_COOLDOWN_THRESHOLD));
    await tx.update(assuranceAccounts).set({
      totpFailures, totpLockedUntil: hardLock || !cooldownMs ? null : new Date(+now + cooldownMs), updatedAt: now,
    }).where(eq(assuranceAccounts.id, account.id));
    if (totpFailures !== TOTP_COOLDOWN_THRESHOLD && !needsHardLock) return;
    await record("auth.totp.locked", tx, actor, {
      action: "throttle", outcome: "denied", severity: protectLastAdmin ? "ERROR" : "WARN",
      reasonCode: protectLastAdmin ? "LOCAL_MFA_ADMIN_COOLDOWN" : hardLock ? "TOTP_REPLACEMENT_REQUIRED" : "TOTP_COOLDOWN",
    });
    await deps.services.engagement.notify({
      userId: account.userId, kind: "security.totp_locked",
      title: hardLock ? "Your authenticator app must be replaced" : "Authenticator attempts temporarily limited",
      body: hardLock
        ? "Authenticator app verification was disabled after repeated unsuccessful attempts. Use another verification method to replace the app, or contact support."
        : "Repeated unsuccessful attempts temporarily limited authenticator app verification. If these attempts were not yours, contact support.",
      link: "/account/security", skipEmail: true,
    }, tx);
  }

  async function proof(
    tx: Tx, account: AssuranceAccount, input: SecondFactorInput, binding: AuthenticationBinding,
    actor?: AuditActor,
  ): Promise<ProofResult> {
    const now = deps.clock.now();
    // R1/R9/D5: the live effective method decides which factors are acceptable, whatever the client sends.
    // Increment 23 (D3.3): session-aware — a choosing session is judged by the method it chose.
    const facts = await identityMfa(deps).mfaMethodInTx(tx, account.userId, binding.sessionId ? { sessionId: binding.sessionId } : {});
    if (!facts) return false;
    if (input.method === "email_code") {
      const purpose = binding.purpose;
      if (!allowsEmail(facts.effective) || !binding.localSession || !binding.sessionId || !purpose || !EMAIL_PURPOSES.has(purpose)) {
        if (actor) await emailAudit("auth.email_code.denied", tx, actor, purpose ?? "none", {
          outcome: "denied", reasonCode: "EMAIL_CODE_NOT_ALLOWED", severity: "WARN",
        });
        return false;
      }
      const subject = await deps.services.identity.getUser(account.userId, { tx });
      const address = subject?.emailVerified ? subject.email : null;
      const outcome = await verifyEmailCode(deps, tx, {
        account, sessionId: binding.sessionId, purpose: purpose as EmailCodePurpose, code: input.code, address, now,
      });
      if (outcome.result === "valid") {
        if (actor) await emailAudit("auth.email_code.verified", tx, actor, purpose);
        return true;
      }
      if (outcome.result === "limited") {
        if (actor) await emailAudit("auth.email_code.denied", tx, actor, purpose, {
          outcome: "denied", reasonCode: outcome.reason, severity: "WARN",
        });
        return { limited: outcome.reason, retryAfterSeconds: outcome.retryAfterSeconds };
      }
      if (actor) {
        await emailAudit("auth.email_code.denied", tx, actor, purpose, {
          outcome: "denied", reasonCode: "AUTHENTICATION_PROOF_INVALID", severity: "WARN",
        });
        if (outcome.locked) {
          await emailAudit("auth.email_code.locked", tx, actor, purpose, {
            action: "throttle", outcome: "denied", reasonCode: outcome.locked, severity: "WARN",
          });
        }
      }
      if (outcome.locked) {
        await deps.services.engagement.notify({
          userId: account.userId, kind: "security.email_code_locked", title: "E-mail code attempts temporarily limited",
          body: "Repeated unsuccessful e-mail code attempts temporarily limited sign-in verification. If these attempts were not yours, change your password and contact support.",
          link: "/account/security", skipEmail: true,
        }, tx);
      }
      return false;
    }
    if (!allowsAuthenticator(facts.effective)) return false;
    if (input.method === "totp") {
      if (!account.totpSecretEnc || account.totpFailures >= TOTP_FAILURE_LIMIT ||
        (account.totpLockedUntil && +account.totpLockedUntil > +now)) return false;
      const secret = deps.crypto.decrypt(account.totpSecretEnc, secretAad(account, false));
      const step = totpStep(secret, input.code, now);
      const replayed = step !== null && account.lastTotpStep !== null && step <= account.lastTotpStep;
      if (replayed)
        await record("auth.totp.replay_denied", tx, actor, { outcome: "denied", reasonCode: "TOTP_REPLAY", severity: "WARN" });
      if (step === null || replayed) {
        await countTotpFailure(tx, account, now, actor);
        return false;
      }
      await tx.update(assuranceAccounts).set({ ...clearedTotpFailures, lastTotpStep: step, updatedAt: now })
        .where(eq(assuranceAccounts.id, account.id));
      return true;
    }
    if (input.method === "recovery_code") {
      if (!account.recoverySetId) return false;
      const hash = recoveryHash(deps, account.userId, input.code);
      if (!hash) return false;
      const [result] = await tx.update(assuranceRecoveryCodes).set({ usedAt: now }).where(and(
        eq(assuranceRecoveryCodes.userId, account.userId), eq(assuranceRecoveryCodes.codeHash, hash), isNull(assuranceRecoveryCodes.usedAt),
      ));
      if (result.affectedRows !== 1) return false;
      await record("auth.recovery_code.redeemed", tx, actor);
      await deps.services.engagement.notify({
        userId: account.userId, kind: "security.recovery_code_used", title: "A recovery code was used",
        body: "A recovery code was used to verify your ReadyPackets account. If this was not you, contact support.",
        link: "/account/security",
      }, tx);
      return true;
    }
    if (!binding.sessionId || !binding.purpose) return false;
    const result = await passkeys.verifyAuthentication(deps, tx, { userId: account.userId, sessionId: binding.sessionId },
      binding.purpose, input.challengeId, input.response, actor?.userPublicId);
    if (result === "counter_regression") {
      await record("auth.passkey.counter_regression", tx, actor, {
        outcome: "denied", reasonCode: "PASSKEY_COUNTER_REGRESSION", severity: "WARN",
      });
    }
    return result === "valid";
  }

  /**
   * Increment 06 D7 (identity_engineer): after the transaction decided the outcome, publish the step signal to
   * the protection module. Never inside the tx; a signal failure never changes the verification result.
   */
  async function signInSignal(actor: SessionPrincipal, factor: SecondFactorInput, outcome: "success" | "failure"): Promise<void> {
    // E-mail codes feed the same second-factor signal as the authenticator app (D4).
    const kind = factor.method === "totp" || factor.method === "email_code" ? "mfa"
      : factor.method === "recovery_code" ? "recovery_code" : "passkey";
    try {
      await deps.services.identity.signInSignals?.publish({ kind, outcome, userId: actor.userId });
    } catch {
      /* best effort: the verification result stands */
    }
  }

  async function denied(eventName: string, actor: SessionPrincipal, tx?: Tx, factor?: SecondFactorInput) {
    await record(eventName, tx, actor, {
      outcome: "denied", reasonCode: "AUTHENTICATION_PROOF_INVALID", severity: "WARN",
      ...(factor?.method === "email_code" && { attributes: { factor: "email_code" } }),
    });
  }

  function proofOf(factor: SecondFactorInput): MfaProof {
    return factor.method === "email_code" ? "email" : "strong";
  }

  function stepUpFactorOf(factor: SecondFactorInput): StepUpFactor {
    return factor.method === "email_code" ? "email_code" : factor.method === "recovery_code" ? "recovery_code" : factor.method === "passkey" ? "passkey" : "totp";
  }

  function factorAttributes(factor: SecondFactorInput): EventOptions | undefined {
    return factor.method === "email_code" ? { attributes: { factor: "email_code" } } : undefined;
  }

  async function emailMailReady(): Promise<boolean> {
    try {
      return (await deps.services.jobAdmin.getEmailCodeMailReadiness()).ready === true;
    } catch {
      return false;
    }
  }

  /** In `both`, the last app or passkey may go (e-mail remains); recovery codes go with the last strong factor. */
  async function dropRecoveryWithoutStrongFactor(tx: Tx, account: AssuranceAccount, now: Date): Promise<void> {
    const [fresh] = await tx.select({ secret: assuranceAccounts.totpSecretEnc }).from(assuranceAccounts)
      .where(eq(assuranceAccounts.id, account.id)).limit(1);
    if (fresh?.secret || (await getPasskeys(tx, account.userId)).length > 0) return;
    await tx.delete(assuranceRecoveryCodes).where(eq(assuranceRecoveryCodes.userId, account.userId));
    await tx.update(assuranceAccounts).set({ recoverySetId: null, recoveryAcknowledgedAt: null, updatedAt: now })
      .where(eq(assuranceAccounts.id, account.id));
  }

  type SendRefusal = "EMAIL_CODE_NOT_ALLOWED" | "EMAIL_NOT_VERIFIED" | "MAIL_NOT_READY" | "AUTHENTICATION_PROOF_INVALID"
    | "RATE_LIMITED" | "EMAIL_CODE_RESEND_TOO_SOON" | "EMAIL_CODE_SEND_LIMIT" | "EMAIL_CODE_DAILY_LIMIT";

  function sendError(reason: SendRefusal, retryAfterSeconds?: number): DomainError {
    switch (reason) {
      case "EMAIL_CODE_NOT_ALLOWED": return emailCodeNotAllowed();
      case "EMAIL_NOT_VERIFIED": return conflict("EMAIL_NOT_VERIFIED", "Verify your e-mail address before using e-mail codes.");
      case "MAIL_NOT_READY":
        return new DomainError("NOT_CONFIGURED", "MAIL_NOT_READY", "E-mail codes are unavailable right now. Try again later or contact support.");
      case "AUTHENTICATION_PROOF_INVALID": return badProof();
      case "EMAIL_CODE_RESEND_TOO_SOON": return rateLimited(reason, retryAfterSeconds ?? 60, "Wait before asking for a new code.");
      case "EMAIL_CODE_SEND_LIMIT":
      case "EMAIL_CODE_DAILY_LIMIT": return rateLimited(reason, retryAfterSeconds ?? 60, "Too many codes were requested. Wait and try again.");
      default: return rateLimited("RATE_LIMITED", retryAfterSeconds ?? 60);
    }
  }

  return {
    /**
     * Increment 23 (D3.4): the first-sign-in choice. Only while the FIRST pending step is choose_mfa_method (N2).
     * Records this session's `first_choice` value; nothing about the account changes until the first proof.
     */
    async chooseMfaMethod(actor: SessionPrincipal, input: { method: string }) {
      requireTransition(actor, "choose_mfa_method");
      await throttle(deps, actor.userId);
      if (!isFirstChoiceMethod(input.method)) throw choiceError("MFA_METHOD_NOT_OFFERED");
      const method = input.method;
      // Readiness reads settings on its own connection; never inside the transaction.
      const mailReady = method === "email" ? await emailMailReady() : true;
      await actorTx(actor, async (tx) => {
        const facts = await methodFacts(tx, actor.userId, actor.sessionId);
        if (facts.role !== "customer") throw choiceError("NOT_A_CUSTOMER");
        if (actor.authMethod !== "local") throw choiceError("EXTERNAL_SESSION");
        if (facts.authSource !== "local" || await identityMfa(deps).hasVerifiedEntraLinkInTx(tx, actor.userId)) throw choiceError("EXTERNAL_ACCOUNT_UNSUPPORTED");
        if (!facts.choicePending) throw choiceError("MFA_METHOD_ALREADY_SET");
        const allowed = await readSetting(deps.settings, MFA_CUSTOMER_METHODS, tx);
        const option = firstChoiceOffer({ allowed, emailVerified: facts.emailVerified, mailReady }).methods.find((m) => m.method === method);
        if (!option) throw choiceError("MFA_METHOD_NOT_OFFERED");
        if (option.unavailableReason) throw choiceError(option.unavailableReason);
        const written = await identityMfa(deps).setSessionPendingInTx(tx, { userId: actor.userId, sessionId: actor.sessionId, pending: { kind: "first_choice", method } });
        if (!written) throw choiceError("EXTERNAL_SESSION");
        await record("auth.mfa_method.choice_started", tx, actor, { action: "update", attributes: { method } });
      });
      deps.logger.info("assurance.mfa_choice.started", { method });
      return ok;
    },
    /**
     * Increment 23 (D3.4): back to the choice before the first success. Only a remediation session holding a
     * `first_choice` value. Retires this session's pending TOTP setup and e-mail codes.
     */
    async resetMfaChoice(actor: SessionPrincipal) {
      if (actor.state !== "remediation") throw forbidden("TRANSITION_NOT_PERMITTED");
      await throttle(deps, actor.userId);
      await actorTx(actor, async (tx, account, now) => {
        const facts = await methodFacts(tx, actor.userId, actor.sessionId);
        if (!facts.choicePending) throw choiceError("MFA_METHOD_ALREADY_SET");
        if (facts.sessionPending?.kind !== "first_choice") throw choiceError("MFA_CHANGE_NOT_STARTED");
        await identityMfa(deps).setSessionPendingInTx(tx, { userId: actor.userId, sessionId: actor.sessionId, pending: null });
        if (account.pendingTotpSessionId === actor.sessionId) {
          await tx.update(assuranceAccounts).set({ ...clearedPending, updatedAt: now }).where(eq(assuranceAccounts.id, account.id));
        }
        await invalidateEmailCodes(deps, tx, { userId: actor.userId, sessionIds: [actor.sessionId] });
        await record("auth.mfa_method.choice_reset", tx, actor, { action: "update", attributes: { method: facts.sessionPending.method } });
      });
      return ok;
    },
    async getSecurityState(actor: SessionPrincipal) {
      const pre = await methodFacts(deps.db, actor.userId, actor.sessionId);
      // Readiness reads settings on its own connection; never inside the transaction.
      const mailReady = allowsEmail(pre.effective) ? await emailMailReady() : false;
      return deps.db.transaction(async (tx) => {
        // A session can be revoked between request resolution and this read.
        const current = await assertCurrent(deps, actor, tx);
        const facts = await methodFacts(tx, actor.userId, actor.sessionId);
        const emailCodeUnavailableReason = !allowsEmail(facts.effective) ? "METHOD_NOT_ALLOWED" as const
          : actor.authMethod !== "local" ? "EXTERNAL_SESSION" as const
            : !facts.emailVerified ? "EMAIL_NOT_VERIFIED" as const
              : !mailReady ? "MAIL_NOT_READY" as const : null;
        return {
          ...await getState(tx, actor.userId),
          method: facts.effective,
          emailCodeAvailable: emailCodeUnavailableReason === null,
          emailCodeUnavailableReason,
          sessionProof: { mfa: current.mfaProof, stepUp: current.stepUpProof },
          recoveryCodesRemaining: await recoveryCount(tx, actor.userId),
          /** Increment 23 (D4): this session's pending value. */
          pending: facts.sessionPending ?? null,
        };
      });
    },
    async verifySecondFactor(userId: number, input: SecondFactorInput, binding: AuthenticationBinding = {}): Promise<boolean> {
      await throttle(deps, userId);
      return deps.db.transaction(async (tx) => {
        // Trusted service interface; HTTP ceremonies use actorTx and require a live session.
        if (input.method === "totp") await deps.services.assurance.lockLocalAdministratorPolicy(tx);
        const subject = await deps.services.identity.getUser(userId, { tx, forUpdate: true });
        if (subject?.status !== "active" || subject.authSource !== "local") return false;
        const localSession = input.method === "email_code" && !!binding.sessionId
          && await identityMfa(deps).isEmailCodeSessionLive(tx, { sessionId: binding.sessionId, userId });
        const account = await lockAccount(tx, userId, deps.clock.now());
        const result = await proof(tx, account, input, { ...binding, localSession },
          { userId, userPublicId: subject.publicId, role: subject.role });
        return result === true;
      });
    },
    async sendEmailCode(actor: SessionPrincipal, input: SendEmailCodeInput) {
      const { purpose } = input;
      // R11: challenge only when the first pending step is mfa_challenge; step_up only on a full session.
      if (purpose === "challenge") requireTransition(actor, "mfa_challenge");
      else requireFull(actor);
      const refuse = async (reason: SendRefusal, retryAfterSeconds?: number, tx?: Tx): Promise<never> => {
        await emailAudit("auth.email_code.send_denied", tx, actor, purpose, {
          action: "create", outcome: "denied", reasonCode: reason, severity: "WARN",
        });
        deps.logger.info("assurance.email_code.send_denied", { purpose, reasonCode: reason });
        throw sendError(reason, retryAfterSeconds);
      };
      // R11: the per-IP budget uses the trusted-proxy client address and is taken before any row lock.
      const address = rateLimitAddress(getRequestContext()?.ipAddress);
      const ipBudget = await deps.rateLimiter.consume("auth_high_risk", `email_code:ip:${address}`);
      if (!ipBudget.allowed) return refuse("RATE_LIMITED", ipBudget.retryAfterSeconds);
      await throttle(deps, actor.userId);
      // R1/R9: never for administrators, external accounts or Entra/SAML sessions.
      if (actor.role === "admin" || actor.authMethod !== "local") return refuse("EMAIL_CODE_NOT_ALLOWED");
      if (purpose === "step_up" && input.password === undefined) return refuse("AUTHENTICATION_PROOF_INVALID");
      const pre = await methodFacts(deps.db, actor.userId, actor.sessionId);
      if (!allowsEmail(pre.effective)) return refuse("EMAIL_CODE_NOT_ALLOWED");
      if (!pre.emailVerified) return refuse("EMAIL_NOT_VERIFIED");
      // R14: a capture-only or disabled route does not count. Never falls back to QR enrolment.
      if (!await emailMailReady()) return refuse("MAIL_NOT_READY");
      let passwordFailed = false;
      const outcome = await actorTx(actor, async (tx, account, now) => {
        const facts = await methodFacts(tx, actor.userId, actor.sessionId);
        const subject = await deps.services.identity.getUser(actor.userId, { tx });
        if (!subject || !allowsEmail(facts.effective) || facts.role === "admin" || facts.authSource !== "local") {
          return { refused: "EMAIL_CODE_NOT_ALLOWED" as SendRefusal, tx };
        }
        if (!facts.emailVerified || !subject.emailVerified) return { refused: "EMAIL_NOT_VERIFIED" as SendRefusal, tx };
        const limit = await sendLimit(tx, account, actor.sessionId, now);
        if (limit) return { refused: limit.reason as SendRefusal, retryAfterSeconds: limit.retryAfterSeconds, tx };
        // R5/R11: for step-up the password is verified before a code is issued (and again at redemption).
        if (purpose === "step_up" && !await deps.services.identity.verifyPassword(actor.userId, input.password!, { tx })) {
          passwordFailed = true;
          return { refused: "AUTHENTICATION_PROOF_INVALID" as SendRefusal, tx };
        }
        await issueEmailCode(deps, tx, {
          account, sessionId: actor.sessionId, purpose, address: subject.email,
          name: subject.greetingName ?? subject.firstName ?? subject.name, now,
        });
        await emailAudit("auth.email_code.sent", tx, actor, purpose, { action: "create" });
        return { refused: null };
      }).catch(async (error: unknown) => {
        if (error instanceof DomainError && error.reasonCode === "MAIL_RECIPIENT_UNAVAILABLE") return { refused: "MAIL_NOT_READY" as SendRefusal };
        throw error;
      });
      if (passwordFailed) {
        try { await deps.services.identity.signInSignals?.publish({ kind: "password", outcome: "failure", userId: actor.userId }); }
        catch { /* best effort */ }
      }
      if (outcome.refused) return refuse(outcome.refused, "retryAfterSeconds" in outcome ? outcome.retryAfterSeconds : undefined);
      deps.logger.info("assurance.email_code.sent", { purpose });
      return { sent: true as const, expiresInSeconds: EMAIL_CODE_TTL_MS / 1000, resendAfterSeconds: EMAIL_CODE_RESEND_MS / 1000 };
    },
    /** Jobs pre-handoff guard (R4): current issuance, live local session, same verified address, not expired. */
    async canDeliverEmailCode(input: { issueId: string; userId: number; recipientAddress: string }): Promise<boolean> {
      try {
        const issue = await liveIssuance(deps, input.issueId, input.userId);
        if (!issue) return false;
        // Increment 23 (D3.3, M3): the issuance's session decides — its chosen first method, or (purpose
        // method_change) its self_change target; isEmailCodeSessionLive applies the same purpose + target rule.
        const facts = await identityMfa(deps).mfaMethodInTx(deps.db, input.userId, { sessionId: issue.sessionId });
        if (!facts || facts.status !== "active" || !facts.emailVerified) return false;
        if (issue.purpose === "method_change") {
          if (facts.sessionPending?.kind !== "self_change" || !allowsEmail(facts.sessionPending.method)) return false;
        } else if (!allowsEmail(facts.effective)) return false;
        const subject = await deps.services.identity.getUser(input.userId);
        if (!subject?.emailVerified) return false;
        if (!digestsEqual(issue.mailboxHash, mailboxDigest(deps, input.userId, subject.email))
          || !digestsEqual(issue.mailboxHash, mailboxDigest(deps, input.userId, input.recipientAddress))) return false;
        return await identityMfa(deps).isEmailCodeSessionLive(deps.db, { sessionId: issue.sessionId, userId: input.userId, purpose: issue.purpose });
      } catch {
        return false;
      }
    },
    /** A failed or refused handoff retires the issuance; the user asks for a new code. */
    async retireEmailCodeDelivery(input: { issueId: string; userId: number }): Promise<void> {
      await retireIssuance(deps, input.issueId, input.userId);
    },
    /** R3 port for identity: password change/reset, session end, promotion, Entra linking, host recovery. */
    async invalidateEmailCodesInTx(tx: Tx, input: { userId: number; sessionIds?: readonly string[] }): Promise<number> {
      return invalidateEmailCodes(deps, tx, input);
    },
    async beginTotpEnrollment(actor: SessionPrincipal) {
      authorizeTotpEnrollment(actor, deps.clock.now());
      await throttle(deps, actor.userId);
      return familyTx(actor, async (tx, account, now) => {
        authorizeTotpEnrollment(actor, now);
        if (!isFull(actor) && (account.totpSecretEnc || (await getPasskeys(tx, actor.userId)).length > 0))
          throw forbidden("TRANSITION_NOT_PERMITTED");
        const pendingLive = Boolean(account.pendingTotpSecretEnc && account.pendingTotpExpiresAt && +account.pendingTotpExpiresAt > +now);
        // Only the session that started a setup may resume it. A setup started under another sign-in is
        // replaced: this session receives a new secret and the earlier one stops working at once. The earlier
        // secret is never shown again, so an abandoned setup neither blocks its owner nor leaks.
        const resume = pendingLive && account.pendingTotpSessionId === actor.sessionId;
        const secret = resume
          ? deps.crypto.decrypt(account.pendingTotpSecretEnc!, secretAad(account, true))
          : new Secret({ size: 20 }).base32;
        const subject = await deps.services.identity.getUser(actor.userId, { tx });
        if (subject?.authSource !== "local") throw forbidden("LOCAL_ACCOUNT_REQUIRED");
        const otpauthUri = totp(secret, subject.email).toString();
        const qrDataUrl = await QRCode.toDataURL(otpauthUri, { errorCorrectionLevel: "M", width: 240 });
        if (!resume) {
          await tx.update(assuranceAccounts).set({
            pendingTotpSecretEnc: deps.crypto.encrypt(secret, secretAad(account, true)),
            pendingTotpExpiresAt: new Date(+now + TOTP_TTL_MS), pendingTotpSessionId: actor.sessionId, updatedAt: now,
          }).where(eq(assuranceAccounts.id, account.id));
          if (pendingLive) {
            await record("auth.totp.enrollment_superseded", tx, actor, {
              action: "update", reasonCode: "TOTP_SETUP_SUPERSEDED", severity: "WARN",
            });
          }
          await record("auth.totp.enrollment_started", tx, actor, { action: "create" });
        }
        return { secret, otpauthUri, qrDataUrl };
      });
    },
    async confirmTotpEnrollment(actor: SessionPrincipal, code: string) {
      authorizeTotpEnrollment(actor, deps.clock.now());
      await throttle(deps, actor.userId);
      const refusal: { stale: "TOTP_SETUP_EXPIRED" | "TOTP_SETUP_REPLACED" | null } = { stale: null };
      const result = await familyTx(actor, async (tx, account, now, current) => {
        authorizeTotpEnrollment(actor, now);
        // Increment 23 (L6): the first-choice re-check runs before the code is looked at.
        if (!isFull(actor)) await choiceGate(tx, actor, false);
        if (!isFull(actor) && account.totpSecretEnc) {
          await denied("auth.totp.enrollment_denied", actor, tx);
          return null;
        }
        // A stale setup is refused before the code is looked at, so the distinct answer says nothing about
        // the code. The page uses it to show a new QR code instead of repeating "that code didn't match".
        // A setup that was already cleared (the clean-up job removes expired ones) counts as expired.
        const pendingSecretEnc = account.pendingTotpSecretEnc;
        const stale = !pendingSecretEnc || !account.pendingTotpExpiresAt || +account.pendingTotpExpiresAt <= +now ? "TOTP_SETUP_EXPIRED"
          : account.pendingTotpSessionId !== actor.sessionId ? "TOTP_SETUP_REPLACED" : null;
        if (stale || !pendingSecretEnc) {
          await record("auth.totp.enrollment_denied", tx, actor, { outcome: "denied", reasonCode: stale ?? "TOTP_SETUP_EXPIRED", severity: "WARN" });
          refusal.stale = stale ?? "TOTP_SETUP_EXPIRED";
          return null;
        }
        const secret = deps.crypto.decrypt(pendingSecretEnc, secretAad(account, true));
        const step = totpStep(secret, code, now);
        if (step === null) {
          await denied("auth.totp.enrollment_denied", actor, tx);
          return null;
        }
        await tx.update(assuranceAccounts).set({
          ...clearedPending, ...clearedTotpFailures,
          totpSecretEnc: deps.crypto.encrypt(secret, secretAad(account, false)), lastTotpStep: step, updatedAt: now,
        }).where(eq(assuranceAccounts.id, account.id));
        const recovery = account.recoverySetId
          ? { recoveryCodes: null, recoverySetId: null }
          : await replaceRecoveryCodes(deps, tx, account, now);
        await record(account.totpSecretEnc ? "auth.totp.replaced" : "auth.totp.enrolled", tx, actor, { action: "update" });
        // Increment 23 (D3.5): the first confirmed authenticator of a choosing account records `authenticator`.
        if (!isFull(actor)) {
          const chosen = await choiceGate(tx, actor, true);
          if (chosen) await choiceRecorded(tx, actor, { ...account, ...clearedPending }, now, chosen.method);
        }
        // Lead ruling (b): confirming the new app IS proof of the new factor. A full session whose verification
        // or step-up came from an e-mail code becomes strong here, so the recovery codes it receives are shown
        // to strong proof only (R12/R18). Administration stays refused through the sticky e-mail marker (ruling c).
        const upgrade = isFull(actor) && (current.mfaProof === "email" || current.stepUpProof === "email");
        const issued = !isFull(actor)
          ? await proofSessions(deps).markMfaVerified(actor.sessionId, { tx, proof: "strong" })
          : upgrade ? await proofSessions(deps).markStepUp(actor.sessionId, { tx, proof: "strong" }) : undefined;
        return { data: recovery, issued };
      }).catch(onChoiceRefusal(actor));
      // Thrown after the transaction so the refusal stays in the audit trail.
      if (refusal.stale) {
        throw conflict(refusal.stale, refusal.stale === "TOTP_SETUP_EXPIRED"
          ? "This authenticator setup has expired. Start the setup again and scan the new QR code."
          : "This authenticator setup was replaced by a newer one. Start the setup again and scan the new QR code.");
      }
      if (!result) throw badProof();
      return result;
    },
    async acknowledgeRecoveryCodes(actor: SessionPrincipal, recoverySetId: string) {
      if (!isFull(actor)) requireTransition(actor, "acknowledge_recovery_codes");
      return familyTx(actor, async (tx, account, now) => {
        if (account.recoverySetId !== recoverySetId)
          throw conflict("RECOVERY_SET_CHANGED", "This recovery-code set has changed. Start a new recovery-code setup.");
        if (!account.recoveryAcknowledgedAt) {
          await tx.update(assuranceAccounts).set({ recoveryAcknowledgedAt: now, updatedAt: now }).where(eq(assuranceAccounts.id, account.id));
          await record("auth.recovery_codes.acknowledged", tx, actor, { action: "transition" });
        }
        return ok;
      });
    },
    async recoverUnacknowledgedCodes(actor: SessionPrincipal, factor: ReissueFactor) {
      requireTransition(actor, "acknowledge_recovery_codes");
      await throttle(deps, actor.userId);
      const result = await familyTx(actor, async (tx, account, now, current) => {
        // R12: never shown or reissued to a session whose verification came from an e-mail code.
        if (current.mfaProof === "email") throw recoveryNeedsStrongProof();
        if (account.recoveryAcknowledgedAt || await proof(tx, account, factor, { sessionId: actor.sessionId, purpose: "recovery_reissue" }, actor) !== true) {
          await denied("auth.recovery_codes.reissue_denied", actor, tx);
          return null;
        }
        const batch = await replaceRecoveryCodes(deps, tx, account, now);
        await record("auth.recovery_codes.reissued", tx, actor, { action: "update" });
        return batch;
      }, actor.role === "admin" && factor.method === "totp");
      if (!result) throw badProof();
      return result;
    },
    async regenerateRecoveryCodes(actor: SessionPrincipal) {
      requireFresh(actor, deps.clock.now());
      await throttle(deps, actor.userId);
      return familyTx(actor, async (tx, account, now, current) => {
        requireFresh(actor, now);
        if (current.stepUpProof === "email" || current.mfaProof === "email") throw recoveryNeedsStrongProof();
        const batch = await replaceRecoveryCodes(deps, tx, account, now);
        await record("auth.recovery_codes.regenerated", tx, actor, { action: "update" });
        return batch;
      });
    },
    async beginPasskeyAuthentication(actor: SessionPrincipal, purpose: passkeys.AuthenticationPurpose) {
      if (purpose === "challenge") requireTransition(actor, "mfa_challenge");
      else if (purpose === "recovery_reissue") requireTransition(actor, "acknowledge_recovery_codes");
      else requireFull(actor);
      await throttle(deps, actor.userId);
      return familyTx(actor, (tx) => passkeys.beginAuthentication(deps, tx, actor, purpose));
    },
    async challenge(actor: SessionPrincipal, factor: SecondFactorInput) {
      requireTransition(actor, "mfa_challenge");
      await throttle(deps, actor.userId);
      let limited: { limited: LimitReason; retryAfterSeconds: number } | null = null;
      const issued = await actorTx(actor, async (tx, account, now) => {
        // Increment 23 (L6): the first-choice re-check runs before the code is looked at.
        await choiceGate(tx, actor, false);
        const result = await proof(tx, account, factor, {
          sessionId: actor.sessionId, purpose: "challenge", localSession: actor.authMethod === "local",
        }, actor);
        if (result !== true) {
          if (typeof result === "object") limited = result;
          await denied("auth.mfa.challenge_denied", actor, tx, factor);
          return null;
        }
        await record("auth.mfa.verified", tx, actor, factorAttributes(factor));
        // Increment 23 (D3.5): the first successful challenge of a choosing account records the chosen method.
        const chosen = await choiceGate(tx, actor, true);
        if (chosen) await choiceRecorded(tx, actor, account, now, chosen.method);
        return proofSessions(deps).markMfaVerified(actor.sessionId, { tx, proof: proofOf(factor) });
      }, actor.role === "admin" && factor.method === "totp").catch(onChoiceRefusal(actor));
      const delay = limited as { limited: LimitReason; retryAfterSeconds: number } | null;
      if (delay) throw rateLimited(delay.limited, delay.retryAfterSeconds);
      await signInSignal(actor, factor, issued ? "success" : "failure");
      if (!issued) throw badProof();
      return issued;
    },
    async stepUp(actor: SessionPrincipal, password: string | undefined, factor: SecondFactorInput) {
      requireFull(actor);
      await throttle(deps, actor.userId);
      let limited: { limited: LimitReason; retryAfterSeconds: number } | null = null;
      const issued = await actorTx(actor, async (tx, account) => {
        // A full Entra session may use a fresh local strong factor without a local password (main's rule).
        // Local sessions must still verify the current password; recovery codes are not Entra step-up proofs,
        // and e-mail codes are never accepted from an Entra session (R9).
        const primaryValid = actor.authMethod === "entra"
          ? factor.method === "totp" || factor.method === "passkey"
          : password !== undefined && await deps.services.identity.verifyPassword(actor.userId, password, { tx });
        const result = primaryValid
          ? await proof(tx, account, factor, { sessionId: actor.sessionId, purpose: "step_up", localSession: actor.authMethod === "local" }, actor)
          : false;
        if (result !== true) {
          if (typeof result === "object") limited = result;
          await denied("auth.step_up.denied", actor, tx, factor);
          return null;
        }
        await record("auth.step_up.verified", tx, actor, factorAttributes(factor));
        // Increment 23 (M1): the factor family is recorded with the step-up (D5.2 reads it).
        return proofSessions(deps).markStepUp(actor.sessionId, { tx, proof: proofOf(factor), factor: stepUpFactorOf(factor) });
      }, actor.role === "admin" && factor.method === "totp");
      const delay = limited as { limited: LimitReason; retryAfterSeconds: number } | null;
      if (delay) throw rateLimited(delay.limited, delay.retryAfterSeconds);
      await signInSignal(actor, factor, issued ? "success" : "failure");
      if (!issued) throw badProof();
      return issued;
    },
    async disableTotp(actor: SessionPrincipal) {
      requireFresh(actor, deps.clock.now());
      return familyTx(actor, async (tx, account, now) => {
        requireFresh(actor, now);
        const both = (await methodFacts(tx, actor.userId, actor.sessionId)).effective === "both";
        if (!both && (await getPasskeys(tx, actor.userId)).length < 1)
          throw conflict("LAST_STRONG_FACTOR", "Register a passkey before removing your authenticator app.");
        await tx.update(assuranceAccounts).set({
          ...clearedPending, ...clearedTotpFailures, totpSecretEnc: null, lastTotpStep: null, updatedAt: now,
        }).where(eq(assuranceAccounts.id, account.id));
        if (both) await dropRecoveryWithoutStrongFactor(tx, account, now);
        await record("auth.totp.disabled", tx, actor, { action: "delete" });
        return ok;
      });
    },
    async listPasskeys(actor: SessionPrincipal) {
      requireFull(actor);
      return deps.db.transaction(async (tx) => {
        await assertCurrent(deps, actor, tx);
        return (await getPasskeys(tx, actor.userId)).map((key) => ({
          publicId: key.publicId, name: deps.crypto.decrypt(key.nameEnc, `assurance_passkeys.name_enc:${key.publicId}`),
          createdAt: key.createdAt, lastUsedAt: key.lastUsedAt,
        }));
      });
    },
    async beginPasskeyRegistration(actor: SessionPrincipal) {
      requireFresh(actor, deps.clock.now());
      await throttle(deps, actor.userId);
      return familyTx(actor, async (tx, _account, now) => {
        requireFresh(actor, now);
        const subject = await deps.services.identity.getUser(actor.userId, { tx });
        if (!subject || (subject.authSource !== "local" && actor.authMethod !== "entra"))
          throw forbidden("LOCAL_ACCOUNT_REQUIRED");
        return passkeys.beginRegistration(deps, tx, actor, subject.email);
      });
    },
    async finishPasskeyRegistration(actor: SessionPrincipal, challengeId: string, response: Parameters<typeof passkeys.finishRegistration>[4], name: string) {
      requireFresh(actor, deps.clock.now());
      await throttle(deps, actor.userId);
      const publicId = await familyTx(actor, async (tx, _account, now) => {
        requireFresh(actor, now);
        const id = await passkeys.finishRegistration(deps, tx, actor, challengeId, response, name);
        if (id) await record("auth.passkey.registered", tx, actor, { action: "create" }, id);
        else await denied("auth.passkey.registration_denied", actor, tx);
        return id;
      });
      if (!publicId) throw badProof();
      return ok;
    },
    async renamePasskey(actor: SessionPrincipal, publicId: string, name: string) {
      requireFresh(actor, deps.clock.now());
      const result = await familyTx(actor, async (tx, _account, now) => {
        requireFresh(actor, now);
        const key = (await getPasskeys(tx, actor.userId)).find((item) => item.publicId === publicId);
        if (!key) {
          await record("auth.passkey.manage_denied", tx, actor, { outcome: "denied", reasonCode: "PASSKEY_NOT_FOUND", severity: "WARN" });
          return false;
        }
        await tx.update(assurancePasskeys).set({
          nameEnc: deps.crypto.encrypt(name, `assurance_passkeys.name_enc:${publicId}`), updatedAt: now,
        }).where(eq(assurancePasskeys.id, key.id));
        await record("auth.passkey.renamed", tx, actor, { action: "update" }, publicId);
        return true;
      });
      if (!result) throw notFound("PASSKEY_NOT_FOUND");
      return ok;
    },
    async removePasskey(actor: SessionPrincipal, publicId: string) {
      requireFresh(actor, deps.clock.now());
      const result = await familyTx(actor, async (tx, account, now) => {
        requireFresh(actor, now);
        const keys = await getPasskeys(tx, actor.userId);
        const key = keys.find((item) => item.publicId === publicId);
        if (!key) {
          await record("auth.passkey.manage_denied", tx, actor, { outcome: "denied", reasonCode: "PASSKEY_NOT_FOUND", severity: "WARN" });
          return false;
        }
        const both = (await methodFacts(tx, actor.userId, actor.sessionId)).effective === "both";
        if (!both && keys.length < 2 && !account.totpSecretEnc)
          throw conflict("LAST_STRONG_FACTOR", "Register another passkey or authenticator app before removing this passkey.");
        if (actor.role === "admin" && keys.length === 1 && account.totpFailures >= TOTP_FAILURE_LIMIT)
          await deps.services.assurance.assertLocalAdministratorMayLoseAccess(tx, actor.userId);
        await tx.delete(assurancePasskeys).where(eq(assurancePasskeys.id, key.id));
        if (both) await dropRecoveryWithoutStrongFactor(tx, account, now);
        await record("auth.passkey.removed", tx, actor, { action: "delete" }, publicId);
        return true;
      }, actor.role === "admin");
      if (!result) throw notFound("PASSKEY_NOT_FOUND");
      return ok;
    },
  };
}
