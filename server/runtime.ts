/**
 * Process background-task start-up and shutdown wiring shared by `server/main.ts` and integration tests.
 */
import type { AppConfig } from "./config/env.js";
import type { Services } from "./container.js";

export interface RuntimeTaskOptions {
  /** Override for tests; production uses `FACTORY_RESET_EXPIRY_SWEEP_INTERVAL_MS`. */
  factoryResetSweepIntervalMs?: number;
}

/**
 * Starts the process-level background loops for `role` and returns their shutdown tasks in registration order.
 * The factory-reset expiry sweep timer runs outside the job queue on every role so unattended overdue runs
 * expire even while worker maintenance is draining (L-25aq).
 */
export async function startRuntimeTasks(
  services: Services,
  role: AppConfig["role"],
  options: RuntimeTaskOptions = {},
): Promise<(() => Promise<void>)[]> {
  const shutdownTasks: (() => Promise<void>)[] = [];
  if (role === "worker" || role === "all") {
    const worker = await services.jobAdmin.startWorker();
    shutdownTasks.push(() => worker.stop());
  }
  const expirySweep = services.factoryReset.startExpirySweep(options.factoryResetSweepIntervalMs);
  shutdownTasks.push(() => expirySweep.stop());
  return shutdownTasks;
}
