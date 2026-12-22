/**
 * Increment 23: the one shared rule for writing a stored verification method. Admin `setMfaMethod`, the
 * first-sign-in choice and the self-service commit all go through `writeStoredMethodInTx` (or, for the first
 * choice whose write happens inside identity's `firstChoiceInTx`, `recordMethodChangeInTx`) so the LA2
 * "last change" facts are written in the same transaction as the method itself and no caller can forget them.
 */
import { eq } from "drizzle-orm";
import type { MfaMethod } from "../../../shared/mfaMethod.js";
import type { ModuleDeps } from "../../container.js";
import type { Tx } from "../../core/types.js";
import { identityMfa } from "./ports.js";
import { assuranceAccounts } from "./schema.js";

export const METHOD_CHANGE_SOURCES = ["self_service", "administrator", "first_sign_in"] as const;
export type MethodChangeSource = (typeof METHOD_CHANGE_SOURCES)[number];
export type LastMethodChange = { at: Date; source: MethodChangeSource };

/** Stamps `{at, source}` on the user's assurance row (created if missing). Call only inside the method write's tx. */
export async function recordMethodChangeInTx(tx: Tx, userId: number, source: MethodChangeSource, now: Date): Promise<void> {
  await tx.insert(assuranceAccounts)
    .values({ userId, createdAt: now, updatedAt: now, mfaMethodChangedAt: now, mfaMethodChangeSource: source })
    .onDuplicateKeyUpdate({ set: { mfaMethodChangedAt: now, mfaMethodChangeSource: source, updatedAt: now } });
}

/** Writes the stored method through identity's port and records the change when it actually changed. */
export async function writeStoredMethodInTx(
  deps: ModuleDeps, tx: Tx, userId: number, method: MfaMethod, source: MethodChangeSource, opts: { actorUserId?: number } = {},
): Promise<{ previous: MfaMethod; changed: boolean }> {
  const result = await identityMfa(deps).setMfaMethodInTx(tx, userId, method, opts);
  if (result.changed) await recordMethodChangeInTx(tx, userId, source, deps.clock.now());
  return result;
}

/** LA2 read: null when no change was recorded since migration 0020 (existing rows stay NULL). */
export async function lastMethodChangeInTx(tx: Tx, userId: number): Promise<LastMethodChange | null> {
  const [row] = await tx.select({ at: assuranceAccounts.mfaMethodChangedAt, source: assuranceAccounts.mfaMethodChangeSource })
    .from(assuranceAccounts).where(eq(assuranceAccounts.userId, userId)).limit(1);
  return row?.at && row.source ? { at: row.at, source: row.source } : null;
}
