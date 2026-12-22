/**
 * Increment 23: the one shared rule for writing a stored verification method. Admin `setMfaMethod`, the
 * first-sign-in choice and the self-service commit all go through `writeStoredMethodInTx` (or, for the first
 * choice whose write happens inside identity's `firstChoiceInTx`, `recordMethodChangeInTx`) so the LA2
 * "last change" facts are written in the same transaction as the method itself and no caller can forget them.
 */
import { eq } from "drizzle-orm";
import {
  MFA_METHODS, type MfaMethod, type SelfChangeOption, type SelfChangeStepUp, type SelfChangeUnavailableReason, type StepUpFactor,
} from "../../../shared/mfaMethod.js";
import type { ModuleDeps } from "../../container.js";
import type { Tx } from "../../core/types.js";
import { invalidateEmailCodes } from "./emailCodes.js";
import { identityMfa } from "./ports.js";
import { assuranceAccounts } from "./schema.js";

/** D5.7: at most 3 committed self-service changes per rolling 24 hours per account. */
export const SELF_CHANGES_PER_DAY = 3;
export const SELF_CHANGE_WINDOW_MS = 24 * 60 * 60 * 1000;


export interface MethodChangeFacts {
  /** The stored method (the account is not choosing when this is planned). */
  current: MfaMethod;
  /** S2: the methods customers may use. Ignored for the administrator. */
  allowed: readonly MfaMethod[];
  /** An authenticator app or passkey is enrolled. */
  strongEnrolled: boolean;
  emailVerified: boolean;
  mailReady: boolean;
  /** users.mfa_change_cooling_until. */
  coolingUntil: Date | null;
  /** assurance_accounts.mfa_self_change_times (epoch ms). */
  changeTimes: readonly number[];
  now: Date;
}

export type MethodChangePlan =
  | { refused: SelfChangeUnavailableReason; availableAt: Date | null }
  | { refused: null; removesFactors: boolean; needsProof: "totp" | "email" | null; stepUp: SelfChangeStepUp };

const emailCapable = (method: MfaMethod) => method === "email" || method === "both";

/** The committed self-changes still inside the rolling window, oldest first. */
export function selfChangeWindow(times: unknown, now: number): number[] {
  if (!Array.isArray(times)) return [];
  return times
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > now - SELF_CHANGE_WINDOW_MS && value <= now)
    .sort((a, b) => a - b)
    .slice(-SELF_CHANGES_PER_DAY);
}

/**
 * D5.4, pure: the one rule for a method move. `actor: "self"` applies S2, the D5.3 proof table, the D5.2 step-up
 * family, the D5.7 cooling and limit; `actor: "administrator"` only answers what is removed (`needsProof: null`,
 * the administrator's own eligibility checks — role, source, address, mail — stay in admin.ts, unchanged).
 * Refusal order: not offered, address, mail, cooling, limit.
 */
export function planMethodChange(facts: MethodChangeFacts, target: MfaMethod, opts: { actor: "administrator" | "self" }): MethodChangePlan {
  const removesFactors = target === "email";
  if (opts.actor === "administrator") return { refused: null, removesFactors, needsProof: null, stepUp: "strong" };
  if (!facts.allowed.includes(target) || target === facts.current) return { refused: "NOT_OFFERED", availableAt: null };
  if (emailCapable(target)) {
    if (!facts.emailVerified) return { refused: "EMAIL_NOT_VERIFIED", availableAt: null };
    if (!facts.mailReady) return { refused: "MAIL_NOT_READY", availableAt: null };
    // Cooling (reviewer ruling 4 + L2): no move to `email` or `both` while cooling. Moves to authenticator never cool.
    if (facts.coolingUntil && +facts.coolingUntil > +facts.now) return { refused: "COOLING", availableAt: facts.coolingUntil };
  }
  const recent = selfChangeWindow(facts.changeTimes, +facts.now);
  if (recent.length >= SELF_CHANGES_PER_DAY) return { refused: "CHANGE_LIMIT", availableAt: new Date(recent[0]! + SELF_CHANGE_WINDOW_MS) };
  // D5.3: the proof of the NEW factor.
  const needsProof: "totp" | "email" | null = target === "authenticator"
    ? (facts.current === "both" && facts.strongEnrolled ? null : "totp")
    : target === "both"
      ? (facts.current === "email" ? "totp" : "email")
      : "email";
  // D5.2: never weaker than the current method. Removing strong factors or adding e-mail needs a strong step-up
  // (when a strong factor exists); a move to authenticator also accepts a recovery code; without any strong
  // factor (an e-mail account, or both without app/passkey) the e-mail step-up is the strongest there is.
  const addsEmail = target === "both" && facts.current === "authenticator";
  const stepUp: SelfChangeStepUp = !facts.strongEnrolled ? "any"
    : target === "authenticator" ? "strong_or_recovery"
      : (removesFactors || addsEmail) ? "strong" : "strong_or_recovery";
  return { refused: null, removesFactors, needsProof, stepUp };
}

/** D5.2: does the session's step-up family satisfy the plan? */
export function stepUpSatisfies(required: SelfChangeStepUp, factor: StepUpFactor | null | undefined): boolean {
  if (!factor) return false;
  if (required === "any") return true;
  if (factor === "totp" || factor === "passkey") return true;
  return required === "strong_or_recovery" && factor === "recovery_code";
}


/** D4: every method in a fixed order; the current one is listed (not available, no reason). */
export function selfChangeOptions(facts: MethodChangeFacts): SelfChangeOption[] {
  return MFA_METHODS.map((method): SelfChangeOption => {
    if (method === facts.current) {
      return { method, current: true, available: false, unavailableReason: null, availableAt: null, removesFactors: false, needsProof: null, stepUp: "any" };
    }
    const plan = planMethodChange(facts, method, { actor: "self" });
    if (plan.refused) {
      // Still describe the move so the page can explain it before it becomes available.
      const shape = planMethodChange({ ...facts, allowed: MFA_METHODS, emailVerified: true, mailReady: true, coolingUntil: null, changeTimes: [] }, method, { actor: "self" });
      const described = shape.refused ? { removesFactors: method === "email", needsProof: null, stepUp: "strong" as const } : shape;
      return {
        method, current: false, available: false, unavailableReason: plan.refused, availableAt: plan.availableAt?.toISOString() ?? null,
        removesFactors: described.removesFactors, needsProof: described.needsProof, stepUp: described.stepUp,
      };
    }
    return { method, current: false, available: true, unavailableReason: null, availableAt: null, removesFactors: plan.removesFactors, needsProof: plan.needsProof, stepUp: plan.stepUp };
  });
}

export const METHOD_CHANGE_SOURCES = ["self_service", "administrator", "first_sign_in"] as const;
export type MethodChangeSource = (typeof METHOD_CHANGE_SOURCES)[number];
export type LastMethodChange = { at: Date; source: MethodChangeSource };

/** Stamps `{at, source}` on the user's assurance row (created if missing). Call only inside the method write's tx. */
export async function recordMethodChangeInTx(tx: Tx, userId: number, source: MethodChangeSource, now: Date): Promise<void> {
  await tx.insert(assuranceAccounts)
    .values({ userId, createdAt: now, updatedAt: now, mfaMethodChangedAt: now, mfaMethodChangeSource: source })
    .onDuplicateKeyUpdate({ set: { mfaMethodChangedAt: now, mfaMethodChangeSource: source, updatedAt: now } });
}

/** Writes the stored method through identity's port and records the change when it actually changed. */
export async function writeStoredMethodInTx(
  deps: ModuleDeps, tx: Tx, userId: number, method: MfaMethod, source: MethodChangeSource, opts: { actorUserId?: number } = {},
): Promise<{ previous: MfaMethod; changed: boolean }> {
  const result = await identityMfa(deps).setMfaMethodInTx(tx, userId, method, opts);
  if (result.changed) await recordMethodChangeInTx(tx, userId, source, deps.clock.now());
  return result;
}

/** LA2 read: null when no change was recorded since migration 0020 (existing rows stay NULL). */
export async function lastMethodChangeInTx(tx: Tx, userId: number): Promise<LastMethodChange | null> {
  const [row] = await tx.select({ at: assuranceAccounts.mfaMethodChangedAt, source: assuranceAccounts.mfaMethodChangeSource })
    .from(assuranceAccounts).where(eq(assuranceAccounts.userId, userId)).limit(1);
  return row?.at && row.source ? { at: row.at, source: row.source } : null;
}

/**
 * D5.4: the shared write for a method move, in the caller's transaction (lock order: [policy ->] users -> sessions
 * -> assurance account -> e-mail codes). Revokes sessions (all, or all but `keepSessionId`), removes the
 * authenticator app, passkeys and recovery codes when moving to `email` (the same `resetSecondFactors` routine,
 * last-local-administrator guard included), writes the method through the one rule and invalidates every
 * outstanding e-mail code. The caller writes its own audit event and notification (they differ by actor).
 */
export async function applyMethodChangeInTx(
  deps: ModuleDeps, tx: Tx, userId: number, method: MfaMethod,
  opts: { source: MethodChangeSource; keepSessionId?: string; actorUserId?: number; revokeReason: string },
): Promise<{ previous: MfaMethod; changed: boolean; sessionsRevoked: number; factorsRemoved: boolean }> {
  const sessionsRevoked = await deps.services.identity.sessions.revokeAllForUser(userId, {
    reason: opts.revokeReason, tx, ...(opts.keepSessionId && { exceptSessionId: opts.keepSessionId }),
  });
  const factorsRemoved = method === "email";
  if (factorsRemoved) await deps.services.assurance.resetSecondFactors(userId, tx);
  const written = await writeStoredMethodInTx(deps, tx, userId, method, opts.source, opts.actorUserId !== undefined ? { actorUserId: opts.actorUserId } : {});
  await invalidateEmailCodes(deps, tx, { userId });
  return { ...written, sessionsRevoked, factorsRemoved };
}
