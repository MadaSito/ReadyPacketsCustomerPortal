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
  return { gate, service: createFactoryResetService(deps) };
}
