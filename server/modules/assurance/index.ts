/**
 * Assurance module — public service surface and factory. Owner: assurance module maintainer.
 * Other modules import TYPES from here and reach the instance through `deps.services.assurance` at call time.
 */
import type { ModuleDeps } from "../../container.js";
import type { DbOrTx, ModuleLifecycle, Tx } from "../../core/types.js";
import { createCredentialAdmin } from "./admin.js";
import { createLocalAdministratorPolicy } from "./breakGlass.js";
import { pruneEmailCodes, invalidateEmailCodes } from "./emailCodes.js";
import { createEntraAssurance } from "./entra.js";
import { createFactorService } from "./factors.js";
import { createStrongActor } from "./strongActor.js";
import { clearFactors, getState, pruneChallenges, prunePendingTotp } from "./store.js";
import { createAssuranceTrashParticipant } from "./trash.js";

export type { SecondFactorInput } from "./input.js";
export type AssuranceState = Awaited<ReturnType<typeof getState>>;
export interface AssuranceModule extends ModuleLifecycle, ReturnType<typeof createFactorService>, ReturnType<typeof createCredentialAdmin>,
  ReturnType<typeof createEntraAssurance>, ReturnType<typeof createLocalAdministratorPolicy>, ReturnType<typeof createStrongActor> {
  getAssuranceState(userId: number, tx?: DbOrTx): Promise<AssuranceState>;
  resetSecondFactors(userId: number, tx: Tx): Promise<void>;
}

export function createAssuranceModule(deps: ModuleDeps): AssuranceModule {
  const localAdministratorPolicy = createLocalAdministratorPolicy(deps);
  deps.jobs.register("assurance.prune_ceremonies", async (job) => {
    job.signal.throwIfAborted();
    const now = deps.clock.now();
    const safeCounts = await deps.db.transaction(async (tx) => {
      await job.assertStillOwned(tx);
      // Keep the same factor-account → challenge lock order as live credential operations.
      const expiredTotpSetups = await prunePendingTotp(tx, now);
      const expiredPasskeyChallenges = await pruneChallenges(tx, now);
      return { expiredTotpSetups, expiredPasskeyChallenges };
    });
    // Separate transaction: e-mail code rows are always the last lock taken, so this cannot deadlock.
    const expiredEmailCodes = await deps.db.transaction(async (tx) => {
      await job.assertStillOwned(tx);
      return pruneEmailCodes(tx, now);
    });
    return { outcome: "completed", safeCounts: { ...safeCounts, expiredEmailCodes } };
  }, { retrySafe: true });
  deps.jobs.registerSchedule({ name: "assurance.prune_ceremonies", type: "assurance.prune_ceremonies", everyMs: 15 * 60_000 });
  return {
    ...createFactorService(deps),
    ...createCredentialAdmin(deps),
    ...createEntraAssurance(deps),
    ...localAdministratorPolicy,
    ...createStrongActor(deps),
    init() {
      deps.services.trash.register(createAssuranceTrashParticipant(deps));
    },
    getAssuranceState: (userId, tx) => getState(tx ?? deps.db, userId),
    async resetSecondFactors(userId, tx) {
      // The caller must have taken lockLocalAdministratorPolicy before taking any user locks.
      await localAdministratorPolicy.assertLocalAdministratorMayLoseAccess(tx, userId);
      await clearFactors(tx, userId, deps.clock.now());
      // R3: a credential reset invalidates outstanding e-mail codes and their queued mail.
      await invalidateEmailCodes(deps, tx, { userId });
    },
  };
}
