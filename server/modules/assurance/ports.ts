/**
 * Increment 17: the identity ports assurance calls for the per-user verification method and session proof.
 * Identity owns the users and user_sessions rows; assurance never writes them directly.
 */
import type { AuthMethod, UserRole } from "../../../shared/domain.js";
import type { MfaMethod } from "../../../shared/mfaMethod.js";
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
}

export interface IdentityMfaPorts {
  mfaMethodInTx(tx: DbOrTx, userId: number): Promise<MfaMethodFacts | null>;
  setMfaMethodInTx(tx: Tx, userId: number, method: MfaMethod, opts?: { actorUserId?: number }): Promise<{ previous: MfaMethod; changed: boolean }>;
  isEmailCodeSessionLive(db: DbOrTx, input: { sessionId: string; userId: number }): Promise<boolean>;
  /** Advisory L1: a verified Entra link on a local account (the Entra sign-in path cannot verify e-mail codes). */
  hasVerifiedEntraLinkInTx(tx: Tx, userId: number): Promise<boolean>;
}

function unavailable(): never {
  throw new DomainError("UNAVAILABLE", "ASSURANCE_UNAVAILABLE", "Account security is temporarily unavailable.");
}

/** Resolved at call time (modules attach lazily). A missing port fails closed. */
export function identityMfa(deps: ModuleDeps): IdentityMfaPorts {
  const users = (deps.services.identity as unknown as { users?: Partial<IdentityMfaPorts> } | undefined)?.users;
  return {
    mfaMethodInTx: (tx, userId) => (users?.mfaMethodInTx ? users.mfaMethodInTx(tx, userId) : unavailable()),
    setMfaMethodInTx: (tx, userId, method, opts) =>
      (users?.setMfaMethodInTx ? users.setMfaMethodInTx(tx, userId, method, opts) : unavailable()),
    isEmailCodeSessionLive: async (db, input) => (users?.isEmailCodeSessionLive ? users.isEmailCodeSessionLive(db, input) : false),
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
  markStepUp(sessionId: string, opts: { tx?: Tx; proof: VerificationProof }): Promise<IssuedSessionLike>;
};
type IssuedSessionLike = Awaited<ReturnType<ModuleDeps["services"]["identity"]["sessions"]["markStepUp"]>>;

/** Session marks always carry the proof kind (identity stores it; older identity builds ignore it as 'strong'). */
export function proofSessions(deps: ModuleDeps): ProofSessions {
  return deps.services.identity.sessions as unknown as ProofSessions;
}
