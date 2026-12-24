/**
 * Increment 25 (D1.2): the strong-actor port for factory reset. One call, inside the caller's transaction:
 * the session is current with no pending steps, the live role is administrator, the session is local (password plus
 * portal factor, never SSO), the account is a local administrator with usable local MFA by the break-glass rule, and
 * the strong-actor rule holds (no e-mail proof, never e-mail-capable).
 */
import type { ModuleDeps } from "../../container.js";
import { DomainError, forbidden } from "../../core/errors.js";
import type { SessionPrincipal, Tx } from "../../core/types.js";
import { localMfaUsable } from "./breakGlass.js";
import { assertCurrent, strongVerificationRequired, type CurrentSession } from "./policy.js";
import { identityMfa } from "./ports.js";

export function createStrongActor(deps: ModuleDeps) {
  return {
    strongActor: {
      async assertInTx(tx: Tx, principal: SessionPrincipal): Promise<CurrentSession> {
        if (principal.role !== "admin") throw forbidden("FORBIDDEN");
        if (principal.state !== "full" || principal.pendingSteps.length > 0) throw forbidden("FORBIDDEN");
        if (principal.authMethod !== "local") {
          throw new DomainError("FORBIDDEN", "LOCAL_SESSION_REQUIRED", "Sign in with your portal password and authenticator to do this.");
        }
        const current = await assertCurrent(deps, principal, tx);
        if (current.pendingSteps.length > 0) throw forbidden("FORBIDDEN");
        const candidates = await deps.services.identity.listLocalAdministratorCandidates(tx, { lock: false });
        if (!candidates.includes(principal.userId)) throw forbidden("FORBIDDEN");
        if (!(await localMfaUsable(tx, principal.userId))) throw strongVerificationRequired();
        if (current.mfaProof === "email" || current.stepUpProof === "email") throw strongVerificationRequired();
        const facts = await identityMfa(deps).mfaMethodInTx(tx, principal.userId);
        if (!facts || facts.emailCapableSince !== null || facts.authSource !== "local") throw strongVerificationRequired();
        return current;
      },
    },
  };
}
