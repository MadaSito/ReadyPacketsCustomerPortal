/**
 * Increment 25 (D1–D4, D8.3, B2–B4, B6, B10.1): readiness, current, report, preview, confirm, cancel and the evidence
 * step. Checkpoint-1 scope: no stage deletes anything; `start`, `continue` and `abandon` are not mounted yet.
 */
import { and, desc, eq, gte, isNotNull, isNull, lte, sql } from "drizzle-orm";
import type { ModuleDeps } from "../../container.js";
import { DomainError, forbidden } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import type { DbOrTx, SessionPrincipal, Tx } from "../../core/types.js";
import { CATEGORY_LABELS, recordChunkedCountAudit, type Category } from "./categories.js";
import { retryOnDeadlock, rowHoldsGate } from "./gate.js";
import {
  PRECONDITIONS, checkPreconditions, enabledSiemDestinations, findOversizedAtomicGroup, lastVerifiedBackupAt, noticeRecipients,
  reconcileStaleBackups, recentChannelChanges, recentChannels, rows, siemDestinationNames, takeInventory, type CountLine,
} from "./inventory.js";
import { MANIFEST_VERSION } from "./manifest.js";
import { BACKUPS_DELETED, LEASE_MS, LeaseLost, MAIL_SETTINGS_RESET_PREVIEW, RUNNER_LIMITS, SIEM_SPOOL_INCOMPLETE_TEXT, backupsNotice, backupsOutcomeForRun, backupsOutcomeNotice, createRunner, parseProgress, safeErrorMeta, type Fence, type NotRemovedReason } from "./runner.js";
import { FACTORY_RESET_STAGES, factoryResetRuns, type FactoryResetEvidenceState, type FactoryResetRunState } from "./schema.js";
import {
  ACKNOWLEDGEMENTS, previewTokenHash, signPreviewToken, verifyPreviewToken, type Acknowledgement, type ResetOptions,
} from "./token.js";

export const CANCEL_WINDOW_MINUTES = 10;
export const START_WINDOW_MINUTES = 60;
export const PREVIEW_TTL_MS = 10 * 60_000;
export const STEP_UP_FRESH_MS = 2 * 60_000;
export const SEAL_BOUND_MS = 30_000;
export const MAIL_PER_RECIPIENT_MS = 10_000;
export const MAIL_TOTAL_MS = 60_000;
export const SIEM_TIMEOUT_MS = 10_000;
/** M-B: one evidence runner at a time. Covers the seal bound, the mail budget and the SIEM timeout, plus margin. */
export const EVIDENCE_LEASE_MS = SEAL_BOUND_MS + MAIL_TOTAL_MS + SIEM_TIMEOUT_MS + 60_000;
const MIN = 60_000;

type RunRow = typeof factoryResetRuns.$inferSelect;
type MailOutcome = "accepted" | "not_configured" | "rejected" | "unknown" | "no_address";
type SiemResult = { publicId: string; status: "delivered" | "failed" | "skipped"; reasonCode?: string };

interface Evidence {
  actorPublicId: string;
  mailRoute: boolean;
  /** Recipient public id → outcome. Never addresses. */
  mail: Record<string, MailOutcome>;
  siem: SiemResult[] | null;
  checkpoint: { publicId: string; seq: number } | null;
  confirmedSeq: number | null;
  requiredAcknowledgements: Acknowledgement[];
  /**
   * Direct notices after confirm. D3: `expired` is "due" when the expiry transition commits (written by the winner
   * in the same guarded update), "claimed" while the winner sends, then the per-recipient outcomes.
   */
  notices: { cancelled?: Record<string, MailOutcome>; expired?: "due" | "claimed" | Record<string, MailOutcome> };
  /**
   * L-I (b): channels changed in the 24 hours before confirm (administrator public ids, destination public ids).
   * They are notified but do not count toward independence. Absent on runs confirmed before checkpoint 1c.
   */
  recent?: { users: string[]; destinations: string[] };
  /** M-B: the evidence runner's claim. A runner holds the step only while `until` (epoch ms) is in the future. */
  lease?: { id: string; until: number } | null;
}

/** D5: closed summary of what the evidence step delivered (see `evidenceSummary`). */
/** LD-25-3: how far back, and how many at a time, the sweep retries an expired notice left "due". */
const STRANDED_NOTICE_MS = 24 * 60 * 60_000;
const STRANDED_NOTICE_LIMIT = 10;

export const EVIDENCE_SUMMARIES = [
  "independent_delivery", "delivered_not_counted", "no_channel", "pending", "not_completed", "failed",
] as const;
export type EvidenceSummary = (typeof EVIDENCE_SUMMARIES)[number];

/** M-B: the runner's view of its claim. Every write is a compare-and-set on `version`. */
interface EvidenceClaim { readonly runId: number; version: number }

/** Thrown inside the evidence step when the run changed under the runner (another runner, cancel, expiry). */
class EvidenceClaimLost extends Error {}

/** L-I (b): whether the run will have a channel outside this server that the actor did not set up in the last 24 hours. */
export type Independence = "independent" | "no_channel" | "only_recent_channels";
export const INDEPENDENCE_REASON = Object.freeze({
  no_channel: "NO_INDEPENDENT_EVIDENCE", only_recent_channels: "ONLY_RECENT_CHANNELS",
} as const);

export function independenceOf(
  actorPublicId: string, recipients: readonly { publicId: string }[], destinations: readonly { publicId: string }[],
  mailRoute: boolean, recent: { users: ReadonlySet<string>; destinations: ReadonlySet<string> },
): Independence {
  const others = mailRoute ? recipients.filter((r) => r.publicId !== actorPublicId) : [];
  const anyChannel = destinations.length > 0 || others.length > 0;
  const independent = destinations.some((d) => !recent.destinations.has(d.publicId)) || others.some((r) => !recent.users.has(r.publicId));
  return independent ? "independent" : anyChannel ? "only_recent_channels" : "no_channel";
}

/** The unique index named by a MySQL duplicate-entry error (errno 1062), on the error or its cause; else null. */
export function duplicateKey(error: unknown): string | null {
  for (let e: unknown = error, depth = 0; e && typeof e === "object" && depth < 4; e = (e as { cause?: unknown }).cause, depth += 1) {
    const { code, errno, sqlMessage } = e as { code?: unknown; errno?: unknown; sqlMessage?: unknown };
    if ((code === "ER_DUP_ENTRY" || errno === 1062) && typeof sqlMessage === "string") {
      const match = /for key '(?:[^'.]+\.)?([^'.]+)'$/u.exec(sqlMessage);
      return match?.[1] ?? null;
    }
  }
  return null;
}

const affectedRows = (result: unknown): number => {
  const header = Array.isArray(result) ? result[0] : result;
  return header && typeof header === "object" && "affectedRows" in header ? Number((header as { affectedRows?: number }).affectedRows ?? 0) : 0;
};

const plain = {
  scheduled: "The reset is confirmed. Nothing has been deleted. You can cancel it during the waiting period.",
  scheduledPending: "The reset is confirmed. Nothing has been deleted. The portal is sending the notices before the waiting period starts.",
  cancelled: "The reset was cancelled. Nothing was deleted.",
  expired: "The reset was not started in time and has expired. Nothing was deleted.",
  failedBeforeStart: "The reset stopped before anything was deleted. Review the reason and start again with a new preview.",
} as const;

export const REASON_TEXT: Readonly<Record<string, string>> = Object.freeze({
  INTERACTIVE_ONLY: "Only an interactive administrator session can do this.",
  FORBIDDEN: "Only a local administrator can do this.",
  LOCAL_SESSION_REQUIRED: "Sign in with your portal password and authenticator to do this.",
  STRONG_VERIFICATION_REQUIRED: "Verify with your authenticator app or passkey to do this.",
  STEP_UP_REQUIRED: "Confirm your password and second factor to continue.",
  CONFIRMATION_MISMATCH: "Type the portal's address exactly as shown.",
  PREVIEW_STALE: "The data changed since you looked. Review the new preview.",
  ACKNOWLEDGEMENT_REQUIRED: "Confirm every statement shown before you continue.",
  RESET_ALREADY_OPEN: "Another reset is scheduled or in progress.",
  EVIDENCE_CHANNELS_FAILED: "No notice could be delivered, so the reset stopped before anything was deleted.",
  EVIDENCE_NOT_INDEPENDENT: "No notice reached anyone other than you, so the reset stopped before anything was deleted.",
  AUDIT_SEAL_INCOMPLETE: "The audit log could not be sealed in time, so the reset stopped before anything was deleted.",
  RESET_BUSY: "Another change was being saved at the same moment. Try again.",
  SIEM_SPOOL_INCOMPLETE: SIEM_SPOOL_INCOMPLETE_TEXT,
  WINDOW_CLOSED: "The waiting period has ended; the reset can no longer be cancelled.",
  RUN_EXPIRED: "The reset was not started in time and has expired.",
  RUN_NOT_FOUND: "That reset was not found.",
  INVALID_STATE: "That action is not available in the reset's current state.",
  MANIFEST_CHANGED: "The portal was upgraded since this reset was confirmed. Cancel this scheduled reset (or abandon it if already started), then start again with a new preview.",
  CONFIGURATION_GROUP_TOO_LARGE: "A configuration group has more records than a reset can erase in one safe step. Reduce the number of records in that group, then preview again.",
  BACKUPS_NOT_AVAILABLE: "On a Docker installation the portal does not manage local backup archives, so it cannot delete them. "
    + "Any backup archives on this server or its volumes are not touched by a reset; deal with them separately.",
  LEASE_HELD: "Another administrator session is actively running this reset. Wait for it to finish or pause, then refresh and try again.",
  EVIDENCE_PENDING: "The portal is still sending the reset notices before the waiting period can finish. Wait a moment, refresh the run status, and try again.",
});

const refuse = (code: DomainError["code"], reason: string) => new DomainError(code, reason, REASON_TEXT[reason] ?? "The request was refused.");

const parseJson = <T>(text: string, fallback: T): T => { try { return JSON.parse(text) as T; } catch { return fallback; } };

const acknowledgementsInput = (acks: Partial<Record<Acknowledgement, true>>): Acknowledgement[] =>
  ACKNOWLEDGEMENTS.filter((key) => acks[key] === true);

function hostOf(origin: string): string {
  return new URL(origin).host.toLowerCase();
}

/** N-25ci: sum only finite positive non-session removal counts so NaN/Infinity/corrupt values never poison dataErased. */
export function sumFiniteNonSessionRemoved(removed: Record<string, unknown>): number {
  let sum = 0;
  for (const [k, n] of Object.entries(removed)) {
    if (k === "removed_sessions") continue;
    if (typeof n === "number" && Number.isFinite(n) && n > 0) sum += n;
  }
  return sum;
}

export function createFactoryResetService(deps: ModuleDeps) {
  const { db, clock } = deps;
  const now = () => clock.now();

  /* --------------------------------------------------------------------------------------- authorization (D1) */

  function requireAdmin(principal: SessionPrincipal | null): SessionPrincipal {
    if (!principal || principal.state !== "full" || principal.pendingSteps.length > 0) {
      throw new DomainError("UNAUTHENTICATED", "NO_SESSION", "Please sign in to continue.");
    }
    if (principal.role !== "admin") throw forbidden("FORBIDDEN");
    return principal;
  }

  /** D1.2 inside the transaction; returns the live step-up time. */
  async function strongActor(tx: Tx, principal: SessionPrincipal): Promise<Date | null> {
    const current = await deps.services.assurance.strongActor.assertInTx(tx, principal);
    return current.stepUpAt ?? principal.stepUpAt;
  }

  /** D1.4: a step-up at most 2 minutes old (5 s skew tolerance, as in trpc.ts hasFreshStepUp), taken after `after`. */
  function requireStepUp(stepUpAt: Date | null, after: Date | null): void {
    const age = stepUpAt ? now().getTime() - stepUpAt.getTime() : Number.NaN;
    const fresh = Number.isFinite(age) && age >= -5_000 && age <= STEP_UP_FRESH_MS;
    if (!fresh || (after !== null && stepUpAt!.getTime() <= after.getTime())) throw refuse("STEP_UP_REQUIRED", "STEP_UP_REQUIRED");
  }

  async function audit(event: Parameters<ModuleDeps["audit"]["record"]>[0], tx?: Tx) {
    await deps.audit.record({ ...event, resource: event.resource ?? { type: "factory_reset_run" } }, tx);
  }

  const optionAttributes = (options: ResetOptions) => ({
    option_staff: options.staff, option_backups: options.backups, option_configuration: options.configuration,
  });

  /* ------------------------------------------------------------------------------------- run reads and expiry */

  async function openRunRow(executor: DbOrTx): Promise<RunRow | null> {
    const [row] = await executor.select().from(factoryResetRuns).where(eq(factoryResetRuns.activeSlot, 1)).limit(1);
    return row ?? null;
  }

  async function lockOpenRunRow(tx: Tx): Promise<RunRow | null> {
    const [row] = await tx.select().from(factoryResetRuns).where(eq(factoryResetRuns.activeSlot, 1)).limit(1).for("update");
    return row ?? null;
  }

  /**
   * L-D / B10.1 + D3: THE expiry transition. A `scheduled` run past its deadline is already not held (pure time); this
   * records it. Also expires a run whose evidence is still pending 60 minutes after confirm (B2.6), the same deadline.
   * Guarded update from the open state (active slot, `scheduled`, the read version), so exactly one caller wins; only
   * the winner writes the audit record (the durable fact, forwarded to SIEM by the catalogue) and marks the expired
   * notice due. Returns the winners' public ids; the caller sends the notice after its transaction commits.
   */
  async function expireOverdue(tx: Tx): Promise<string[]> {
    const t = now();
    const overdue = await tx.select().from(factoryResetRuns).where(and(
      eq(factoryResetRuns.activeSlot, 1), eq(factoryResetRuns.state, "scheduled"), lte(factoryResetRuns.startDeadline, t),
    )).for("update");
    const winners: string[] = [];
    for (const run of overdue) {
      const evidence = parseJson<Evidence | null>(run.evidenceJson, null);
      const evidenceJson = evidence ? JSON.stringify({ ...evidence, notices: { ...evidence.notices, expired: "due" } }) : run.evidenceJson;
      const result = await tx.update(factoryResetRuns).set({
        state: "expired", activeSlot: null, finishedAt: t, lastReasonCode: "RUN_EXPIRED", evidenceJson, version: run.version + 1, updatedAt: t,
      }).where(and(
        eq(factoryResetRuns.id, run.id), eq(factoryResetRuns.version, run.version), eq(factoryResetRuns.state, "scheduled"),
        eq(factoryResetRuns.activeSlot, 1),
      ));
      if (affectedRows(result) !== 1) continue; // another caller won; it audits and notifies
      winners.push(run.publicId);
      await audit({
        category: "system", eventName: "platform.factory_reset.expired", action: "transition", outcome: "completed",
        reasonCode: "RUN_EXPIRED", actor: { role: "system" }, resource: { type: "factory_reset_run", publicId: run.publicId },
        correlationId: run.correlationId ?? undefined, attributes: { reason_code: "RUN_EXPIRED" },
      }, tx);
    }
    return winners;
  }

  /**
   * D3: the expired notice, after commit. Claims "due" → "claimed" by compare-and-set (one sender), then sends the
   * direct mail to the administrators like cancel and records the outcomes. A failure never undoes the expiry: the
   * audit record is the durable fact, and an interrupted send is not repeated (no duplicate notice).
   */
  async function sendExpiredNotices(runPublicIds: readonly string[]): Promise<void> {
    for (const runPublicId of runPublicIds) {
      try {
        const [run] = await db.select().from(factoryResetRuns).where(eq(factoryResetRuns.publicId, runPublicId)).limit(1);
        const evidence = run ? parseJson<Evidence | null>(run.evidenceJson, null) : null;
        if (!run || !evidence || evidence.notices.expired !== "due") continue;
        const claimed = await db.update(factoryResetRuns)
          .set({ evidenceJson: JSON.stringify({ ...evidence, notices: { ...evidence.notices, expired: "claimed" } }), version: run.version + 1, updatedAt: now() })
          .where(and(eq(factoryResetRuns.id, run.id), eq(factoryResetRuns.version, run.version)));
        if (affectedRows(claimed) !== 1) continue;
        const outcomes = await deps.services.jobAdmin.hasSecurityMailRoute()
          ? await sendNotices(await noticeRecipients(db), "expired", {}, async () => undefined)
          : {};
        await db.update(factoryResetRuns)
          .set({ evidenceJson: JSON.stringify({ ...evidence, notices: { ...evidence.notices, expired: outcomes } }), version: run.version + 2, updatedAt: now() })
          .where(and(eq(factoryResetRuns.id, run.id), eq(factoryResetRuns.version, run.version + 1)));
      } catch (error) {
        deps.logger.warn("factory reset expired notice failed", { runPublicId, error: error instanceof Error ? error.name : "unknown" });
      }
    }
  }

  /**
   * LD-25-3: a winner that stopped between its commit and the claim (or whose claim threw) leaves the notice "due".
   * Only the sweep retries those, through the same compare-and-set claim; bounded to runs that expired in the last
   * 24 hours, newest first, a few at a time. N-25ah: "due" is filtered in SQL before the limit (an unreadable evidence
   * column never matches), so older due notices are not hidden behind newer settled ones; the claim re-checks it.
   */
  async function sendStrandedExpiredNotices(): Promise<void> {
    const rows = await db.select({ publicId: factoryResetRuns.publicId, evidenceJson: factoryResetRuns.evidenceJson })
      .from(factoryResetRuns).where(and(
        eq(factoryResetRuns.state, "expired"), gte(factoryResetRuns.finishedAt, new Date(now().getTime() - STRANDED_NOTICE_MS)),
        sql`(CASE WHEN JSON_VALID(${factoryResetRuns.evidenceJson})
          THEN JSON_UNQUOTE(JSON_EXTRACT(${factoryResetRuns.evidenceJson}, '$.notices.expired')) END) = 'due'`,
      )).orderBy(desc(factoryResetRuns.id)).limit(STRANDED_NOTICE_LIMIT);
    const due = rows.filter((r) => parseJson<Evidence | null>(r.evidenceJson, null)?.notices?.expired === "due").map((r) => r.publicId);
    await sendExpiredNotices(due);
  }

  /**
   * D3 + LD-25-3: the housekeeping sweep: record overdue expiries, then retry notices a stopped winner left due.
   * N-25ai: a failure of the retry never fails a sweep whose expiry already committed; it is logged as a warning (the
   * logger adds the job's correlation id) and the next sweep retries.
   */
  async function sweep(): Promise<number> {
    const expired = await expireNow();
    try {
      await sendStrandedExpiredNotices();
    } catch (error) {
      // N-25ao: the logger adds correlation_id from the job's request context.
      deps.logger.warn("factory reset stranded expiry notices failed", { error: error instanceof Error ? error.name : "unknown" });
    }
    return expired;
  }

  /**
   * D3: expiry outside a caller's transaction (reads, the sweep, and before each mutation). N-25ai: when nothing is
   * overdue this is one indexed query; the sweep then also runs the bounded stranded-notice query above.
   * Returns the number of runs this call expired.
   */
  async function expireNow(): Promise<number> {
    const [overdue] = await db.select({ id: factoryResetRuns.id }).from(factoryResetRuns).where(and(
      eq(factoryResetRuns.activeSlot, 1), eq(factoryResetRuns.state, "scheduled"), lte(factoryResetRuns.startDeadline, now()),
    )).limit(1);
    if (!overdue) return 0;
    const winners = await db.transaction((tx) => expireOverdue(tx));
    await sendExpiredNotices(winners);
    return winners.length;
  }

  /** D3: reads record an expiry they see, but a failure to record it never fails the read (the view computes it). */
  async function expireOnRead(): Promise<void> {
    await expireNow().catch((error: unknown) => {
      deps.logger.warn("factory reset expiry on read failed", { error: error instanceof Error ? error.name : "unknown" });
    });
  }

  /** D3: a mutation's transaction may win the expiry itself; its notice goes out only once that transaction committed. */
  async function afterCommit<T>(expired: readonly string[], work: Promise<T>): Promise<T> {
    const result = await work;
    await sendExpiredNotices(expired);
    return result;
  }

  /* ------------------------------------------------------------------------------------------------ views */

  /** The state the view reports: a stored `scheduled` run past its deadline is expired, a lapsed lease is paused. */
  function derivedState(run: RunRow, t: Date): FactoryResetRunState {
    return run.state === "scheduled" && !rowHoldsGate(run, t) ? "expired"
      : run.state === "running" && !(run.leaseExpiresAt !== null && run.leaseExpiresAt.getTime() > t.getTime()) ? "paused" : run.state;
  }

  /**
   * D12 + LD-25-4 + L-25af + N-25ag: the effective options, from the derived state the view reports (a stored
   * `scheduled` row past its deadline is expired here too, never "to_delete"). `to_delete` only while a stage can still
   * run (scheduled, or started and running, paused or failed, which can be continued); a run that can no longer run
   * reports `partly_deleted` when its backups stage removed archives before it stopped, else `kept`.
   */
  function effectiveOptionsOf(run: RunRow, state: FactoryResetRunState) {
    const options = parseJson<ResetOptions>(run.optionsJson, { staff: false, backups: false, configuration: false });
    return { staff: options.staff === true, configuration: options.configuration === true, backups: backupsOutcomeNow(run, state) };
  }

  const backupsOutcomeNow = (run: RunRow, state: FactoryResetRunState) => backupsOutcomeForRun(run, state, deps.config.installKind);

  /** D5: deliveries on channels changed in the 24 hours before confirm (L-I b): sent, but not counted as independent. */
  function notCountedOf(evidence: Evidence): { mail: number; siem: number } {
    const recentUsers = new Set(evidence.recent?.users ?? []);
    const recentDestinations = new Set(evidence.recent?.destinations ?? []);
    return {
      mail: Object.entries(evidence.mail).filter(([id, o]) => o === "accepted" && id !== evidence.actorPublicId && recentUsers.has(id)).length,
      siem: (evidence.siem ?? []).filter((d) => d.status === "delivered" && recentDestinations.has(d.publicId)).length,
    };
  }

  /**
   * D5: closed summary of the evidence step. `independent_delivery`: a notice reached a channel the actor did not set
   * up recently. `delivered_not_counted`: acknowledged without independent evidence, yet some notice was delivered
   * (to the actor or on a recently changed channel). `no_channel`: acknowledged and nothing was delivered.
   */
  function evidenceSummary(state: FactoryResetEvidenceState, evidence: Evidence, runState: FactoryResetRunState): EvidenceSummary {
    // N-25z: "pending" only on a run that can still proceed; a run that ended (expired, cancelled, abandoned, failed)
    // while its evidence step was unfinished never completes it.
    if (state === "pending") return runState === "scheduled" ? "pending" : "not_completed";
    if (state === "failed") return "failed";
    if (state === "sent") return "independent_delivery";
    const delivered = Object.values(evidence.mail).some((o) => o === "accepted") || (evidence.siem ?? []).some((d) => d.status === "delivered");
    return delivered ? "delivered_not_counted" : "no_channel";
  }

  async function view(run: RunRow, principal: SessionPrincipal) {
    const evidence = parseJson<Evidence>(run.evidenceJson, {
      actorPublicId: "", mailRoute: false, mail: {}, siem: null, checkpoint: null, confirmedSeq: null, requiredAcknowledgements: [], notices: {},
    });
    const names = await siemDestinationNames(db);
    const mailOutcomes = Object.entries(evidence.mail);
    const t = now();
    const state = derivedState(run, t);
    const evidenceState = run.evidenceState;
    const progress = parseProgress(run.countsJson);
    const manifestChanged = run.manifestVersion !== MANIFEST_VERSION;
    const earlierErased = sumFiniteNonSessionRemoved(progress.removed) > 0 || progress.objectsRemoved > 0;
    const plainStatus = state === "scheduled"
      ? (manifestChanged ? REASON_TEXT.MANIFEST_CHANGED! : evidenceState === "pending" ? plain.scheduledPending : plain.scheduled)
      : state === "cancelled" ? plain.cancelled
        : state === "expired" ? plain.expired
          : state === "failed" && run.startedAt === null ? `${plain.failedBeforeStart} ${REASON_TEXT[run.lastReasonCode ?? ""] ?? ""}`.trim()
            : state === "failed" && run.lastReasonCode === "CONFIGURATION_GROUP_TOO_LARGE"
              ? earlierErased
                ? "A configuration group grew past the number of records a reset can erase in one safe step, so nothing in that group was erased. Earlier steps of this reset already erased data. Abandon this reset, reduce the number of records in that group, then preview again."
                : "A configuration group grew past the number of records a reset can erase in one safe step, so nothing in that group was erased and earlier steps erased no records. Abandon this reset, reduce the number of records in that group, then preview again."
              : REASON_TEXT[run.lastReasonCode ?? ""] ?? "";
    // Nothing is reported removed before the run starts: the preview counts are the plan, not the outcome (D9.7).
    const removed: CountLine[] = Object.entries(progress.removed).filter(([key]) => key.startsWith("removed_"))
      .map(([key, count]) => {
        const category = key.slice("removed_".length) as Category;
        return { category, label: CATEGORY_LABELS[category], count };
      });
    const started = run.startedAt !== null;
    const notRemoved = (Object.entries(progress.notRemoved) as [NotRemovedReason, number][]).filter(([, n]) => n > 0)
      .map(([reason, count]) => ({ category: "file_objects" as Category, label: CATEGORY_LABELS.file_objects, count, reason }));
    // L-H + Q25-14 (LD-25-21/22): the same rule as cancel(): a scheduled, unstarted run may be cancelled while its
    // evidence is pending (a stalled evidence step), inside the waiting period, or when an upgrade changed the manifest.
    const canCancel = state === "scheduled" && run.startedAt === null
      && (evidenceState === "pending" || t.getTime() < run.windowEndsAt.getTime() || manifestChanged);
    const options = parseJson<ResetOptions>(run.optionsJson, { staff: false, backups: false, configuration: false });
    const effectiveOptions = effectiveOptionsOf(run, state);
    // Q25-11: derive the backups notice from the recorded outcome (never the requested option alone), so partly_deleted,
    // failed, and abandoned runs state what the portal actually did, consistent with effectiveOptions.backups and backups_outcome.
    const notices = [...progress.notices];
    if (effectiveOptions.backups !== "deleted") {
      for (let i = notices.length - 1; i >= 0; i -= 1) {
        if (notices[i] === BACKUPS_DELETED) notices.splice(i, 1);
      }
    }
    if (state === "completed" || state === "abandoned" || (started && (state === "failed" || state === "paused"))) {
      // L-25bw / N-25cf / N-25ci: a run that has not completed and has not committed any finite non-session removal erased no data.
      const nonSessionRemoved = sumFiniteNonSessionRemoved(progress.removed);
      const dataErased = state === "completed" || nonSessionRemoved > 0;
      const backupsLine = backupsOutcomeNotice(effectiveOptions.backups, deps.config.installKind, {
        requestedDelete: options.backups,
        removedBackups: progress.removed.removed_backups ?? 0,
        dataErased,
      });
      if (!notices.includes(backupsLine)) notices.push(backupsLine);
    }
    const actor = await rows<{ publicId: string }>(db, sql`SELECT public_id AS publicId FROM users WHERE id = ${run.actorUserId}`);
    return {
      runId: run.publicId,
      state,
      stage: run.stage,
      stageIndex: run.stageIndex,
      stageCount: FACTORY_RESET_STAGES.length,
      options,
      // D12: the effective outcome per option (backups skipped on Docker), so the page never reads "deleted" for a skip.
      effectiveOptions,
      confirmedAt: run.confirmedAt.toISOString(),
      windowEndsAt: run.windowEndsAt.toISOString(),
      startDeadline: run.startDeadline.toISOString(),
      startedAt: run.startedAt?.toISOString() ?? null,
      finishedAt: run.finishedAt?.toISOString() ?? null,
      actingAdministrator: { publicId: actor[0]?.publicId ?? "", isYou: run.actorUserId === principal.userId },
      lease: {
        held: run.leaseExpiresAt !== null && run.leaseExpiresAt.getTime() > t.getTime(),
        byYou: run.leaseSessionId === principal.sessionId,
        expiresAt: run.leaseExpiresAt?.toISOString() ?? null,
      },
      removed,
      notRemoved: notRemoved as (CountLine & { reason: NotRemovedReason })[],
      evidence: {
        state: evidenceState as FactoryResetEvidenceState,
        mail: {
          recipients: mailOutcomes.length,
          sent: mailOutcomes.filter(([, o]) => o === "accepted").length,
          failed: mailOutcomes.filter(([, o]) => o !== "accepted").length,
          otherThanActor: mailOutcomes.filter(([id, o]) => o === "accepted" && id !== evidence.actorPublicId).length,
        },
        siem: (evidence.siem ?? []).map((d) => ({ destinationName: names.get(d.publicId) ?? "Removed destination", status: d.status })),
        // D5: what was actually delivered, so the page never says "none configured" when notices went out.
        summary: evidenceSummary(evidenceState as FactoryResetEvidenceState, evidence, state),
        notCounted: notCountedOf(evidence),
      },
      spool: progress.spool.map((d) => ({
        destinationName: names.get(d.destinationPublicId) ?? "Removed destination",
        state: d.state as "spooled" | "spool_full" | "disabled" | "failing",
      })),
      lastReasonCode: run.lastReasonCode,
      plainStatus,
      can: {
        cancel: canCancel,
        start: state === "scheduled" && run.startedAt === null && !manifestChanged && (evidenceState === "sent" || evidenceState === "none_acknowledged")
          && t.getTime() >= run.windowEndsAt.getTime() && t.getTime() < run.startDeadline.getTime(),
        continue: started && (state === "paused" || state === "failed" || (state === "running" && run.leaseSessionId === principal.sessionId)),
        abandon: started && (state === "paused" || state === "failed"),
      },
      abandonedBy: run.abandonedBy,
      external: progress.external,
      notices,
    };
  }

  async function runByPublicId(runId: string): Promise<RunRow> {
    const [run] = await db.select().from(factoryResetRuns).where(eq(factoryResetRuns.publicId, runId)).limit(1);
    if (!run) throw refuse("NOT_FOUND", "RUN_NOT_FOUND");
    return run;
  }

  /* ------------------------------------------------------------------------------------- evidence (D8.3, B2–B4) */

  /**
   * M-B: claim the evidence step under the row lock. Returns null when the step is not pending, the run no longer
   * holds the gate, or another runner holds a live claim.
   */
  async function claimEvidence(runPublicId: string): Promise<{ run: RunRow; evidence: Evidence | null; claim: EvidenceClaim } | null> {
    return db.transaction(async (tx) => {
      const [locked] = await tx.select().from(factoryResetRuns).where(eq(factoryResetRuns.publicId, runPublicId)).for("update");
      if (!locked || locked.state !== "scheduled" || locked.evidenceState !== "pending") return null;
      const t = now();
      if (!rowHoldsGate(locked, t)) return null; // overdue: the lazy expiry records it
      const evidence = parseJson<Evidence | null>(locked.evidenceJson, null);
      if (!evidence) return { run: locked, evidence: null, claim: { runId: locked.id, version: locked.version } };
      if (evidence.lease && evidence.lease.until > t.getTime()) return null;
      evidence.lease = { id: ulid(), until: t.getTime() + EVIDENCE_LEASE_MS };
      const version = locked.version + 1;
      await tx.update(factoryResetRuns).set({ evidenceJson: JSON.stringify(evidence), version, updatedAt: t })
        .where(eq(factoryResetRuns.id, locked.id));
      return { run: { ...locked, version }, evidence, claim: { runId: locked.id, version } };
    });
  }

  /** M-B: compare-and-set on the claim's version; a runner whose claim was taken, cancelled or expired stops. */
  async function saveEvidence(claim: EvidenceClaim, evidence: Evidence): Promise<void> {
    const next = claim.version + 1;
    const result = await db.update(factoryResetRuns).set({ evidenceJson: JSON.stringify(evidence), version: next, updatedAt: now() })
      .where(and(eq(factoryResetRuns.id, claim.runId), eq(factoryResetRuns.state, "scheduled"),
        eq(factoryResetRuns.evidenceState, "pending"), eq(factoryResetRuns.version, claim.version)));
    if (affectedRows(result) !== 1) throw new EvidenceClaimLost();
    claim.version = next;
  }

  /** N-k: before each send, the run must still be this runner's, scheduled and pending. */
  async function assertClaim(claim: EvidenceClaim): Promise<void> {
    const [row] = await db.select({ state: factoryResetRuns.state, evidenceState: factoryResetRuns.evidenceState, version: factoryResetRuns.version })
      .from(factoryResetRuns).where(eq(factoryResetRuns.id, claim.runId)).limit(1);
    if (!row || row.state !== "scheduled" || row.evidenceState !== "pending" || row.version !== claim.version) throw new EvidenceClaimLost();
  }

  async function failBeforeStart(
    run: RunRow, reasonCode: string, claim?: EvidenceClaim, evidenceFailure?: Record<string, number>,
  ): Promise<void> {
    await db.transaction(async (tx) => {
      const [locked] = await tx.select().from(factoryResetRuns).where(eq(factoryResetRuns.id, run.id)).for("update");
      if (!locked || locked.state !== "scheduled" || locked.evidenceState !== "pending") return;
      if (claim && locked.version !== claim.version) return; // M-B: another runner owns the step now
      const t = now();
      await tx.update(factoryResetRuns).set({
        state: "failed", activeSlot: null, evidenceState: "failed", finishedAt: t, lastReasonCode: reasonCode,
        version: locked.version + 1, updatedAt: t,
      }).where(eq(factoryResetRuns.id, run.id));
      if (evidenceFailure) {
        // L-J: recorded only when this runner makes the transition, in the same transaction.
        await audit({
          category: "system", eventName: "platform.factory_reset.evidence_sent", action: "notify", outcome: "failed",
          severity: "WARN", reasonCode, actor: { role: "system" }, resource: { type: "factory_reset_run", publicId: run.publicId },
          correlationId: run.correlationId ?? undefined, safeCounts: evidenceFailure,
        }, tx);
      }
      await audit({
        category: "admin", eventName: "platform.factory_reset.refused", action: "transition", outcome: "failed",
        severity: "WARN", reasonCode, actor: { role: "system" }, resource: { type: "factory_reset_run", publicId: run.publicId },
        correlationId: run.correlationId ?? undefined,
        attributes: { reason_code: reasonCode, ...optionAttributes(parseJson(run.optionsJson, { staff: false, backups: false, configuration: false })) },
      }, tx);
    });
  }

  /** B3 + N-25cb: seal until the confirmed event is in the chain (bounded lock wait and total bound), then write a signed checkpoint. */
  async function sealConfirmedEvent(eventId: string): Promise<{ seq: number } | null> {
    const center = deps.services.auditCenter;
    const deadline = Date.now() + SEAL_BOUND_MS;
    for (;;) {
      const read = await center.readSealedEventsByIds([eventId]);
      const sealed = read.events.find((e) => e.event_id === eventId);
      if (sealed && read.unsealedEventIds.length === 0) return { seq: Number(sealed.chain_seq) };
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) return null;
      const lockWaitTimeoutSec = Math.max(1, Math.min(RUNNER_LIMITS.sealLockWaitTimeoutSec, Math.ceil(remainingMs / 1000)));
      const ok = await center.sealPending({ lockWaitTimeoutSec }).then(() => true, (error: unknown) => {
        deps.logger.warn("factory reset confirm audit seal failed", {
          reasonCode: "AUDIT_SEAL_INCOMPLETE",
          ...safeErrorMeta(error),
        });
        return false;
      });
      if (!ok) return null;
    }
  }

  function noticeText(kind: "confirmed" | "cancelled" | "expired") {
    const host = hostOf(deps.config.canonicalOrigin);
    if (kind === "expired") {
      return {
        subject: `Factory reset expired on ${host}`,
        text: `The factory reset of the portal at ${host} was not started before its deadline and has expired. Nothing was deleted.\n\n`
          + "A new reset needs a new preview and confirmation. If you did not expect a reset, review the audit log.\n",
      };
    }
    return kind === "confirmed"
      ? {
        subject: `Factory reset confirmed on ${host}`,
        text: `An administrator confirmed a factory reset of the portal at ${host}. Nothing has been deleted yet.\n\n`
          + `The reset can be cancelled for ${CANCEL_WINDOW_MINUTES} minutes after this notice, from Administration > Factory reset. `
          + "If you did not expect this, sign in and cancel it now, or contact the other administrators.\n",
      }
      : {
        subject: `Factory reset cancelled on ${host}`,
        text: `The factory reset of the portal at ${host} was cancelled. Nothing was deleted.\n`,
      };
  }

  const escapeHtml = (text: string) => text.replace(/[&<>"']/gu, (c) => `&#${c.charCodeAt(0)};`);

  async function sendNotices(recipients: { id: number; publicId: string }[], kind: "confirmed" | "cancelled" | "expired",
    done: Record<string, MailOutcome>, record: (results: Record<string, MailOutcome>) => Promise<void>,
    beforeSend: () => Promise<void> = async () => {}): Promise<Record<string, MailOutcome>> {
    const results = { ...done };
    const message = noticeText(kind);
    const html = `<p>${escapeHtml(message.text).replace(/\n\n/gu, "</p><p>").replace(/\n/gu, "<br>")}</p>`;
    const started = Date.now();
    for (const recipient of recipients) {
      if (results[recipient.publicId] !== undefined) continue; // B2.3: resume without re-sending
      const remaining = MAIL_TOTAL_MS - (Date.now() - started);
      if (remaining <= 0) { results[recipient.publicId] = "unknown"; continue; }
      await beforeSend();
      results[recipient.publicId] = await deps.services.jobAdmin.sendSecurityNoticeNow({
        userId: recipient.id, subject: message.subject, text: message.text, html,
        timeoutMs: Math.min(MAIL_PER_RECIPIENT_MS, remaining),
      }).catch(() => "unknown" as const);
      await record(results);
    }
    return results;
  }

  /**
   * D8.3 / B2: the evidence step. Idempotent: resumes a `pending` step, skipping recipients and destinations already
   * recorded. Delivery is at least once (a crash between a send and its record can send one notice twice).
   */
  async function runEvidence(runPublicId: string): Promise<void> {
    try {
      await runEvidenceClaimed(runPublicId);
    } catch (error) {
      if (error instanceof EvidenceClaimLost) return; // M-B: the run changed under this runner; the owner finishes it
      throw error;
    }
  }

  async function runEvidenceClaimed(runPublicId: string): Promise<void> {
    const claimed = await claimEvidence(runPublicId);
    if (!claimed) return;
    const { run, evidence, claim } = claimed;
    if (!evidence || !run.confirmedEventId) { await failBeforeStart(run, "AUDIT_SEAL_INCOMPLETE", claim); return; }
    // B3: seal, then checkpoint.
    if (evidence.confirmedSeq === null) {
      const sealed = await sealConfirmedEvent(run.confirmedEventId).catch(() => null);
      if (!sealed) { await failBeforeStart(run, "AUDIT_SEAL_INCOMPLETE", claim); return; }
      evidence.confirmedSeq = sealed.seq;
      await saveEvidence(claim, evidence);
    }
    if (evidence.checkpoint === null) {
      const checkpoint = await deps.services.auditCenter.createSystemCheckpoint("factory_reset").catch(() => null);
      if (!checkpoint) { await failBeforeStart(run, "AUDIT_SEAL_INCOMPLETE", claim); return; }
      evidence.checkpoint = { publicId: checkpoint.publicId, seq: checkpoint.seq };
      await saveEvidence(claim, evidence);
    }
    // Direct mail to every administrator with a verified address.
    const recipients = await noticeRecipients(db);
    evidence.mailRoute = await deps.services.jobAdmin.hasSecurityMailRoute();
    if (evidence.mailRoute) {
      evidence.mail = await sendNotices(recipients, "confirmed", evidence.mail, async (mail) => {
        evidence.mail = mail;
        await saveEvidence(claim, evidence);
      }, () => assertClaim(claim));
    }
    // SIEM: one transmission per enabled destination.
    const destinations = await enabledSiemDestinations(db);
    if (evidence.siem === null) {
      await assertClaim(claim);
      evidence.siem = destinations.length === 0 ? [] : await deps.services.siem.transmitNow({
        eventIds: [run.confirmedEventId], timeoutMs: SIEM_TIMEOUT_MS,
      }).catch(() => destinations.map((d) => ({ publicId: d.publicId, status: "failed" as const, reasonCode: "TRANSMIT_FAILED" })));
      await saveEvidence(claim, evidence);
    }
    // B4: independence.
    // L-I (b): channels changed in the 24 hours before confirm are notified but never count toward independence.
    const recentUsers = new Set(evidence.recent?.users ?? []);
    const recentDestinations = new Set(evidence.recent?.destinations ?? []);
    const siemDelivered = evidence.siem.filter((d) => d.status === "delivered").length;
    const independentSiem = evidence.siem.filter((d) => d.status === "delivered" && !recentDestinations.has(d.publicId)).length;
    const otherMail = Object.entries(evidence.mail)
      .filter(([id, o]) => o === "accepted" && id !== evidence.actorPublicId && !recentUsers.has(id)).length;
    const othersWithAddress = recipients.filter((r) => r.publicId !== evidence.actorPublicId && !recentUsers.has(r.publicId)).length;
    const independent = independentSiem > 0 || otherMail > 0;
    const noChannel = destinations.filter((d) => !recentDestinations.has(d.publicId)).length === 0
      && (othersWithAddress === 0 || !evidence.mailRoute);
    let outcome: "sent" | "none_acknowledged" | "EVIDENCE_CHANNELS_FAILED" | "EVIDENCE_NOT_INDEPENDENT";
    if (independent) outcome = "sent";
    else if (noChannel && evidence.requiredAcknowledgements.includes("no_off_box_evidence")) outcome = "none_acknowledged";
    else {
      const anyAccepted = Object.values(evidence.mail).some((o) => o === "accepted");
      outcome = anyAccepted ? "EVIDENCE_NOT_INDEPENDENT" : "EVIDENCE_CHANNELS_FAILED";
    }
    const mailOutcomes = Object.values(evidence.mail);
    const safeCounts = {
      mail_sent: mailOutcomes.filter((o) => o === "accepted").length,
      mail_failed: mailOutcomes.filter((o) => o !== "accepted").length,
      siem_delivered: siemDelivered,
      siem_failed: evidence.siem.filter((d) => d.status === "failed").length,
      siem_skipped: evidence.siem.filter((d) => d.status === "skipped").length,
    };
    if (outcome !== "sent" && outcome !== "none_acknowledged") {
      await failBeforeStart(run, outcome, claim, safeCounts);
      return;
    }
    await db.transaction(async (tx) => {
      const [locked] = await tx.select().from(factoryResetRuns).where(eq(factoryResetRuns.id, run.id)).for("update");
      if (!locked || locked.state !== "scheduled" || locked.evidenceState !== "pending") return;
      if (locked.version !== claim.version) return; // M-B: another runner owns the step now
      const t = now();
      if (!rowHoldsGate(locked, t)) return;
      // B2.6 / B10.1: the window is measured from the evidence.
      await tx.update(factoryResetRuns).set({
        evidenceState: outcome, evidenceCompletedAt: t, evidenceJson: JSON.stringify({ ...evidence, lease: null }),
        windowEndsAt: new Date(t.getTime() + CANCEL_WINDOW_MINUTES * MIN),
        startDeadline: new Date(t.getTime() + (CANCEL_WINDOW_MINUTES + START_WINDOW_MINUTES) * MIN),
        version: locked.version + 1, updatedAt: t,
      }).where(eq(factoryResetRuns.id, run.id));
      await audit({
        category: "system", eventName: "platform.factory_reset.evidence_sent", action: "notify", outcome: "completed",
        reasonCode: outcome === "sent" ? "EVIDENCE_SENT" : "NO_OFF_BOX_EVIDENCE_ACKNOWLEDGED", actor: { role: "system" },
        resource: { type: "factory_reset_run", publicId: run.publicId }, correlationId: run.correlationId ?? undefined,
        safeCounts, ...(independentSiem > 0 ? { attributes: { evidence_channel: "siem" } } : otherMail > 0 ? { attributes: { evidence_channel: "mail" } } : {}),
      }, tx);
    });
  }

  /* ---------------------------------------------------------------------------------------------- procedures */

  /* ------------------------------------------------------------------------------------------- runner (D9) */

  const runner = createRunner(deps);

  async function highRiskRate(principal: SessionPrincipal, action: string): Promise<void> {
    const rate = await deps.rateLimiter.consume("auth_high_risk", `factory-reset:${action}:${principal.userId}`);
    if (!rate.allowed) {
      throw new DomainError("RATE_LIMITED", "RATE_LIMITED", "Too many requests. Please wait a moment and try again.", { retryAfterSeconds: rate.retryAfterSeconds });
    }
  }

  /** D2: re-checked at start and at every step. The run's own gate is not a refusal here. */
  async function recheckPreconditions(tx: Tx, run: RunRow): Promise<void> {
    const options = parseJson<ResetOptions>(run.optionsJson, { staff: false, backups: false, configuration: false });
    const facts = await checkPreconditions(deps, tx, options, now(), false, tx);
    if (facts.failed.size > 0) {
      const code = PRECONDITIONS.find(([c]) => facts.failed.has(c))![0];
      throw new DomainError("CONFLICT", code, PRECONDITIONS.find(([c]) => c === code)![1], { failed: [...facts.failed] });
    }
  }

  /** D9.4: take or renew the lease with a new fencing token; every earlier holder's next unit fails LEASE_LOST. */
  async function takeLease(tx: Tx, run: RunRow, principal: SessionPrincipal, extra: Partial<RunRow>): Promise<Fence> {
    const t = now();
    const owner = ulid(t.getTime());
    const token = run.fencingToken + 1;
    await tx.update(factoryResetRuns).set({
      ...extra, countsJson: run.countsJson, leaseOwner: owner, leaseSessionId: principal.sessionId, leaseUserId: principal.userId,
      fencingToken: token, leaseExpiresAt: new Date(t.getTime() + LEASE_MS), version: run.version + 1, updatedAt: t,
    }).where(and(eq(factoryResetRuns.id, run.id), eq(factoryResetRuns.version, run.version)));
    return { runId: run.id, runPublicId: run.publicId, token, owner, keepSessionId: principal.sessionId };
  }

  /** One bounded step. A step error leaves the run `failed` (continuable); a lost lease changes nothing. */
  async function runStep(fence: Fence): Promise<void> {
    try {
      await runner.step(fence);
    } catch (error) {
      if (error instanceof LeaseLost) throw error;
      const reasonCode = (error instanceof DomainError ? error.reasonCode : "STEP_FAILED").slice(0, 40);
      deps.logger.warn("factory reset step failed", { runPublicId: fence.runPublicId, reasonCode });
      await db.transaction(async (tx) => {
        const [locked] = await tx.select().from(factoryResetRuns).where(eq(factoryResetRuns.id, fence.runId)).for("update");
        if (!locked || locked.state !== "running" || locked.fencingToken !== fence.token) return;
        const t = now();
        await tx.update(factoryResetRuns).set({
          state: "failed", lastReasonCode: reasonCode, leaseExpiresAt: null, version: locked.version + 1, updatedAt: t,
        }).where(eq(factoryResetRuns.id, locked.id));
        await recordChunkedCountAudit(audit, {
          category: "system", eventName: "platform.factory_reset.stage_failed", action: "transition", outcome: "failed", severity: "ERROR",
          reasonCode, actor: { role: "system" }, resource: { type: "factory_reset_run", publicId: locked.publicId },
          correlationId: locked.correlationId ?? undefined, attributes: { stage: locked.stage ?? "revoke_sessions", reason_code: reasonCode },
        }, parseProgress(locked.countsJson).removed, tx);
      });
    }
  }

  /** Read-only (lead's M-B ruling): queries never write. An overdue run reads as expired through `rowHoldsGate`. */
  async function readinessChecks(options: ResetOptions) {
    const open = await openRunRow(db);
    const facts = await checkPreconditions(deps, db, options, now(), open !== null && rowHoldsGate(open, now()));
    return { facts, open };
  }

  async function lastFinishedRun(): Promise<{ runId: string; state: Exclude<FactoryResetRunState, "scheduled" | "running" | "paused">; finishedAt: string } | null> {
    const [row] = await db.select({ publicId: factoryResetRuns.publicId, state: factoryResetRuns.state, finishedAt: factoryResetRuns.finishedAt })
      .from(factoryResetRuns).where(and(isNull(factoryResetRuns.activeSlot), isNotNull(factoryResetRuns.finishedAt)))
      .orderBy(desc(factoryResetRuns.finishedAt), desc(factoryResetRuns.id)).limit(1);
    if (!row || !row.finishedAt || row.state === "scheduled" || row.state === "running" || row.state === "paused") return null;
    return { runId: row.publicId, state: row.state, finishedAt: row.finishedAt.toISOString() };
  }

  /** D7.2, D14: a Docker installation keeps no backups, so option ii is refused there, at preview and at confirm. */
  function refuseBackupsWhereNone(options: ResetOptions): void {
    if (options.backups && deps.config.installKind === "docker") throw refuse("CONFLICT", "BACKUPS_NOT_AVAILABLE");
  }

  return {
    /** D3: the housekeeping sweep's entry (factoryReset/index.ts). Two indexed queries when nothing is overdue and no notice is due. */
    sweepExpired: sweep,

    /** Any full administrator (K3). No counts of personal data. Records an expiry it sees (D3), nothing else. */
    async readiness(principalIn: SessionPrincipal | null) {
      const principal = requireAdmin(principalIn);
      await expireOnRead();
      const { facts, open } = await readinessChecks({ staff: false, backups: false, configuration: false });
      return {
        // D7.2, D14: the backups option is shown on native installations only; the server also refuses it on Docker.
        installationKind: deps.config.installKind,
        checks: PRECONDITIONS.map(([code, reason]) => ({
          code, ok: !facts.failed.has(code),
          plainReason: code === "BACKUP_RUNNING" && facts.staleBackups > 0
            ? `${reason} ${facts.staleBackups} backup record(s) look abandoned and will be marked as unknown when you confirm.`
            : reason,
        })),
        canPreview: facts.failed.size === 0,
        openRun: open && rowHoldsGate(open, now()) ? await view(open, principal) : null,
        // D3 (lead's ruling): the latest finished run, so the main page shows an expired (or other final) outcome and
        // links its report. Answered while the gate is held too (readiness is a gate entry point).
        lastRun: await lastFinishedRun(),
      };
    },

    /**
     * Never seals or transmits evidence (lead's M-B ruling): a pending evidence step is resumed by `confirm`'s runner
     * or by `start` (through the single-flight claim). D3 (lead's ruling on the inc 25 clicked pass): an overdue run
     * seen here is expired through the one transition (`expireNow`), and its winner sends the expired notice.
     */
    async current(principalIn: SessionPrincipal | null) {
      const principal = requireAdmin(principalIn);
      await expireOnRead();
      const open = await openRunRow(db);
      return open ? view(open, principal) : null;
    },

    async report(principalIn: SessionPrincipal | null, runId: string) {
      const principal = requireAdmin(principalIn);
      await db.transaction((tx) => strongActor(tx, principal));
      await expireOnRead();
      return view(await runByPublicId(runId), principal);
    },

    async preview(principalIn: SessionPrincipal | null, options: ResetOptions) {
      const principal = requireAdmin(principalIn);
      refuseBackupsWhereNone(options);
      const rate = await deps.rateLimiter.consume("auth_high_risk", `factory-reset:preview:${principal.userId}`);
      if (!rate.allowed) {
        throw new DomainError("RATE_LIMITED", "RATE_LIMITED", "Too many requests. Please wait a moment and try again.", { retryAfterSeconds: rate.retryAfterSeconds });
      }
      await expireOnRead();
      const expired: string[] = [];
      return afterCommit(expired, db.transaction(async (tx) => {
        await strongActor(tx, principal);
        expired.push(...await expireOverdue(tx));
        const t = now();
        const open = await openRunRow(tx);
        const facts = await checkPreconditions(deps, tx, options, t, open !== null && rowHoldsGate(open, t));
        if (facts.failed.size > 0) {
          const code = PRECONDITIONS.find(([c]) => facts.failed.has(c))![0];
          throw new DomainError("CONFLICT", code, PRECONDITIONS.find(([c]) => c === code)![1], { failed: [...facts.failed] });
        }
        if (options.configuration) {
          const oversized = await findOversizedAtomicGroup(tx, RUNNER_LIMITS.atomicGroupMaxRows);
          if (oversized) {
            throw new DomainError(
              "CONFLICT",
              "CONFIGURATION_GROUP_TOO_LARGE",
              `There are ${oversized.rows} ${oversized.label} records, more than the ${oversized.limit} a reset can erase in one safe step. `
                + `Reduce the number of ${oversized.label}, then preview again. Nothing was scheduled and nothing was erased.`,
              { group: oversized.label, rowCount: oversized.rows, limit: oversized.limit },
            );
          }
        }
        const inventory = await takeInventory(tx, options);
        const recipients = await noticeRecipients(tx);
        const destinations = await enabledSiemDestinations(tx);
        const mailRoute = await deps.services.jobAdmin.hasSecurityMailRoute();
        const otherRecipients = mailRoute ? recipients.filter((r) => r.id !== principal.userId).length : 0;
        const recent = await recentChannels(tx, t);
        const independence = independenceOf(principal.userPublicId, recipients, destinations, mailRoute, recent);
        const offBoxEvidence = independence === "independent";
        const changes = await recentChannelChanges(tx, t);
        const evidenceRecords = (inventory.counts.removed_invoices ?? 0) + (inventory.counts.removed_receipts ?? 0)
          + (inventory.counts.removed_policy_acceptances ?? 0);
        const required: Acknowledgement[] = [
          ...(evidenceRecords > 0 ? ["evidence_exported" as const] : []),
          ...(!offBoxEvidence ? ["no_off_box_evidence" as const] : []),
          ...(changes > 0 ? ["evidence_channels_changed" as const] : []),
        ];
        const expiresAt = new Date(t.getTime() + PREVIEW_TTL_MS);
        const previewToken = signPreviewToken(deps.crypto, {
          actorUserId: principal.userId, sessionId: principal.sessionId, options, requiredAcknowledgements: required,
          counts: inventory.counts, fingerprint: inventory.fingerprint, issuedAt: t.getTime(), expiresAt: expiresAt.getTime(),
        });
        // L-25bu: leave correlationId unset so all previewed parts inherit the HTTP request's correlation_id from
        // request context (joining HTTP & app logs); inventory_sha256 + part_index/part_total group the parts.
        await recordChunkedCountAudit(audit, {
          category: "admin", eventName: "platform.factory_reset.previewed", action: "read", outcome: "completed",
          actor: { userId: principal.userId, role: principal.role },
          attributes: { ...optionAttributes(options), inventory_sha256: inventory.fingerprint },
        }, inventory.counts, tx);
        const lastVerified = await lastVerifiedBackupAt(tx);
        return {
          options,
          removed: inventory.removed, kept: inventory.kept, resetByConfiguration: inventory.resetByConfiguration,
          stays: [
            "The audit log, with its pseudonymous references and public IDs.",
            "Security incidents, alerts and abuse-protection records.",
            "Retired customer IDs, as keyed tokens.",
            "Order and invoice number counters. Customer IDs and order numbers are never reissued, because folders in connected storage are not deleted.",
          ],
          external: [
            { label: "Copies of files in connected storage (SharePoint, Google Drive and others) stay there; only the portal's records of them are removed.", count: inventory.externalCopyRecords },
            { label: "Off-site backup copies stay in your storage account.", count: inventory.offsiteBackupCopies },
            { label: "Payments, invoices and receipts held by your payment provider are not changed.", count: null },
            { label: "Events already sent to your SIEM or syslog server stay there.", count: null },
          ],
          administratorsKept: inventory.administratorsKept,
          evidence: {
            mailRecipients: mailRoute ? recipients.length : 0, otherRecipients, siemDestinations: destinations.length,
            offBoxEvidence, recentChannelChanges: changes,
            // L-I (b): why no independent evidence will exist, when it will not ("no_channel" or "only_recent_channels").
            independence,
          },
          lastVerifiedBackupAt: lastVerified?.toISOString() ?? null,
          backupRecommendation: "Take and verify a backup before you confirm. A reset cannot be undone.",
          // Lead 3:13 PM + N-25av: option iii resets the mail settings; the preview says so in preview tense before confirm.
          mailSettingsReset: options.configuration,
          mailSettingsResetNotice: options.configuration ? MAIL_SETTINGS_RESET_PREVIEW : null,
          // N-25t + L-25au + L-25bg: next to the backups option, before confirm: what kept (or deleted) archives mean for erased data,
          // or on Docker that the portal does not manage local backup archives.
          backupsNotice: backupsNotice(options.backups, deps.config.installKind),
          requiredAcknowledgements: required,
          confirmationHost: hostOf(deps.config.canonicalOrigin),
          cancelWindowMinutes: CANCEL_WINDOW_MINUTES as 10,
          previewToken,
          expiresAt: expiresAt.toISOString(),
        };
      }));
    },

    async confirm(principalIn: SessionPrincipal | null, input: {
      previewToken: string; confirmationHost: string; acknowledgements: Partial<Record<Acknowledgement, true>>;
    }) {
      const principal = requireAdmin(principalIn);
      const rate = await deps.rateLimiter.consume("auth_high_risk", `factory-reset:confirm:${principal.userId}`);
      if (!rate.allowed) {
        throw new DomainError("RATE_LIMITED", "RATE_LIMITED", "Too many requests. Please wait a moment and try again.", { retryAfterSeconds: rate.retryAfterSeconds });
      }
      const payload = verifyPreviewToken(deps.crypto, input.previewToken);
      const t0 = now();
      if (!payload || payload.actorUserId !== principal.userId || payload.sessionId !== principal.sessionId
        || payload.expiresAt <= t0.getTime()) throw refuse("CONFLICT", "PREVIEW_STALE");
      refuseBackupsWhereNone(payload.options);
      if (input.confirmationHost.trim().toLowerCase() !== hostOf(deps.config.canonicalOrigin)) {
        throw refuse("VALIDATION", "CONFIRMATION_MISMATCH");
      }
      const given = acknowledgementsInput(input.acknowledgements);
      if (payload.requiredAcknowledgements.some((ack) => !given.includes(ack))) throw refuse("VALIDATION", "ACKNOWLEDGEMENT_REQUIRED");
      const publicId = ulid(t0.getTime());
      const correlationId = `factory-reset:${publicId}`;
      await expireOnRead();
      const expired: string[] = [];
      try {
        // N-25n: a deadlock with a starting backup (D12) retries the whole transaction, then a retryable CONFLICT.
        await retryOnDeadlock(() => db.transaction(async (tx) => {
          const stepUpAt = await strongActor(tx, principal);
          requireStepUp(stepUpAt, new Date(payload.issuedAt));
          expired.push(...await expireOverdue(tx));
          const t = now();
          const open = await lockOpenRunRow(tx);
          const facts = await checkPreconditions(deps, tx, payload.options, t, open !== null && rowHoldsGate(open, t), tx);
          if (facts.failed.size > 0) {
            const code = PRECONDITIONS.find(([c]) => facts.failed.has(c))![0];
            throw new DomainError("CONFLICT", code, PRECONDITIONS.find(([c]) => c === code)![1], { failed: [...facts.failed] });
          }
          const staleReconciled = await reconcileStaleBackups(tx, t);
          if (payload.options.configuration) {
            const oversized = await findOversizedAtomicGroup(tx, RUNNER_LIMITS.atomicGroupMaxRows);
            if (oversized) {
              throw new DomainError(
                "CONFLICT",
                "CONFIGURATION_GROUP_TOO_LARGE",
                `There are ${oversized.rows} ${oversized.label} records, more than the ${oversized.limit} a reset can erase in one safe step. `
                  + `Reduce the number of ${oversized.label}, then preview again. Nothing was scheduled and nothing was erased.`,
                { group: oversized.label, rowCount: oversized.rows, limit: oversized.limit },
              );
            }
          }
          const inventory = await takeInventory(tx, payload.options);
          if (inventory.fingerprint !== payload.fingerprint) throw refuse("CONFLICT", "PREVIEW_STALE");
          const actor = await rows<{ publicId: string }>(tx, sql`SELECT public_id AS publicId FROM users WHERE id = ${principal.userId}`);
          const actorPublicId = actor[0]?.publicId ?? principal.userPublicId;
          // L-I (b): independence is decided again here; a channel lost or changed since the preview makes it stale.
          const recent = await recentChannels(tx, t);
          const independence = independenceOf(actorPublicId, await noticeRecipients(tx), await enabledSiemDestinations(tx),
            await deps.services.jobAdmin.hasSecurityMailRoute(), recent);
          if (independence !== "independent" && !payload.requiredAcknowledgements.includes("no_off_box_evidence")) {
            throw refuse("CONFLICT", "PREVIEW_STALE");
          }
          const evidence: Evidence = {
            actorPublicId, mailRoute: false, mail: {}, siem: null, checkpoint: null,
            confirmedSeq: null, requiredAcknowledgements: payload.requiredAcknowledgements, notices: {},
            recent: { users: [...recent.users], destinations: [...recent.destinations] },
          };
          await tx.insert(factoryResetRuns).values({
            publicId, state: "scheduled", stage: null, stageIndex: 0, optionsJson: JSON.stringify(payload.options),
            fingerprint: payload.fingerprint, previewTokenHash: previewTokenHash(input.previewToken),
            actorUserId: principal.userId, actorSessionId: principal.sessionId,
            acknowledgementsJson: JSON.stringify(given), confirmedAt: t,
            windowEndsAt: new Date(t.getTime() + CANCEL_WINDOW_MINUTES * MIN),
            // B10.1 (L-F): written at confirm, never NULL; rewritten when the evidence completes.
            startDeadline: new Date(t.getTime() + START_WINDOW_MINUTES * MIN),
            countsJson: JSON.stringify(payload.counts), notRemovedJson: "{}", evidenceState: "pending",
            evidenceJson: JSON.stringify(evidence), manifestVersion: MANIFEST_VERSION, correlationId, activeSlot: 1,
          });
          await audit({
            category: "admin", eventName: "platform.factory_reset.confirmed", action: "transition", outcome: "completed",
            severity: "WARN", actor: { userId: principal.userId, role: principal.role },
            resource: { type: "factory_reset_run", publicId }, correlationId,
            // L-I (b): a run without an independent channel says so, with the reason (independent=false).
            ...(independence === "independent" ? {} : { reasonCode: INDEPENDENCE_REASON[independence] }),
            attributes: {
              ...optionAttributes(payload.options), evidence_independent: independence === "independent",
              inventory_sha256: payload.fingerprint,
              ...(independence === "independent" ? {} : { reason_code: INDEPENDENCE_REASON[independence] }),
            },
            ...(staleReconciled > 0 ? { safeCounts: { stale_backups_reconciled: staleReconciled } } : {}),
          }, tx);
          const [event] = await rows<{ eventId: string }>(tx, sql`SELECT event_id AS eventId FROM audit_events
            WHERE event_name = 'platform.factory_reset.confirmed' AND resource_public_id = ${publicId} ORDER BY id DESC LIMIT 1`);
          if (!event) throw new Error("FACTORY_RESET_CONFIRMED_EVENT_MISSING");
          await tx.update(factoryResetRuns).set({ confirmedEventId: event.eventId }).where(eq(factoryResetRuns.publicId, publicId));
        }), "RESET_BUSY");
      } catch (error) {
        // Single use: a second confirm with the same token hits the unique index; one open run: the active slot.
        // N-i: mapped by the driver's error code and the index name, never by message wording alone.
        const key = duplicateKey(error);
        if (key === "factory_reset_runs_active_slot_uq") throw refuse("CONFLICT", "RESET_ALREADY_OPEN");
        if (key === "factory_reset_runs_token_uq") throw refuse("CONFLICT", "PREVIEW_STALE");
        throw error;
      }
      await sendExpiredNotices(expired);
      await runEvidence(publicId);
      return view(await runByPublicId(publicId), principal);
    },

    async cancel(principalIn: SessionPrincipal | null, runId: string) {
      const principal = requireAdmin(principalIn);
      await expireOnRead();
      const expired: string[] = [];
      const run = await afterCommit(expired, db.transaction(async (tx) => {
        const stepUpAt = await strongActor(tx, principal);
        requireStepUp(stepUpAt, null);
        expired.push(...await expireOverdue(tx));
        const [locked] = await tx.select().from(factoryResetRuns).where(eq(factoryResetRuns.publicId, runId)).for("update");
        if (!locked) throw refuse("NOT_FOUND", "RUN_NOT_FOUND");
        if (locked.state === "expired") throw refuse("CONFLICT", "RUN_EXPIRED");
        if (locked.state !== "scheduled" || locked.startedAt !== null) throw refuse("CONFLICT", "INVALID_STATE");
        const t = now();
        const manifestChanged = locked.manifestVersion !== MANIFEST_VERSION;
        // The window is open while evidence is pending, for 10 minutes after it completes, or (Q25-14 / LD-25-21)
        // when an upgrade changed the manifest while the run was still scheduled.
        if (!manifestChanged && locked.evidenceState !== "pending" && t.getTime() >= locked.windowEndsAt.getTime()) {
          throw refuse("CONFLICT", "WINDOW_CLOSED");
        }
        await tx.update(factoryResetRuns).set({
          state: "cancelled", activeSlot: null, finishedAt: t,
          lastReasonCode: manifestChanged ? "MANIFEST_CHANGED" : null,
          version: locked.version + 1, updatedAt: t,
        }).where(eq(factoryResetRuns.id, locked.id));
        await audit({
          category: "admin", eventName: "platform.factory_reset.cancelled", action: "transition", outcome: "completed",
          actor: { userId: principal.userId, role: principal.role }, resource: { type: "factory_reset_run", publicId: locked.publicId },
          correlationId: locked.correlationId ?? undefined,
          ...(manifestChanged ? { reasonCode: "MANIFEST_CHANGED" } : {}),
          attributes: optionAttributes(parseJson(locked.optionsJson, { staff: false, backups: false, configuration: false })),
        }, tx);
        return locked;
      }));
      // D4.3: the same direct notices as at confirm.
      const evidence = parseJson<Evidence | null>(run.evidenceJson, null);
      if (evidence && await deps.services.jobAdmin.hasSecurityMailRoute()) {
        const cancelled = await sendNotices(await noticeRecipients(db), "cancelled", {}, async () => undefined);
        evidence.notices = { cancelled };
        // N-o: compare-and-set on the version the cancel wrote.
        await db.update(factoryResetRuns).set({ evidenceJson: JSON.stringify(evidence), version: run.version + 2, updatedAt: now() })
          .where(and(eq(factoryResetRuns.id, run.id), eq(factoryResetRuns.version, run.version + 1)));
      }
      return view(await runByPublicId(runId), principal);
    },

    /**
     * D9.4: start the run (step-up after confirm, waiting period over, before the deadline), then one bounded step.
     * N-m: a pending evidence step is resumed here first, through the same single-flight claim.
     */
    async start(principalIn: SessionPrincipal | null, runId: string) {
      const principal = requireAdmin(principalIn);
      await highRiskRate(principal, "start");
      const before = await runByPublicId(runId);
      if (before.state === "scheduled" && before.evidenceState === "pending") await runEvidence(runId);
      await expireOnRead();
      const expired: string[] = [];
      const fence = await afterCommit(expired, db.transaction(async (tx) => {
        const stepUpAt = await strongActor(tx, principal);
        expired.push(...await expireOverdue(tx));
        const [locked] = await tx.select().from(factoryResetRuns).where(eq(factoryResetRuns.publicId, runId)).for("update");
        if (!locked) throw refuse("NOT_FOUND", "RUN_NOT_FOUND");
        requireStepUp(stepUpAt, locked.confirmedAt);
        if (locked.state === "expired") throw refuse("CONFLICT", "RUN_EXPIRED");
        if (locked.state !== "scheduled" || locked.startedAt !== null) throw refuse("CONFLICT", "INVALID_STATE");
        if (locked.evidenceState === "pending") throw refuse("CONFLICT", "EVIDENCE_PENDING");
        if (locked.evidenceState !== "sent" && locked.evidenceState !== "none_acknowledged") throw refuse("CONFLICT", "INVALID_STATE");
        const t = now();
        if (t.getTime() < locked.windowEndsAt.getTime()) {
          // D9: say when the window ends (UTC in the text; ISO in details so the client shows local time).
          const endsAt = locked.windowEndsAt.toISOString();
          throw new DomainError("CONFLICT", "WINDOW_OPEN",
            `The cancel window is still open until ${endsAt.slice(11, 16)} UTC. Start becomes available then.`, { windowEndsAt: endsAt });
        }
        if (t.getTime() >= locked.startDeadline.getTime()) throw refuse("CONFLICT", "RUN_EXPIRED");
        if (locked.manifestVersion !== MANIFEST_VERSION) throw refuse("CONFLICT", "MANIFEST_CHANGED");
        await recheckPreconditions(tx, locked);
        const next = await takeLease(tx, { ...locked, countsJson: JSON.stringify(parseProgress(locked.countsJson)) }, principal, {
          state: "running", startedAt: t, stage: "revoke_sessions", stageIndex: 0,
        });
        await audit({
          category: "admin", eventName: "platform.factory_reset.started", action: "transition", outcome: "completed",
          severity: "WARN", actor: { userId: principal.userId, role: principal.role },
          resource: { type: "factory_reset_run", publicId: locked.publicId }, correlationId: locked.correlationId ?? undefined,
          attributes: optionAttributes(parseJson(locked.optionsJson, { staff: false, backups: false, configuration: false })),
        }, tx);
        return next;
      }));
      await runStep(fence);
      return view(await runByPublicId(runId), principal);
    },

    /**
     * D9.4 / D1.4: continue a running, paused or failed run. Taking a lapsed lease, another session's lapsed lease,
     * or resuming a failed run needs a fresh step-up; the live holder renewing its own lease does not.
     */
    async continue(principalIn: SessionPrincipal | null, runId: string) {
      const principal = requireAdmin(principalIn);
      await highRiskRate(principal, "continue");
      const fence = await db.transaction(async (tx) => {
        const stepUpAt = await strongActor(tx, principal);
        const [locked] = await tx.select().from(factoryResetRuns).where(eq(factoryResetRuns.publicId, runId)).for("update");
        if (!locked) throw refuse("NOT_FOUND", "RUN_NOT_FOUND");
        if (locked.startedAt === null || (locked.state !== "running" && locked.state !== "failed")) throw refuse("CONFLICT", "INVALID_STATE");
        const t = now();
        const live = locked.state === "running" && locked.leaseExpiresAt !== null && locked.leaseExpiresAt.getTime() > t.getTime();
        const mine = locked.leaseSessionId === principal.sessionId;
        if (live && !mine) throw refuse("CONFLICT", "LEASE_HELD");
        if (!live) requireStepUp(stepUpAt, null);
        if (locked.manifestVersion !== MANIFEST_VERSION) throw refuse("CONFLICT", "MANIFEST_CHANGED");
        await recheckPreconditions(tx, locked);
        const next = await takeLease(tx, locked, principal, { state: "running", lastReasonCode: null });
        if (!live) {
          await audit({
            category: "admin", eventName: "platform.factory_reset.continued", action: "transition", outcome: "completed",
            severity: "WARN", actor: { userId: principal.userId, role: principal.role },
            resource: { type: "factory_reset_run", publicId: locked.publicId }, correlationId: locked.correlationId ?? undefined,
            attributes: {
              stage: locked.stage ?? "revoke_sessions",
              ...optionAttributes(parseJson(locked.optionsJson, { staff: false, backups: false, configuration: false })),
            },
          }, tx);
        }
        return next;
      });
      await runStep(fence);
      return view(await runByPublicId(runId), principal);
    },

    /** D9.6: abandon a paused or failed run. Releases the gate; maintenance stays on; the partial report is kept. */
    async abandon(principalIn: SessionPrincipal | null, input: { runId: string; confirmationHost: string }) {
      const principal = requireAdmin(principalIn);
      await highRiskRate(principal, "abandon");
      if (input.confirmationHost.trim().toLowerCase() !== hostOf(deps.config.canonicalOrigin)) {
        throw refuse("VALIDATION", "CONFIRMATION_MISMATCH");
      }
      await db.transaction(async (tx) => {
        const stepUpAt = await strongActor(tx, principal);
        requireStepUp(stepUpAt, null);
        const [locked] = await tx.select().from(factoryResetRuns).where(eq(factoryResetRuns.publicId, input.runId)).for("update");
        if (!locked) throw refuse("NOT_FOUND", "RUN_NOT_FOUND");
        const t = now();
        const live = locked.leaseExpiresAt !== null && locked.leaseExpiresAt.getTime() > t.getTime();
        const paused = locked.state === "running" && !live;
        if (locked.startedAt === null || !(paused || locked.state === "failed")) {
          throw refuse("CONFLICT", locked.state === "running" ? "LEASE_HELD" : "INVALID_STATE");
        }
        await tx.update(factoryResetRuns).set({
          state: "abandoned", abandonedBy: "administrator", activeSlot: null, finishedAt: t, leaseExpiresAt: null,
          leaseOwner: null, fencingToken: locked.fencingToken + 1, version: locked.version + 1, updatedAt: t,
        }).where(eq(factoryResetRuns.id, locked.id));
        await recordChunkedCountAudit(audit, {
          category: "admin", eventName: "platform.factory_reset.abandoned", action: "transition", outcome: "completed",
          severity: "WARN", ...(locked.lastReasonCode ? { reasonCode: locked.lastReasonCode } : {}),
          actor: { userId: principal.userId, role: principal.role },
          resource: { type: "factory_reset_run", publicId: locked.publicId }, correlationId: locked.correlationId ?? undefined,
          attributes: {
            stage: locked.stage ?? "revoke_sessions", ...(locked.lastReasonCode ? { reason_code: locked.lastReasonCode } : {}),
            // L-25af: the same closed outcome the run view reports once the run is abandoned.
            backups_outcome: backupsOutcomeNow(locked, "abandoned"),
          },
        }, parseProgress(locked.countsJson).removed, tx);
      });
      return view(await runByPublicId(input.runId), principal);
    },

    /** Exposed for tests and the later runner: resume a pending evidence step. */
    resumeEvidence: runEvidence,
  };
}

export type FactoryResetService = ReturnType<typeof createFactoryResetService>;
