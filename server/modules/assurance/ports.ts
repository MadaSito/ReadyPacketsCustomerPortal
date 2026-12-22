/**
 * Increment 17: the identity ports assurance calls for the per-user verification method and session proof.
 * Identity owns the users and user_sessions rows; assurance never writes them directly.
 */
import type { AuthMethod, UserRole } from "../../../shared/domain.js";
import type { MfaMethod, MfaPendingKind } from "../../../shared/mfaMethod.js";
import type { ModuleDeps } from "../../container.js";
import { DomainError } from "../../core/errors.js";
import type { DbOrTx, Tx } from "../../core/types.js";

export interface MfaMethodFacts {
  stored: MfaMethod;
  /** effectiveMfaMethod(): `authenticator` for administrators and external accounts. */
  effective: MfaMethod;
  role: UserRole;
  authSource: AuthMethod;
  status: string;
  emailVerified: boolean;
  /** R19/R20: set once e-mail or both was ever stored; never cleared. */
  emailCapableSince: Date | null;
  /** Increment 23 (D3.1): waiting for the first method. Absent (older fakes) = false. */
  choicePending?: boolean;
  /** Increment 23 (D5.7): no move adding e-mail before this instant. */
  changeCoolingUntil?: Date | null;
  /** Increment 23 (M3): the named session's pending value (null without `{ sessionId }`). */
  sessionPending?: { kind: MfaPendingKind; method: MfaMethod } | null;
}

export type SessionPendingValue = { kind: MfaPendingKind; method: MfaMethod };

export interface IdentityMfaPorts {
  /** With `{ sessionId }`, `effective` is the SESSION-effective method (increment 23 D3.3). */
  mfaMethodInTx(tx: DbOrTx, userId: number, opts?: { sessionId?: string }): Promise<MfaMethodFacts | null>;
  setMfaMethodInTx(tx: Tx, userId: number, method: MfaMethod, opts?: { actorUserId?: number }): Promise<{ previous: MfaMethod; changed: boolean }>;
  isEmailCodeSessionLive(db: DbOrTx, input: { sessionId: string; userId: number; purpose?: string }): Promise<boolean>;
  /** Increment 23 ports (transaction only). */
  setSessionPendingInTx(tx: Tx, input: { userId: number; sessionId: string; pending: SessionPendingValue | null }): Promise<boolean>;
  clearSessionPendingInTx(tx: Tx, userId: number, opts?: { kind?: MfaPendingKind; exceptSessionId?: string }): Promise<string[]>;
  firstChoiceInTx(tx: Tx, userId: number, sessionId: string, opts: { commit: boolean }): Promise<{ method: MfaMethod; otherSessionIds: string[] } | null>;
  queueMethodNoticeInTx(tx: Tx, userId: number, input: { method: MfaMethod; factorsRemoved: boolean }): Promise<void>;
  stampChangeCoolingInTx(tx: Tx, userId: number): Promise<Date>;
  /** Advisory L1: a verified Entra link on a local account (the Entra sign-in path cannot verify e-mail codes). */
  hasVerifiedEntraLinkInTx(tx: DbOrTx, userId: number): Promise<boolean>;
}

function unavailable(): never {
  throw new DomainError("UNAVAILABLE", "ASSURANCE_UNAVAILABLE", "Account security is temporarily unavailable.");
}

/** Resolved at call time (modules attach lazily). A missing port fails closed. */
export function identityMfa(deps: ModuleDeps): IdentityMfaPorts {
  const users = (deps.services.identity as unknown as { users?: Partial<IdentityMfaPorts> } | undefined)?.users;
  return {
    mfaMethodInTx: (tx, userId, opts) => (users?.mfaMethodInTx ? users.mfaMethodInTx(tx, userId, opts) : unavailable()),
    setMfaMethodInTx: (tx, userId, method, opts) =>
      (users?.setMfaMethodInTx ? users.setMfaMethodInTx(tx, userId, method, opts) : unavailable()),
    isEmailCodeSessionLive: async (db, input) => (users?.isEmailCodeSessionLive ? users.isEmailCodeSessionLive(db, input) : false),
    setSessionPendingInTx: (tx, input) => (users?.setSessionPendingInTx ? users.setSessionPendingInTx(tx, input) : unavailable()),
    // Older identity builds have no pending values: nothing to clear.
    clearSessionPendingInTx: async (tx, userId, opts) => (users?.clearSessionPendingInTx ? users.clearSessionPendingInTx(tx, userId, opts) : []),
    // Older identity builds have no choosing accounts: nothing to record.
    firstChoiceInTx: async (tx, userId, sessionId, opts) => (users?.firstChoiceInTx ? users.firstChoiceInTx(tx, userId, sessionId, opts) : null),
    queueMethodNoticeInTx: (tx, userId, input) => (users?.queueMethodNoticeInTx ? users.queueMethodNoticeInTx(tx, userId, input) : unavailable()),
    stampChangeCoolingInTx: (tx, userId) => (users?.stampChangeCoolingInTx ? users.stampChangeCoolingInTx(tx, userId) : unavailable()),
    // Missing port fails closed: treated as linked, so e-mail methods are refused.
    hasVerifiedEntraLinkInTx: async (tx, userId) => (users?.hasVerifiedEntraLinkInTx ? users.hasVerifiedEntraLinkInTx(tx, userId) : true),
  };
}

export function allowsEmail(method: MfaMethod): boolean {
  return method === "email" || method === "both";
}

export function allowsAuthenticator(method: MfaMethod): boolean {
  return method === "authenticator" || method === "both";
}

export type VerificationProof = "strong" | "email";
type ProofSessions = {
  markMfaVerified(sessionId: string, opts: { tx?: Tx; proof: VerificationProof }): Promise<IssuedSessionLike>;
  /** Increment 23 (M1): `factor` = the family that proved the step-up. */
  markStepUp(sessionId: string, opts: { tx?: Tx; proof: VerificationProof; factor?: "totp" | "passkey" | "recovery_code" | "email_code" }): Promise<IssuedSessionLike>;
};
type IssuedSessionLike = Awaited<ReturnType<ModuleDeps["services"]["identity"]["sessions"]["markStepUp"]>>;

/** Session marks always carry the proof kind (identity stores it; older identity builds ignore it as 'strong'). */
export function proofSessions(deps: ModuleDeps): ProofSessions {
  return deps.services.identity.sessions as unknown as ProofSessions;
}
