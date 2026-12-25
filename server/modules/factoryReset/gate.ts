/**
 * Increment 25 (D10.1, B6.1, B10.1): the one function that decides whether a factory reset holds the gate.
 *
 * Held when a run has `active_slot = 1` and is either past `scheduled` (running, paused, failed after start) or is
 * `scheduled` with `now < start_deadline`. A scheduled run past its deadline is not held even before anyone reads it;
 * the lazy move to `expired` only records what already happened. `start_deadline` is never NULL (written at confirm).
 *
 * The same rule is exported as SQL for readers that cannot call this module (deploy/upgrade.sh, the backup account).
 * Fail closed: a read error is reported to the caller, which must refuse.
 */
import { and, eq, gt, ne, or } from "drizzle-orm";
import { DomainError } from "../../core/errors.js";
import type { DbOrTx } from "../../core/types.js";
import { factoryResetRuns, type FactoryResetRunState, type FactoryResetStage } from "./schema.js";

/** SQL twin of `isHeld` for shell and backup readers (`?` = now, UTC `DATETIME(3)`). */
export const HELD_SQL =
  "SELECT COUNT(*) AS held FROM `factory_reset_runs` WHERE `active_slot` = 1 AND (`state` <> 'scheduled' OR `start_deadline` > ?)";

/** Same rule with the database clock, for deploy/upgrade.sh (no application clock there). */
export const HELD_SQL_DB_CLOCK =
  "SELECT COUNT(*) AS held FROM `factory_reset_runs` WHERE `active_slot` = 1 AND (`state` <> 'scheduled' OR `start_deadline` > UTC_TIMESTAMP(3))";

export interface HeldRun {
  readonly publicId: string;
  readonly state: FactoryResetRunState;
  readonly stage: FactoryResetStage | null;
  readonly stageIndex: number;
}

/** Pure rule over a row (also used by tests and by the lazy expiry). */
export function rowHoldsGate(row: { state: FactoryResetRunState; activeSlot: number | null; startDeadline: Date }, now: Date): boolean {
  if (row.activeSlot !== 1) return false;
  return row.state !== "scheduled" || row.startDeadline.getTime() > now.getTime();
}

/** The held run, or null. Pass `tx` to read inside a transaction (no lock; callers that need one lock the row). */
export async function heldRun(db: DbOrTx, now: Date, lock?: "share"): Promise<HeldRun | null> {
  const query = db
    .select({
      publicId: factoryResetRuns.publicId,
      state: factoryResetRuns.state,
      stage: factoryResetRuns.stage,
      stageIndex: factoryResetRuns.stageIndex,
    })
    .from(factoryResetRuns)
    .where(
      and(
        eq(factoryResetRuns.activeSlot, 1),
        or(ne(factoryResetRuns.state, "scheduled"), gt(factoryResetRuns.startDeadline, now)),
      ),
    )
    .limit(1);
  // D12: a locking read sees the latest committed run even inside a REPEATABLE READ snapshot.
  const rows = lock === "share" ? await query.for("share") : await query;
  return rows[0] ?? null;
}

export async function isHeld(db: DbOrTx, now: Date): Promise<boolean> {
  return (await heldRun(db, now)) !== null;
}

/** The refusal every in-module hook raises while a run holds the gate (D10.4). */
export function factoryResetInProgress(): DomainError {
  return new DomainError("MAINTENANCE", "FACTORY_RESET_IN_PROGRESS",
    "A factory reset is in progress. The portal is unavailable until it finishes.", { retryAfterSeconds: 600 });
}

/**
 * D10.3 / D10.4 defence in depth: refuse inside the caller's transaction while a run holds the gate. A read error
 * propagates, so the caller refuses (fail closed).
 */
export async function assertFactoryResetNotHeld(db: DbOrTx, now: Date): Promise<void> {
  if (await isHeld(db, now)) throw factoryResetInProgress();
}

/** N-25n: InnoDB deadlock (ER_LOCK_DEADLOCK, errno 1213), on the error or its cause. */
export function isDeadlock(error: unknown): boolean {
  const e = error as { code?: unknown; errno?: unknown; cause?: { code?: unknown; errno?: unknown } } | null;
  return Boolean(e) && (e!.code === "ER_LOCK_DEADLOCK" || e!.errno === 1213
    || e!.cause?.code === "ER_LOCK_DEADLOCK" || e!.cause?.errno === 1213);
}

/** N-25n: attempts of a D12 transaction (confirm, a backup's start) that InnoDB rolled back as a deadlock victim. */
export const DEADLOCK_ATTEMPTS = 3;

/**
 * N-25n: the D12 paths take their locks in opposite orders (confirm: run row, then archives; backup: archive row,
 * then the run row), so InnoDB may roll one back with a deadlock instead of making it wait. The whole transaction is
 * retried, up to DEADLOCK_ATTEMPTS; after that a retryable CONFLICT, never a 500.
 */
export async function retryOnDeadlock<T>(fn: () => Promise<T>, reasonCode: string, attempts = DEADLOCK_ATTEMPTS): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (!isDeadlock(error)) throw error;
      if (attempt >= attempts) {
        throw new DomainError("CONFLICT", reasonCode, "Another change was being saved at the same moment. Try again.", { retryable: true });
      }
    }
  }
}
