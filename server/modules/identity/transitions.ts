/**
 * THE single account-transition service (architecture §4.3, master prompt §5).
 *
 * Derives the ordered list of incomplete prerequisites from AUTHORITATIVE state only (the users row and
 * assurance.getAssuranceState). Nothing in the browser, the URL or a previous response can advance a
 * step. The client renders `nextStep` (= pendingSteps[0]); completing a step simply re-derives.
 *
 * MFA is mandatory for every role in this rebuild (local TOTP via assurance).
 */
import type { ModuleDeps, Services } from "../../container.js";
import type { DbOrTx } from "../../core/types.js";
import { TRANSITION_STEPS, type AuthMethod, type TransitionStep, type UserRole } from "../../../shared/domain.js";

/** Increment 06 D13 port (owner assurance_engineer, `server/modules/compliance/policyEnforcement*.ts`). */
export interface PolicyEnforcementPort {
  /** One cheap indexed query. false for unpublished / mode none / break-glass. Throws on DB failure (fail closed). */
  requiresRemediation(userId: number, role: UserRole, tx?: DbOrTx): Promise<boolean>;
}

/**
 * Increment 12 (D2) port (owner integrations_engineer, `server/modules/onboarding`), at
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

type TransitionUser = { id: number; emailVerifiedAt: Date | null; mustChangePassword: boolean; role: UserRole; createdAt?: Date };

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
}

/** Pure derivation — every ordering is unit tested. Output order always follows TRANSITION_STEPS. */
export function deriveSteps(facts: TransitionFacts): TransitionStep[] {
  const pending = new Set<TransitionStep>();
  if (!facts.emailVerified) pending.add("verify_email");
  if (facts.mfaEnrolled && !facts.sessionMfaVerified) pending.add("mfa_challenge");
  const entraWaiver = facts.entraMfaSession === true && facts.sessionMfaVerified && !facts.mustChangePassword;
  if (!facts.mfaEnrolled && !entraWaiver) pending.add("enroll_mfa");
  if (facts.mfaEnrolled && !facts.recoveryCodesAcknowledged && !entraWaiver) pending.add("acknowledge_recovery_codes");
  if (facts.mustChangePassword) pending.add("change_password");
  if (facts.onboardingRequired === true) pending.add("complete_onboarding");
  if (facts.policyAcceptanceRequired === true) pending.add("accept_policy");
  return TRANSITION_STEPS.filter((step) => pending.has(step));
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
      session: { mfaVerifiedAt: Date | null; authMethod?: AuthMethod } | undefined,
      tx?: DbOrTx,
    ): Promise<TransitionFacts> {
      // Fail closed: if assurance state cannot be read, this throws and the caller refuses the session/action.
      const assurance = await deps.services.assurance.getAssuranceState(user.id, tx);
      // D13: fail closed. A mounted compliance module WITHOUT the enforcement port (mount/wiring regression), a
      // missing role, or a failing port all throw ⇒ the caller refuses the session/action. Only a container with no
      // compliance module at all (isolated unit harnesses; the real container always mounts it) skips the step.
      const policyAcceptanceRequired = await requiresPolicyAcceptance(user, tx);
      const onboardingRequired = await requiresOnboarding(user, tx);
      return {
        policyAcceptanceRequired,
        onboardingRequired,
        emailVerified: user.emailVerifiedAt !== null,
        mustChangePassword: user.mustChangePassword,
        mfaEnrolled: assurance.mfaEnrolled === true,
        recoveryCodesAcknowledged: assurance.recoveryCodesAcknowledged === true,
        sessionMfaVerified: session?.mfaVerifiedAt !== null && session?.mfaVerifiedAt !== undefined,
        entraMfaSession: session?.authMethod === "entra",
      };
    },
    async derive(
      user: TransitionUser,
      session: { mfaVerifiedAt: Date | null; authMethod?: AuthMethod } | undefined,
      tx?: DbOrTx,
    ): Promise<TransitionStep[]> {
      return deriveSteps(await this.facts(user, session, tx));
    },
  };
}
export type TransitionService = ReturnType<typeof createTransitionService>;
