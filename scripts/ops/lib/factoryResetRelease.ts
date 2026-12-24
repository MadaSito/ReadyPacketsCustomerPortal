import { and, eq, isNotNull } from "drizzle-orm";
import type { Services } from "../../../server/container.js";
import { conflict, validation } from "../../../server/core/errors.js";
import { recordChunkedCountAudit } from "../../../server/modules/factoryReset/categories.js";
import { noticeRecipients } from "../../../server/modules/factoryReset/inventory.js";
import { ABANDONED_TEMPLATE, backupsOutcomeForRun, parseProgress } from "../../../server/modules/factoryReset/runner.js";
import { factoryResetRuns } from "../../../server/modules/factoryReset/schema.js";

type ReleaseServices = Pick<Services, "db" | "clock" | "audit" | "mailer" | "config">;

/** The word the operator types after the host (A4 step 2). */
export const RELEASE_WORD = "ABANDON";

export function canonicalHost(services: Pick<Services, "config">): string {
  try { return new URL(services.config.canonicalOrigin).host.toLowerCase(); } catch { return services.config.canonicalOrigin.toLowerCase(); }
}

/** What the operator is shown before typing anything: the open run, no personal data. Null when no run is open. */
export async function describeOpenRun(services: Pick<Services, "db" | "clock">) {
  const [run] = await services.db.select().from(factoryResetRuns).where(eq(factoryResetRuns.activeSlot, 1)).limit(1);
  if (!run) return null;
  const leaseLive = run.leaseExpiresAt !== null && run.leaseExpiresAt.getTime() > services.clock.now().getTime();
  return {
    runId: run.publicId,
    state: run.state === "running" && !leaseLive ? "paused" : run.state,
    stage: run.stage,
    confirmedAt: run.confirmedAt.toISOString(),
    startedAt: run.startedAt?.toISOString() ?? null,
    removedSoFar: parseProgress(run.countsJson).removed,
  };
}

/**
 * A4 host-only release of a started run that the web can no longer continue. One transaction: the run becomes
 * `abandoned` by `host_operator` (the partial report is kept), the gate is released, the FATAL event and the
 * "reset abandoned" mails are written. It never turns maintenance off, deletes, restores or starts anything.
 * Do not expose this function through an application route or a background job.
 */
export async function releaseFactoryReset(services: ReleaseServices, typedHost: string, typedWord: string) {
  if (typedHost.trim().toLowerCase() !== canonicalHost(services) || typedWord.trim() !== RELEASE_WORD) {
    throw validation("HOST_RELEASE_CONFIRMATION_MISMATCH", "The host or the word ABANDON did not match. Nothing was changed.");
  }
  const { db, clock, audit, mailer } = services;
  return db.transaction(async (tx) => {
    const [run] = await tx.select().from(factoryResetRuns)
      .where(and(eq(factoryResetRuns.activeSlot, 1), isNotNull(factoryResetRuns.startedAt))).for("update");
    if (!run || (run.state !== "running" && run.state !== "failed")) {
      throw conflict("HOST_RELEASE_INELIGIBLE", "No started factory reset is open. A scheduled reset can be cancelled from the portal.");
    }
    const t = clock.now();
    await tx.update(factoryResetRuns).set({
      state: "abandoned", abandonedBy: "host_operator", activeSlot: null, finishedAt: t, lastReasonCode: "HOST_RELEASE",
      leaseExpiresAt: null, leaseOwner: null, leaseSessionId: null, fencingToken: run.fencingToken + 1,
      version: run.version + 1, updatedAt: t,
    }).where(eq(factoryResetRuns.id, run.id));
    const stage = run.stage ?? "revoke_sessions";
    await recordChunkedCountAudit(audit.record, {
      category: "admin", eventName: "platform.factory_reset.abandoned", action: "transition", outcome: "completed",
      severity: "FATAL", reasonCode: "HOST_RELEASE", actor: { role: "system" },
      resource: { type: "factory_reset_run", publicId: run.publicId }, correlationId: run.correlationId ?? undefined,
      // L-25af: the same closed backups outcome as the administrator's abandon and the run view.
      attributes: { actor_type: "host-operator", stage, reason_code: "HOST_RELEASE", backups_outcome: backupsOutcomeForRun(run, "abandoned", services.config.installKind) },
    }, parseProgress(run.countsJson).removed, tx);
    const recipients = await noticeRecipients(tx);
    for (const r of recipients) {
      await mailer.enqueue({
        template: ABANDONED_TEMPLATE, to: { userId: r.id }, vars: { host: canonicalHost(services), stage },
        idempotencyKey: `factory-reset:${run.publicId}:abandoned:${r.publicId}`,
      }, tx);
    }
    return { runId: run.publicId, stage, noticesQueued: recipients.length };
  });
}
