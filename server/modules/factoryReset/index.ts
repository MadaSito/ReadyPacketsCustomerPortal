/**
 * Increment 25: factory reset module. Owner: assurance maintainer. Contract: docs/engineering/INCREMENT_25_CONTRACT.md.
 *
 * The central gate port; readiness, current, report, preview, confirm, cancel window and the evidence step
 * (checkpoint 1); start, continue, abandon and the deletion stages (checkpoint 2, runner.ts).
 */
import type { ModuleDeps } from "../../container.js";
import { DomainError } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext, runWithRequestContext } from "../../core/requestContext.js";
import type { DbOrTx, ModuleLifecycle } from "../../core/types.js";
import { heldRun, type HeldRun } from "./gate.js";
import { registerFactoryResetMail } from "./runner.js";
import { createFactoryResetService, type FactoryResetService } from "./service.js";

export const FACTORY_RESET_EXPIRY_SWEEP_JOB = "platform.factory_reset.expiry_sweep";
export const FACTORY_RESET_EXPIRY_SWEEP_SCHEDULE = "factory_reset.expiry.sweep";
/** L-25aq: process-timer interval outside the job queue so expiry runs even while job maintenance is draining. */
export const FACTORY_RESET_EXPIRY_SWEEP_INTERVAL_MS = 60_000;

export interface ExpirySweepHandle {
  stop(): Promise<void>;
}

export interface FactoryResetGate {
  /** True while a run holds the gate (B6.1). Throws if the run table cannot be read: callers must refuse. */
  isHeld(db?: DbOrTx): Promise<boolean>;
  /** The held run's public state for banners and refusals (no counts). */
  heldRun(db?: DbOrTx): Promise<HeldRun | null>;
}

export interface FactoryResetModule extends ModuleLifecycle {
  readonly gate: FactoryResetGate;
  readonly service: FactoryResetService;
  /** L-25aq: start the unref'd single-flight process timer that drives `service.sweepExpired()` outside the job queue. */
  startExpirySweep(intervalMs?: number): ExpirySweepHandle;
}

/**
 * L-25aq: process timer outside the job queue. Single-flight, unref'd, stopped cleanly on shutdown, logs errors with
 * correlation and never throws. Safe across multiple server processes because `expireOverdue` and `sendExpiredNotices`
 * claim transitions and notices by compare-and-set on `(id, version)`.
 */
export function createExpirySweepTimer(
  deps: Pick<ModuleDeps, "clock" | "logger">,
  sweepExpired: () => Promise<number>,
  intervalMs = FACTORY_RESET_EXPIRY_SWEEP_INTERVAL_MS,
): ExpirySweepHandle {
  let stopping = false;
  let inFlight: Promise<void> | undefined;
  let stopResult: Promise<void> | undefined;

  function tick(): void {
    if (stopping || inFlight) return;
    const now = deps.clock.now();
    const correlationId = `factory-reset-sweep:${ulid(now.getTime())}`;
    inFlight = runWithRequestContext(newRequestContext("scheduler", { correlationId, startedAt: now }), async () => {
      try {
        await sweepExpired();
      } catch (error) {
        // The logger attaches correlation_id, request_id and trace_id from the request context.
        deps.logger.warn("factory reset expiry sweep failed", {
          component: "factory_reset.expiry_sweep",
          reasonCode: error instanceof DomainError ? error.reasonCode : "EXPIRY_SWEEP_FAILED",
          error: error instanceof Error ? error.name : "unknown",
        });
      }
    }).finally(() => {
      inFlight = undefined;
    });
  }

  const timer = setInterval(tick, intervalMs);
  timer.unref();

  return {
    stop() {
      return stopResult ??= (async () => {
        stopping = true;
        clearInterval(timer);
        await inFlight;
      })();
    },
  };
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
  // D3 + L-25aq: the process timer (startExpirySweep) handles expiry while job maintenance is ON without bypassing
  // the drain gate; the scheduled job stays as observable backstop housekeeping when maintenance is OFF. Both call
  // the same CAS-guarded `service.sweepExpired()`.
  deps.jobs.register(FACTORY_RESET_EXPIRY_SWEEP_JOB, async (job) => {
    await job.assertStillOwned();
    return { outcome: "completed", safeCounts: { expired: await service.sweepExpired() } };
  });
  deps.jobs.registerSchedule({ name: FACTORY_RESET_EXPIRY_SWEEP_SCHEDULE, type: FACTORY_RESET_EXPIRY_SWEEP_JOB, everyMs: 5 * 60_000 });
  return {
    gate,
    service,
    startExpirySweep: (intervalMs) => createExpirySweepTimer(deps, () => service.sweepExpired(), intervalMs),
  };
}
