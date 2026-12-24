/**
 * Increment 25: factory reset module. Owner: assurance_builder. Contract: docs/engineering/INCREMENT_25_CONTRACT.md.
 *
 * The central gate port; readiness, current, report, preview, confirm, cancel window and the evidence step
 * (checkpoint 1); start, continue, abandon and the deletion stages (checkpoint 2, runner.ts).
 */
import type { ModuleDeps } from "../../container.js";
import type { DbOrTx, ModuleLifecycle } from "../../core/types.js";
import { heldRun, type HeldRun } from "./gate.js";
import { registerFactoryResetMail } from "./runner.js";
import { createFactoryResetService, type FactoryResetService } from "./service.js";

export const FACTORY_RESET_EXPIRY_SWEEP_JOB = "platform.factory_reset.expiry_sweep";
export const FACTORY_RESET_EXPIRY_SWEEP_SCHEDULE = "factory_reset.expiry.sweep";

export interface FactoryResetGate {
  /** True while a run holds the gate (B6.1). Throws if the run table cannot be read: callers must refuse. */
  isHeld(db?: DbOrTx): Promise<boolean>;
  /** The held run's public state for banners and refusals (no counts). */
  heldRun(db?: DbOrTx): Promise<HeldRun | null>;
}

export interface FactoryResetModule extends ModuleLifecycle {
  readonly gate: FactoryResetGate;
  readonly service: FactoryResetService;
}

export function createFactoryResetModule(deps: ModuleDeps): FactoryResetModule {
  const gate: FactoryResetGate = {
    async heldRun(db) {
      return heldRun(db ?? deps.db, deps.clock.now());
    },
    async isHeld(db) {
      return (await heldRun(db ?? deps.db, deps.clock.now())) !== null;
    },
  };
  registerFactoryResetMail(deps);
  const service = createFactoryResetService(deps);
  // D3 (lead's ruling): the expired notice goes out even when nobody looks. Routine housekeeping (jobs/housekeeping.ts
  // SUPERSEDABLE_*): an interrupted attempt passes on to the next slot and never becomes an unknown outcome.
  deps.jobs.register(FACTORY_RESET_EXPIRY_SWEEP_JOB, async (job) => {
    await job.assertStillOwned();
    return { outcome: "completed", safeCounts: { expired: await service.sweepExpired() } };
  });
  deps.jobs.registerSchedule({ name: FACTORY_RESET_EXPIRY_SWEEP_SCHEDULE, type: FACTORY_RESET_EXPIRY_SWEEP_JOB, everyMs: 5 * 60_000 });
  return { gate, service };
}
