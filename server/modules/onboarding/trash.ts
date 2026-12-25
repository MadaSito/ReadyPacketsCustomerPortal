/**
 * Increment 12 (Security Ruling 10) — Onboarding `TrashParticipant`.
 *
 * Owner: integrations maintainer (`server/modules/onboarding/trash.ts`).
 *
 * Rules:
 *  - `summarize`: counts `onboardingProgress` rows for a customer (`entity.kind === "customer"`), zero PII.
 *  - `purge`: executes `await run.assertCurrentInTx(tx)` as the first statement of its transaction
 *    (D2.8 ownership fence) and deletes the customer's `onboarding_progress` rows.
 *    Immutable `onboarding_wizard_versions`, `policy_acceptances`, and `audit_events` are retained.
 */
import { count, eq } from "drizzle-orm";
import type { ModuleDeps } from "../../container.js";
import type { Tx } from "../../core/types.js";
import type {
  TrashEntityRef,
  TrashParticipant,
  TrashPurgeResult,
  TrashPurgeRun,
} from "../trash/ports.js";
import { onboardingProgress } from "./schema.js";

export const ONBOARDING_TRASH_MODULE = "onboarding";

function extractAffectedRows(result: unknown): number {
  if (Array.isArray(result) && result.length > 0) {
    const header = result[0] as { affectedRows?: unknown } | undefined;
    if (typeof header?.affectedRows === "number") return header.affectedRows;
  }
  if (result && typeof result === "object" && "affectedRows" in result) {
    const rows = (result as { affectedRows?: unknown }).affectedRows;
    if (typeof rows === "number") return rows;
  }
  return 0;
}

export function createOnboardingTrashParticipant(deps: ModuleDeps): TrashParticipant {
  return {
    module: ONBOARDING_TRASH_MODULE,

    async summarize(entity: TrashEntityRef): Promise<Record<string, number>> {
      if (entity.kind !== "customer") return {};
      const [row] = await deps.db
        .select({ total: count() })
        .from(onboardingProgress)
        .where(eq(onboardingProgress.userId, entity.id));
      const total = row?.total ?? 0;
      return total > 0 ? { onboardingProgress: total } : {};
    },

    async purge(entity: TrashEntityRef, run: TrashPurgeRun): Promise<TrashPurgeResult> {
      if (entity.kind !== "customer") return { deleted: {} };
      const deletedRows = await deps.db.transaction(async (tx: Tx) => {
        await run.assertCurrentInTx(tx);
        const res = await tx
          .delete(onboardingProgress)
          .where(eq(onboardingProgress.userId, entity.id));
        return extractAffectedRows(res);
      });
      return { deleted: { onboardingProgress: deletedRows } };
    },
  };
}
