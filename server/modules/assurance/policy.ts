import type { ModuleDeps } from "../../container.js";
import { DomainError, forbidden } from "../../core/errors.js";
import type { SessionPrincipal, Tx } from "../../core/types.js";
import { STEP_UP_MAX_AGE_MS } from "../../trpc/trpc.js";
import type { TransitionStep } from "../../../shared/domain.js";
import type { MfaProof, StepUpFactor } from "../../../shared/mfaMethod.js";

export function isFull(principal: SessionPrincipal): boolean {
  return principal.state === "full" && principal.pendingSteps.length === 0;
}

export function requireTransition(principal: SessionPrincipal, step: TransitionStep): void {
  if (principal.state !== "remediation" || principal.pendingSteps[0] !== step)
    throw forbidden("TRANSITION_NOT_PERMITTED");
}

export function requireFull(principal: SessionPrincipal): void {
  if (!isFull(principal)) throw new DomainError("REMEDIATION_REQUIRED", "ACCOUNT_STEP_PENDING", "Finish securing your account to continue.");
}

export function requireFresh(principal: SessionPrincipal, now: Date): void {
  requireFull(principal);
  const age = principal.stepUpAt ? +now - +principal.stepUpAt : Number.NaN;
  if (!(age >= 0 && age <= STEP_UP_MAX_AGE_MS)) {
    throw new DomainError("STEP_UP_REQUIRED", "STEP_UP_REQUIRED", "Confirm your password and second factor to continue.");
  }
}

export interface CurrentSession {
  pendingSteps: readonly TransitionStep[];
  /** R10: proof behind the session's verification / latest step-up; identity reports null when not acceptable. */
  mfaProof: MfaProof | null;
  stepUpProof: MfaProof | null;
  /** Increment 23 (M1): the accepted step-up's time and factor family (null when none is accepted). */
  stepUpAt?: Date | null;
  stepUpFactor?: StepUpFactor | null;
}

export async function assertCurrent(deps: ModuleDeps, principal: SessionPrincipal, tx: Tx): Promise<CurrentSession> {
  const current = await deps.services.identity.sessions.assertCurrent(principal, tx) as
    Awaited<ReturnType<ModuleDeps["services"]["identity"]["sessions"]["assertCurrent"]>> & { mfaProof?: MfaProof | null; stepUpProof?: MfaProof | null; stepUpFactor?: StepUpFactor | null };
  const { pendingSteps } = current;
  if (pendingSteps.length !== principal.pendingSteps.length
    || pendingSteps.some((step, i) => principal.pendingSteps[i] !== step))
    throw new DomainError("REMEDIATION_REQUIRED", "ACCOUNT_STEP_CHANGED", "Your account security state changed. Refresh to continue.");
  return {
    pendingSteps, mfaProof: current.mfaProof ?? null, stepUpProof: current.stepUpProof ?? null,
    stepUpAt: current.stepUpAt ?? null, stepUpFactor: current.stepUpFactor ?? null,
  };
}

/** Ruling (c): e-mail-derived proof never authorises acting on another account's credentials or verification. */
export function strongVerificationRequired(): DomainError {
  return new DomainError("FORBIDDEN", "STRONG_VERIFICATION_REQUIRED", "Verify with your authenticator app or passkey to manage other accounts.");
}

export function badProof(): DomainError {
  return new DomainError("UNAUTHENTICATED", "AUTHENTICATION_PROOF_INVALID", "The authentication information was invalid or already used.");
}

const RATE_LIMIT_AUDIT_INTERVAL_MS = 10_000;
const nextRateLimitAudit = new WeakMap<ModuleDeps["audit"], number>();

/** A stable per-account budget prevents bypass by distributing requests across different sessions. */
export async function throttle(deps: ModuleDeps, userId: number): Promise<void> {
  const key = deps.crypto.blindIndex(String(userId), "assurance-rate-limit");
  const rate = await deps.rateLimiter.consume("auth_high_risk", `a:${key}`);
  if (!rate.allowed) {
    const now = deps.clock.now().getTime();
    // One sample per emitter per interval, without retaining per-account state.
    if ((nextRateLimitAudit.get(deps.audit) ?? Number.NEGATIVE_INFINITY) <= now) {
      nextRateLimitAudit.set(deps.audit, now + RATE_LIMIT_AUDIT_INTERVAL_MS);
      deps.audit.note({
        category: "security",
        eventName: "auth.rate_limited",
        action: "throttle",
        outcome: "denied",
        reasonCode: "RATE_LIMITED",
        resource: { type: "user", id: userId },
        attributes: { category: "auth_high_risk" },
      });
    }
    throw new DomainError("RATE_LIMITED", "RATE_LIMITED", "Too many attempts. Wait and try again.", { retryAfterSeconds: rate.retryAfterSeconds });
  }
}
