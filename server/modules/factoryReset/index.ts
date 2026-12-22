/**
 * Increment 25: factory reset module. Owner: assurance_builder. Contract: docs/engineering/INCREMENT_25_CONTRACT.md.
 *
 * Checkpoint-1 scope: the central gate port, and readiness, current, report, preview, confirm, cancel window and
 * the evidence step. No deletion stage exists until the reviewer has read checkpoint 1.
 */
import type { ModuleDeps } from "../../container.js";
import type { DbOrTx, ModuleLifecycle } from "../../core/types.js";
import { heldRun, type HeldRun } from "./gate.js";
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
  return { gate, service: createFactoryResetService(deps) };
}
