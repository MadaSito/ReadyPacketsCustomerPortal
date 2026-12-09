import type { AuthMethod, UserRole } from "./domain.js";

export const MFA_METHODS = ["authenticator", "email", "both"] as const;
export type MfaMethod = (typeof MFA_METHODS)[number];
export const MFA_PROOFS = ["strong", "email"] as const;
export type MfaProof = (typeof MFA_PROOFS)[number];

/** Stored preference is never authority for admins or external accounts. */
export function effectiveMfaMethod(user: {
  role: UserRole;
  authSource: AuthMethod;
  mfaMethod: MfaMethod;
}): MfaMethod {
  return user.role === "admin" || user.authSource !== "local" ? "authenticator" : user.mfaMethod;
}
