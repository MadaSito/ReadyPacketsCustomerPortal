/**
 * THE single account-transition service (architecture §4.3, master prompt §5).
 *
 * Derives the ordered list of incomplete prerequisites from AUTHORITATIVE state only (the users row and
 * assurance.getAssuranceState). Nothing in the browser, the URL or a previous response can advance a
 * step. The client renders `nextStep` (= pendingSteps[0]); completing a step simply re-derives.
 *
 * MFA is mandatory for every role in this rebuild (local TOTP via assurance).
 *
 * Increment 17 (D5, R1, R9, R10, R12, R13, R14): the account's EFFECTIVE verification method
 * (shared/mfaMethod.ts effectiveMfaMethod — `authenticator` for administrators and external accounts) decides which
 * factor satisfies the challenge. E-mail codes only ever count on a LOCAL session. A session's MFA timestamp counts
 * only together with an acceptable recorded proof (proofAccepted); timestamps alone never imply strength.
 */
import type { ModuleDeps, Services } from "../../container.js";
import type { DbOrTx, Tx } from "../../core/types.js";
import { TRANSITION_STEPS, type AuthMethod, type TransitionStep, type UserRole } from "../../../shared/domain.js";
import { effectiveMfaMethod, firstChoiceOf, firstChoiceOffer, isChoosingAccount, sessionEffectiveMfaMethod, type MfaMethod, type MfaPendingKind, type MfaProof } from "../../../shared/mfaMethod.js";
import { readSetting } from "../platform/settingsRegistry.js";
import { MFA_CUSTOMER_METHODS } from "./settings.js";

/** Increment 06 D13 port (owner assurance maintainer, `server/modules/compliance/policyEnforcement*.ts`). */
export interface PolicyEnforcementPort {
  /** One cheap indexed query. false for unpublished / mode none / break-glass. Throws on DB failure (fail closed). */
  requiresRemediation(userId: number, role: UserRole, tx?: DbOrTx): Promise<boolean>;
}

/**
 * Increment 12 (D2) port (owner integrations maintainer, `server/modules/onboarding`), at
 * `deps.services.onboarding.port`. Consulted for customers only. Returns false when the wizard is disabled,
 * nothing is published, the audience does not match, or under the host break-glass override. Throws on a
 * database failure (fail closed: the session is refused).
 */
export interface OnboardingPort {
  requiresOnboarding(userId: number, role: UserRole, tx?: DbOrTx, opts?: { userCreatedAt?: Date }): Promise<boolean>;
  /** True when the wizard is required for this user and its published version has an `mfa` step. */
  hasPreMfaIntro(userId: number, tx?: DbOrTx): Promise<boolean>;
}

/** Steps the welcome wizard's `/welcome` screen may host before MFA exists (when `hasPreMfaIntro`). */
export const WELCOME_PRE_MFA_STEPS: ReadonlySet<TransitionStep> = new Set(["enroll_mfa", "acknowledge_recovery_codes"]);

type TransitionUser = {
  id: number; emailVerifiedAt: Date | null; mustChangePassword: boolean; role: UserRole; createdAt?: Date;
  /** Increment 17. Missing values fail safe: an unknown source counts as external, an unknown method as authenticator. */
  authSource?: AuthMethod; mfaMethod?: MfaMethod;
  /** Increment 23 (D3.1): non-null = a local customer waiting for its first method. Missing = not choosing. */
  mfaChoicePendingSince?: Date | null;
};

/** What the transition service reads from a session row. `mfaProof` missing = no proof (never verified). */
export type TransitionSession = {
  mfaVerifiedAt: Date | null; mfaProof?: MfaProof | null; authMethod?: AuthMethod;
  /** Increment 23 (D3.1, M3): this session's pending method; only kind `first_choice` affects derivation. */
  mfaPendingKind?: MfaPendingKind | null; mfaPendingMethod?: MfaMethod | null;
};

/** Increment 17: the effective method of a (possibly partial) users row — the ONE shared rule, fail-safe defaults. */
export function effectiveMethodOf(user: { role: UserRole; authSource?: AuthMethod; mfaMethod?: MfaMethod }): MfaMethod {
  return effectiveMfaMethod({ role: user.role, authSource: user.authSource ?? "entra", mfaMethod: user.mfaMethod ?? "authenticator" });
}

/**
 * Increment 17 (R1, R9, R10): whether a recorded proof satisfies the account's effective method on this session.
 * `strong` (authenticator app, passkey, recovery code, trusted Entra MFA) always does. `email` does only when the
 * effective method allows e-mail AND the session signed in with a local password. NULL / unknown never does.
 */
export function proofAccepted(proof: MfaProof | null | undefined, effective: MfaMethod, sessionAuthMethod: AuthMethod | undefined): boolean {
  if (proof === "strong") return true;
  if (proof === "email") return effective !== "authenticator" && sessionAuthMethod === "local";
  return false;
}

export interface TransitionFacts {
  emailVerified: boolean;
  mustChangePassword: boolean;
  mfaEnrolled: boolean;
  recoveryCodesAcknowledged: boolean;
  /** The current session has passed an MFA challenge (or proved possession during enrollment). */
  sessionMfaVerified: boolean;
  /**
   * The session was established through Entra ID and its multi-factor assertion was trusted at sign-in
   * (decision 4). Such a session does not need a LOCAL factor — unless a forced password change is pending
   * (host recovery), which always requires local enrolment.
   */
  entraMfaSession?: boolean;
  /** Increment 06 D13: the compliance enforcement port says a required policy must be accepted to continue. */
  policyAcceptanceRequired?: boolean;
  /** Increment 12 (D2): the onboarding port says this customer must complete the welcome wizard. */
  onboardingRequired?: boolean;
  /** Increment 17: effectiveMfaMethod of the account (`authenticator` when absent). */
  effectiveMethod?: MfaMethod;
  /** Increment 17: an authenticator app or passkey is enrolled (assurance). Absent ⇒ `mfaEnrolled` (main semantics). */
  authenticatorEnrolled?: boolean;
  /** Increment 17 (R12): an unacknowledged recovery-code set exists. Absent ⇒ authenticatorEnrolled && !acknowledged. */
  recoveryCodesPending?: boolean;
  /** Increment 17 (R10): the ACCEPTED proof of this session's verification (null when not verified). */
  sessionProof?: MfaProof | null;
  /**
   * Increment 23 (D3.3): the account is choosing, two methods are available by database facts and this LOCAL
   * session has not chosen yet. Adds `choose_mfa_method` and suppresses every MFA step (they follow the choice).
   */
  mfaChoiceRequired?: boolean;
}

/**
 * Pure derivation — every ordering is unit tested. Output order always follows TRANSITION_STEPS.
 *
 * Entra sessions (any mode) are derived exactly as on `main` (R9): only the authenticator family counts.
 * Local sessions (increment 17):
 *  - `enroll_mfa` only when the effective method is `authenticator` and no app/passkey is enrolled; an unverified
 *    address never leads to QR enrolment (`verify_email` first, then the e-mail code challenge — R5, R14).
 *  - `mfa_challenge` until the session holds an accepted proof, whenever a factor the method allows exists or will
 *    exist after verify_email (`email`/`both` always have the e-mail factor once the address is verified).
 *  - `acknowledge_recovery_codes` from the existence of an unacknowledged recovery set, only on a strong-proof
 *    session, never when the method is `email` (R12).
 */
export function deriveSteps(facts: TransitionFacts): TransitionStep[] {
  const pending = new Set<TransitionStep>();
  if (!facts.emailVerified) pending.add("verify_email");
  const authenticatorEnrolled = facts.authenticatorEnrolled ?? facts.mfaEnrolled;
  if (facts.mfaChoiceRequired === true && facts.entraMfaSession !== true) {
    // Increment 23 (D3.3): nothing about MFA can be decided before the choice; the step replaces them.
    pending.add("choose_mfa_method");
  } else if (facts.entraMfaSession === true) {
    // Exactly main's rule (the e-mail factor never exists on an Entra session).
    const entraWaiver = facts.sessionMfaVerified && !facts.mustChangePassword;
    if (authenticatorEnrolled && !facts.sessionMfaVerified) pending.add("mfa_challenge");
    if (!authenticatorEnrolled && !entraWaiver) pending.add("enroll_mfa");
    if (authenticatorEnrolled && !facts.recoveryCodesAcknowledged && !entraWaiver) pending.add("acknowledge_recovery_codes");
  } else {
    const effective = facts.effectiveMethod ?? "authenticator";
    const strongAllowed = effective !== "email";
    const emailAllowed = effective !== "authenticator";
    const recoveryPending = facts.recoveryCodesPending ?? (authenticatorEnrolled && !facts.recoveryCodesAcknowledged);
    if (!facts.sessionMfaVerified && ((strongAllowed && authenticatorEnrolled) || emailAllowed)) pending.add("mfa_challenge");
    if (effective === "authenticator" && !authenticatorEnrolled) pending.add("enroll_mfa");
    const strongSession = facts.sessionMfaVerified && (facts.sessionProof ?? "strong") === "strong";
    if (strongAllowed && authenticatorEnrolled && recoveryPending && strongSession) pending.add("acknowledge_recovery_codes");
  }
  if (facts.mustChangePassword) pending.add("change_password");
  if (facts.onboardingRequired === true) pending.add("complete_onboarding");
  if (facts.policyAcceptanceRequired === true) pending.add("accept_policy");
  return TRANSITION_STEPS.filter((step) => pending.has(step));
}

/**
 * Increment 17: the MFA part of the facts from authoritative inputs (pure; unit tested for every combination).
 * E-mail is a factor only for a local session whose effective method allows it and whose address is verified
 * locally; a session counts as verified only with an accepted proof (proofAccepted).
 */
export function mfaFacts(input: {
  user: Pick<TransitionUser, "emailVerifiedAt" | "mustChangePassword" | "role" | "authSource" | "mfaMethod" | "mfaChoicePendingSince">;
  session: TransitionSession | undefined;
  authenticatorEnrolled: boolean;
  recoveryCodesAcknowledged: boolean;
  recoveryCodesPending?: boolean;
  /** Increment 23 (S2): methods customers may choose. Absent ⇒ the code default {authenticator, email}. */
  customerMethods?: readonly MfaMethod[];
}): Omit<TransitionFacts, "policyAcceptanceRequired" | "onboardingRequired"> {
  const { user, session, authenticatorEnrolled } = input;
  const entra = session?.authMethod === "entra";
  const emailVerified = user.emailVerifiedAt !== null;
  // Increment 23 (D3.3): THE session-aware rule. A choosing account's local session uses the method it chose;
  // everything else (and every caller without a session) uses the user-level effective method.
  const choosing = !entra && session?.authMethod === "local" && isChoosingAccount({ role: user.role, authSource: user.authSource, mfaChoicePendingSince: user.mfaChoicePendingSince });
  const effective = entra
    ? "authenticator"
    : choosing
      ? sessionEffectiveMfaMethod({ role: user.role, authSource: user.authSource ?? "entra", mfaMethod: user.mfaMethod ?? "authenticator", mfaChoicePendingSince: user.mfaChoicePendingSince }, session)
      : effectiveMethodOf(user);
  const mfaChoiceRequired = choosing && firstChoiceOf(session) === null
    && firstChoiceOffer({ allowed: input.customerMethods ?? ["authenticator", "email"], emailVerified }).stepRequired;
  const verified = session !== undefined && session.mfaVerifiedAt !== null && session.mfaVerifiedAt !== undefined
    && proofAccepted(session.mfaProof, effective, session.authMethod);
  const emailFactor = effective !== "authenticator" && emailVerified;
  return {
    emailVerified,
    mustChangePassword: user.mustChangePassword,
    mfaEnrolled: (effective !== "email" && authenticatorEnrolled) || emailFactor,
    recoveryCodesAcknowledged: input.recoveryCodesAcknowledged,
    sessionMfaVerified: verified,
    entraMfaSession: entra,
    effectiveMethod: effective,
    authenticatorEnrolled,
    recoveryCodesPending: input.recoveryCodesPending ?? (authenticatorEnrolled && !input.recoveryCodesAcknowledged),
    sessionProof: verified ? (session?.mfaProof ?? null) : null,
    mfaChoiceRequired,
  };
}

export function createTransitionService(deps: ModuleDeps) {
  async function requiresPolicyAcceptance(user: { id: number; role?: UserRole }, tx?: DbOrTx): Promise<boolean> {
    const compliance = deps.services.compliance as (Services["compliance"] & { policyEnforcement?: PolicyEnforcementPort }) | undefined;
    if (!compliance) return false;
    const enforcement = compliance.policyEnforcement;
    if (!enforcement) throw new Error("identity.transitions: compliance.policyEnforcement is not mounted");
    if (!user.role) throw new Error("identity.transitions: role required for the policy enforcement check");
    return enforcement.requiresRemediation(user.id, user.role, tx);
  }
  /**
   * Increment 12 (D2). Staff and administrators are never asked (the port is not even called), so an administrator
   * can always sign in and switch the wizard off. No onboarding module in the container (isolated harnesses)
   * ⇒ no step. A mounted module without the port, or a throwing port ⇒ throws (the caller refuses the session).
   */
  function onboardingPort(): OnboardingPort | null {
    const onboarding = (deps.services as unknown as { onboarding?: { port?: OnboardingPort } }).onboarding;
    if (!onboarding) return null;
    const port = onboarding.port;
    if (!port || typeof port.requiresOnboarding !== "function" || typeof port.hasPreMfaIntro !== "function") {
      throw new Error("identity.transitions: onboarding.port is not mounted");
    }
    return port;
  }
  /** Fail closed on a malformed port answer (e.g. `undefined` from a wiring regression): only a real boolean counts. */
  function portBoolean(value: unknown, method: string): boolean {
    if (typeof value !== "boolean") throw new Error(`identity.transitions: onboarding.port.${method} returned a non-boolean`);
    return value;
  }
  async function requiresOnboarding(user: TransitionUser, tx?: DbOrTx): Promise<boolean> {
    if (user.role !== "customer") return false;
    const port = onboardingPort();
    if (!port) return false;
    return portBoolean(await port.requiresOnboarding(user.id, user.role, tx, user.createdAt ? { userCreatedAt: user.createdAt } : undefined), "requiresOnboarding");
  }
  return {
    /**
     * Increment 12 (D2): `identity.me.welcomeHostsMfa`. True only for a customer whose first pending step is
     * `enroll_mfa` or `acknowledge_recovery_codes` and whose required wizard has an `mfa` step; the client guard
     * then hosts those two steps on `/welcome`. Fails closed like the derivation (a throwing port throws).
     */
    async welcomeHostsMfa(user: { id: number; role: UserRole }, pendingSteps: readonly TransitionStep[], tx?: DbOrTx): Promise<boolean> {
      if (user.role !== "customer") return false;
      const first = pendingSteps[0];
      if (!first || !WELCOME_PRE_MFA_STEPS.has(first)) return false;
      const port = onboardingPort();
      if (!port) return false;
      return portBoolean(await port.hasPreMfaIntro(user.id, tx), "hasPreMfaIntro");
    },
    async facts(
      user: TransitionUser,
      session: TransitionSession | undefined,
      tx?: DbOrTx,
    ): Promise<TransitionFacts> {
      // Fail closed: if assurance state cannot be read, this throws and the caller refuses the session/action.
      const assurance = await deps.services.assurance.getAssuranceState(user.id, tx);
      // D13: fail closed. A mounted compliance module WITHOUT the enforcement port (mount/wiring regression), a
      // missing role, or a failing port all throw ⇒ the caller refuses the session/action. Only a container with no
      // compliance module at all (isolated unit harnesses; the real container always mounts it) skips the step.
      const policyAcceptanceRequired = await requiresPolicyAcceptance(user, tx);
      const onboardingRequired = await requiresOnboarding(user, tx);
      // Increment 23 (S2): read only for a choosing account (one settings read; fails closed like the rest).
      const customerMethods = user.mfaChoicePendingSince ? await readSetting(deps.settings, MFA_CUSTOMER_METHODS, tx as Tx | undefined) : undefined;
      const state = assurance as typeof assurance & { strongFactorEnrolled?: boolean; recoveryCodesPending?: boolean };
      // Increment 17: authenticator family only (assurance's own `mfaEnrolled` may count e-mail; it is not used here).
      const authenticatorEnrolled = typeof state.strongFactorEnrolled === "boolean"
        ? state.strongFactorEnrolled
        : state.totpEnrolled === true || (state.passkeyCount ?? 0) > 0;
      return {
        policyAcceptanceRequired,
        onboardingRequired,
        ...mfaFacts({
          user,
          session,
          authenticatorEnrolled,
          recoveryCodesAcknowledged: assurance.recoveryCodesAcknowledged === true,
          ...(customerMethods ? { customerMethods } : {}),
          ...(typeof state.recoveryCodesPending === "boolean" ? { recoveryCodesPending: state.recoveryCodesPending } : {}),
        }),
      };
    },
    async derive(
      user: TransitionUser,
      session: TransitionSession | undefined,
      tx?: DbOrTx,
    ): Promise<TransitionStep[]> {
      return deriveSteps(await this.facts(user, session, tx));
    },
  };
}
export type TransitionService = ReturnType<typeof createTransitionService>;
