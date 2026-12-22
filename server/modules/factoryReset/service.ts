/**
 * Increment 25 (D1–D4, D8.3, B2–B4, B6, B10.1): readiness, current, report, preview, confirm, cancel and the evidence
 * step. Checkpoint-1 scope: no stage deletes anything; `start`, `continue` and `abandon` are not mounted yet.
 */
import { and, eq, lte, sql } from "drizzle-orm";
import type { ModuleDeps } from "../../container.js";
import { DomainError, forbidden } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import type { DbOrTx, SessionPrincipal, Tx } from "../../core/types.js";
import { CATEGORY_LABELS, type Category } from "./categories.js";
import { rowHoldsGate } from "./gate.js";
import {
  PRECONDITIONS, checkPreconditions, enabledSiemDestinations, lastVerifiedBackupAt, noticeRecipients,
  reconcileStaleBackups, recentChannelChanges, rows, siemDestinationNames, takeInventory, type CountLine,
} from "./inventory.js";
import { MANIFEST_VERSION } from "./manifest.js";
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
  notices: { cancelled?: Record<string, MailOutcome> };
}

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
  WINDOW_CLOSED: "The waiting period has ended; the reset can no longer be cancelled.",
  RUN_EXPIRED: "The reset was not started in time and has expired.",
  RUN_NOT_FOUND: "That reset was not found.",
  INVALID_STATE: "That action is not available in the reset's current state.",
  MANIFEST_CHANGED: "The portal was upgraded since this reset was confirmed. Start again with a new preview.",
});

const refuse = (code: DomainError["code"], reason: string) => new DomainError(code, reason, REASON_TEXT[reason] ?? "The request was refused.");

const parseJson = <T>(text: string, fallback: T): T => { try { return JSON.parse(text) as T; } catch { return fallback; } };

const acknowledgementsInput = (acks: Partial<Record<Acknowledgement, true>>): Acknowledgement[] =>
  ACKNOWLEDGEMENTS.filter((key) => acks[key] === true);

function hostOf(origin: string): string {
  return new URL(origin).host.toLowerCase();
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
   * L-D / B10.1: a `scheduled` run past its deadline is already not held (pure time); this records it. Also expires a
   * run whose evidence is still pending 60 minutes after confirm (B2.6) — the same deadline, written at confirm.
   */
  async function expireOverdue(tx: Tx): Promise<void> {
    const t = now();
    const overdue = await tx.select().from(factoryResetRuns).where(and(
      eq(factoryResetRuns.activeSlot, 1), eq(factoryResetRuns.state, "scheduled"), lte(factoryResetRuns.startDeadline, t),
    )).for("update");
    for (const run of overdue) {
      await tx.update(factoryResetRuns).set({
        state: "expired", activeSlot: null, finishedAt: t, lastReasonCode: "RUN_EXPIRED", version: run.version + 1, updatedAt: t,
      }).where(and(eq(factoryResetRuns.id, run.id), eq(factoryResetRuns.version, run.version)));
      await audit({
        category: "system", eventName: "platform.factory_reset.expired", action: "transition", outcome: "completed",
        reasonCode: "RUN_EXPIRED", actor: { role: "system" }, resource: { type: "factory_reset_run", publicId: run.publicId },
        correlationId: run.correlationId ?? undefined, attributes: { reason_code: "RUN_EXPIRED" },
      }, tx);
    }
  }

  async function expireOverdueNow(): Promise<void> {
    const t = now();
    const [overdue] = await db.select({ id: factoryResetRuns.id }).from(factoryResetRuns).where(and(
      eq(factoryResetRuns.activeSlot, 1), eq(factoryResetRuns.state, "scheduled"), lte(factoryResetRuns.startDeadline, t),
    )).limit(1);
    if (overdue) await db.transaction(expireOverdue);
  }

  /* ------------------------------------------------------------------------------------------------ views */

  async function view(run: RunRow, principal: SessionPrincipal) {
    const evidence = parseJson<Evidence>(run.evidenceJson, {
      actorPublicId: "", mailRoute: false, mail: {}, siem: null, checkpoint: null, confirmedSeq: null, requiredAcknowledgements: [], notices: {},
    });
    const names = await siemDestinationNames(db);
    const mailOutcomes = Object.entries(evidence.mail);
    const t = now();
    const held = rowHoldsGate(run, t);
    const state: FactoryResetRunState = run.state === "scheduled" && !held ? "expired" : run.state;
    const evidenceState = run.evidenceState;
    const plainStatus = state === "scheduled"
      ? (evidenceState === "pending" ? plain.scheduledPending : plain.scheduled)
      : state === "cancelled" ? plain.cancelled
        : state === "expired" ? plain.expired
          : state === "failed" && run.startedAt === null ? `${plain.failedBeforeStart} ${REASON_TEXT[run.lastReasonCode ?? ""] ?? ""}`.trim()
            : REASON_TEXT[run.lastReasonCode ?? ""] ?? "";
    const counts = parseJson<Record<string, number>>(run.countsJson, {});
    const removed: CountLine[] = Object.entries(counts).filter(([key]) => key.startsWith("removed_"))
      .map(([key, count]) => {
        const category = key.slice("removed_".length) as Category;
        return { category, label: CATEGORY_LABELS[category], count };
      });
    const inWindow = state === "scheduled" && evidenceState !== "pending" && t.getTime() < run.windowEndsAt.getTime();
    const actor = await rows<{ publicId: string }>(db, sql`SELECT public_id AS publicId FROM users WHERE id = ${run.actorUserId}`);
    return {
      runId: run.publicId,
      state,
      stage: run.stage,
      stageIndex: run.stageIndex,
      stageCount: FACTORY_RESET_STAGES.length,
      options: parseJson<ResetOptions>(run.optionsJson, { staff: false, backups: false, configuration: false }),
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
      notRemoved: [] as (CountLine & { reason: "invalid_key" | "object_missing" | "still_referenced" | "held" })[],
      evidence: {
        state: evidenceState as FactoryResetEvidenceState,
        mail: {
          recipients: mailOutcomes.length,
          sent: mailOutcomes.filter(([, o]) => o === "accepted").length,
          failed: mailOutcomes.filter(([, o]) => o !== "accepted").length,
          otherThanActor: mailOutcomes.filter(([id, o]) => o === "accepted" && id !== evidence.actorPublicId).length,
        },
        siem: (evidence.siem ?? []).map((d) => ({ destinationName: names.get(d.publicId) ?? "Removed destination", status: d.status })),
      },
      spool: [] as { destinationName: string; state: "spooled" | "spool_full" | "disabled" | "failing" }[],
      lastReasonCode: run.lastReasonCode,
      plainStatus,
      can: { cancel: inWindow, start: false, continue: false, abandon: false },
      abandonedBy: run.abandonedBy,
      external: [] as { label: string; count: number | null }[],
      notices: [] as string[],
    };
  }

  async function runByPublicId(runId: string): Promise<RunRow> {
    const [run] = await db.select().from(factoryResetRuns).where(eq(factoryResetRuns.publicId, runId)).limit(1);
    if (!run) throw refuse("NOT_FOUND", "RUN_NOT_FOUND");
    return run;
  }

  /* ------------------------------------------------------------------------------------- evidence (D8.3, B2–B4) */

  async function saveEvidence(runId: number, evidence: Evidence): Promise<void> {
    await db.update(factoryResetRuns).set({ evidenceJson: JSON.stringify(evidence), updatedAt: now() })
      .where(and(eq(factoryResetRuns.id, runId), eq(factoryResetRuns.evidenceState, "pending")));
  }

  async function failBeforeStart(run: RunRow, reasonCode: string): Promise<void> {
    await db.transaction(async (tx) => {
      const [locked] = await tx.select().from(factoryResetRuns).where(eq(factoryResetRuns.id, run.id)).for("update");
      if (!locked || locked.state !== "scheduled" || locked.evidenceState !== "pending") return;
      const t = now();
      await tx.update(factoryResetRuns).set({
        state: "failed", activeSlot: null, evidenceState: "failed", finishedAt: t, lastReasonCode: reasonCode,
        version: locked.version + 1, updatedAt: t,
      }).where(eq(factoryResetRuns.id, run.id));
      await audit({
        category: "admin", eventName: "platform.factory_reset.refused", action: "transition", outcome: "failed",
        severity: "WARN", reasonCode, actor: { role: "system" }, resource: { type: "factory_reset_run", publicId: run.publicId },
        correlationId: run.correlationId ?? undefined,
        attributes: { reason_code: reasonCode, ...optionAttributes(parseJson(run.optionsJson, { staff: false, backups: false, configuration: false })) },
      }, tx);
    });
  }

  /** B3: seal until the confirmed event is in the chain (bounded), then write a signed checkpoint. */
  async function sealConfirmedEvent(eventId: string): Promise<{ seq: number } | null> {
    const center = deps.services.auditCenter;
    const deadline = Date.now() + SEAL_BOUND_MS;
    for (;;) {
      const read = await center.readSealedEventsByIds([eventId]);
      const sealed = read.events.find((e) => e.event_id === eventId);
      if (sealed && read.unsealedEventIds.length === 0) return { seq: Number(sealed.chain_seq) };
      if (Date.now() >= deadline) return null;
      await center.sealPending();
    }
  }

  function noticeText(kind: "confirmed" | "cancelled") {
    const host = hostOf(deps.config.canonicalOrigin);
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

  async function sendNotices(recipients: { id: number; publicId: string }[], kind: "confirmed" | "cancelled",
    done: Record<string, MailOutcome>, record: (results: Record<string, MailOutcome>) => Promise<void>): Promise<Record<string, MailOutcome>> {
    const results = { ...done };
    const message = noticeText(kind);
    const html = `<p>${escapeHtml(message.text).replace(/\n\n/gu, "</p><p>").replace(/\n/gu, "<br>")}</p>`;
    const started = Date.now();
    for (const recipient of recipients) {
      if (results[recipient.publicId] !== undefined) continue; // B2.3: resume without re-sending
      const remaining = MAIL_TOTAL_MS - (Date.now() - started);
      if (remaining <= 0) { results[recipient.publicId] = "unknown"; continue; }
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
    const run = await runByPublicId(runPublicId);
    if (run.state !== "scheduled" || run.evidenceState !== "pending") return;
    if (!rowHoldsGate(run, now())) return; // overdue: the lazy expiry records it
    const evidence = parseJson<Evidence | null>(run.evidenceJson, null);
    if (!evidence || !run.confirmedEventId) { await failBeforeStart(run, "AUDIT_SEAL_INCOMPLETE"); return; }
    // B3: seal, then checkpoint.
    if (evidence.confirmedSeq === null) {
      const sealed = await sealConfirmedEvent(run.confirmedEventId).catch(() => null);
      if (!sealed) { await failBeforeStart(run, "AUDIT_SEAL_INCOMPLETE"); return; }
      evidence.confirmedSeq = sealed.seq;
      await saveEvidence(run.id, evidence);
    }
    if (evidence.checkpoint === null) {
      const checkpoint = await deps.services.auditCenter.createSystemCheckpoint("factory_reset").catch(() => null);
      if (!checkpoint) { await failBeforeStart(run, "AUDIT_SEAL_INCOMPLETE"); return; }
      evidence.checkpoint = { publicId: checkpoint.publicId, seq: checkpoint.seq };
      await saveEvidence(run.id, evidence);
    }
    // Direct mail to every administrator with a verified address.
    const recipients = await noticeRecipients(db);
    evidence.mailRoute = await deps.services.jobAdmin.hasSecurityMailRoute();
    if (evidence.mailRoute) {
      evidence.mail = await sendNotices(recipients, "confirmed", evidence.mail, async (mail) => {
        evidence.mail = mail;
        await saveEvidence(run.id, evidence);
      });
    }
    // SIEM: one transmission per enabled destination.
    const destinations = await enabledSiemDestinations(db);
    if (evidence.siem === null) {
      evidence.siem = destinations.length === 0 ? [] : await deps.services.siem.transmitNow({
        eventIds: [run.confirmedEventId], timeoutMs: SIEM_TIMEOUT_MS,
      }).catch(() => destinations.map((d) => ({ publicId: d.publicId, status: "failed" as const, reasonCode: "TRANSMIT_FAILED" })));
      await saveEvidence(run.id, evidence);
    }
    // B4: independence.
    const siemDelivered = evidence.siem.filter((d) => d.status === "delivered").length;
    const otherMail = Object.entries(evidence.mail).filter(([id, o]) => o === "accepted" && id !== evidence.actorPublicId).length;
    const othersWithAddress = recipients.filter((r) => r.publicId !== evidence.actorPublicId).length;
    const independent = siemDelivered > 0 || otherMail > 0;
    const noChannel = destinations.length === 0 && (othersWithAddress === 0 || !evidence.mailRoute);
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
      await audit({
        category: "system", eventName: "platform.factory_reset.evidence_sent", action: "notify", outcome: "failed",
        severity: "WARN", reasonCode: outcome, actor: { role: "system" }, resource: { type: "factory_reset_run", publicId: run.publicId },
        correlationId: run.correlationId ?? undefined, safeCounts,
      });
      await failBeforeStart(run, outcome);
      return;
    }
    await db.transaction(async (tx) => {
      const [locked] = await tx.select().from(factoryResetRuns).where(eq(factoryResetRuns.id, run.id)).for("update");
      if (!locked || locked.state !== "scheduled" || locked.evidenceState !== "pending") return;
      const t = now();
      if (!rowHoldsGate(locked, t)) return;
      // B2.6 / B10.1: the window is measured from the evidence.
      await tx.update(factoryResetRuns).set({
        evidenceState: outcome, evidenceCompletedAt: t, evidenceJson: JSON.stringify(evidence),
        windowEndsAt: new Date(t.getTime() + CANCEL_WINDOW_MINUTES * MIN),
        startDeadline: new Date(t.getTime() + (CANCEL_WINDOW_MINUTES + START_WINDOW_MINUTES) * MIN),
        version: locked.version + 1, updatedAt: t,
      }).where(eq(factoryResetRuns.id, run.id));
      await audit({
        category: "system", eventName: "platform.factory_reset.evidence_sent", action: "notify", outcome: "completed",
        reasonCode: outcome === "sent" ? "EVIDENCE_SENT" : "NO_OFF_BOX_EVIDENCE_ACKNOWLEDGED", actor: { role: "system" },
        resource: { type: "factory_reset_run", publicId: run.publicId }, correlationId: run.correlationId ?? undefined,
        safeCounts, ...(siemDelivered > 0 ? { attributes: { evidence_channel: "siem" } } : otherMail > 0 ? { attributes: { evidence_channel: "mail" } } : {}),
      }, tx);
    });
  }

  /* ---------------------------------------------------------------------------------------------- procedures */

  async function readinessChecks(options: ResetOptions) {
    await expireOverdueNow();
    const open = await openRunRow(db);
    const facts = await checkPreconditions(deps, db, options, now(), open !== null && rowHoldsGate(open, now()));
    return { facts, open };
  }

  return {
    /** Read-only: any full administrator (K3). No counts of personal data. */
    async readiness(principalIn: SessionPrincipal | null) {
      const principal = requireAdmin(principalIn);
      const { facts, open } = await readinessChecks({ staff: false, backups: false, configuration: false });
      return {
        checks: PRECONDITIONS.map(([code, reason]) => ({
          code, ok: !facts.failed.has(code),
          plainReason: code === "BACKUP_RUNNING" && facts.staleBackups > 0
            ? `${reason} ${facts.staleBackups} backup record(s) look abandoned and will be marked as unknown when you confirm.`
            : reason,
        })),
        canPreview: facts.failed.size === 0,
        openRun: open && rowHoldsGate(open, now()) ? await view(open, principal) : null,
      };
    },

    /** Read-only: any full administrator. Records an overdue expiry and resumes a pending evidence step (B2.3). */
    async current(principalIn: SessionPrincipal | null) {
      const principal = requireAdmin(principalIn);
      await expireOverdueNow();
      let open = await openRunRow(db);
      if (open && open.state === "scheduled" && open.evidenceState === "pending") {
        await runEvidence(open.publicId);
        open = await openRunRow(db);
      }
      return open ? view(open, principal) : null;
    },

    async report(principalIn: SessionPrincipal | null, runId: string) {
      const principal = requireAdmin(principalIn);
      await db.transaction((tx) => strongActor(tx, principal));
      return view(await runByPublicId(runId), principal);
    },

    async preview(principalIn: SessionPrincipal | null, options: ResetOptions) {
      const principal = requireAdmin(principalIn);
      const rate = await deps.rateLimiter.consume("auth_high_risk", `factory-reset:preview:${principal.userId}`);
      if (!rate.allowed) {
        throw new DomainError("RATE_LIMITED", "RATE_LIMITED", "Too many requests. Please wait a moment and try again.", { retryAfterSeconds: rate.retryAfterSeconds });
      }
      return db.transaction(async (tx) => {
        await strongActor(tx, principal);
        await expireOverdue(tx);
        const t = now();
        const open = await openRunRow(tx);
        const facts = await checkPreconditions(deps, tx, options, t, open !== null && rowHoldsGate(open, t));
        if (facts.failed.size > 0) {
          const code = PRECONDITIONS.find(([c]) => facts.failed.has(c))![0];
          throw new DomainError("CONFLICT", code, PRECONDITIONS.find(([c]) => c === code)![1], { failed: [...facts.failed] });
        }
        const inventory = await takeInventory(tx, options);
        const recipients = await noticeRecipients(tx);
        const destinations = await enabledSiemDestinations(tx);
        const mailRoute = await deps.services.jobAdmin.hasSecurityMailRoute();
        const otherRecipients = mailRoute ? recipients.filter((r) => r.id !== principal.userId).length : 0;
        const offBoxEvidence = destinations.length > 0 || otherRecipients > 0;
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
        await audit({
          category: "admin", eventName: "platform.factory_reset.previewed", action: "read", outcome: "completed",
          actor: { userId: principal.userId, role: principal.role }, attributes: optionAttributes(options), safeCounts: inventory.counts,
        }, tx);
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
          },
          lastVerifiedBackupAt: lastVerified?.toISOString() ?? null,
          backupRecommendation: "Take and verify a backup before you confirm. A reset cannot be undone.",
          requiredAcknowledgements: required,
          confirmationHost: hostOf(deps.config.canonicalOrigin),
          cancelWindowMinutes: CANCEL_WINDOW_MINUTES as 10,
          previewToken,
          expiresAt: expiresAt.toISOString(),
        };
      });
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
      if (input.confirmationHost.trim().toLowerCase() !== hostOf(deps.config.canonicalOrigin)) {
        throw refuse("VALIDATION", "CONFIRMATION_MISMATCH");
      }
      const given = acknowledgementsInput(input.acknowledgements);
      if (payload.requiredAcknowledgements.some((ack) => !given.includes(ack))) throw refuse("VALIDATION", "ACKNOWLEDGEMENT_REQUIRED");
      const publicId = ulid(t0.getTime());
      const correlationId = `factory-reset:${publicId}`;
      try {
        await db.transaction(async (tx) => {
          const stepUpAt = await strongActor(tx, principal);
          requireStepUp(stepUpAt, new Date(payload.issuedAt));
          await expireOverdue(tx);
          const t = now();
          const open = await lockOpenRunRow(tx);
          const facts = await checkPreconditions(deps, tx, payload.options, t, open !== null && rowHoldsGate(open, t), tx);
          if (facts.failed.size > 0) {
            const code = PRECONDITIONS.find(([c]) => facts.failed.has(c))![0];
            throw new DomainError("CONFLICT", code, PRECONDITIONS.find(([c]) => c === code)![1], { failed: [...facts.failed] });
          }
          const staleReconciled = await reconcileStaleBackups(tx, t);
          const inventory = await takeInventory(tx, payload.options);
          if (inventory.fingerprint !== payload.fingerprint) throw refuse("CONFLICT", "PREVIEW_STALE");
          const actor = await rows<{ publicId: string }>(tx, sql`SELECT public_id AS publicId FROM users WHERE id = ${principal.userId}`);
          const evidence: Evidence = {
            actorPublicId: actor[0]?.publicId ?? principal.userPublicId, mailRoute: false, mail: {}, siem: null, checkpoint: null,
            confirmedSeq: null, requiredAcknowledgements: payload.requiredAcknowledgements, notices: {},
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
            resource: { type: "factory_reset_run", publicId }, correlationId, attributes: optionAttributes(payload.options),
            ...(staleReconciled > 0 ? { safeCounts: { stale_backups_reconciled: staleReconciled } } : {}),
          }, tx);
          const [event] = await rows<{ eventId: string }>(tx, sql`SELECT event_id AS eventId FROM audit_events
            WHERE event_name = 'platform.factory_reset.confirmed' AND resource_public_id = ${publicId} ORDER BY id DESC LIMIT 1`);
          if (!event) throw new Error("FACTORY_RESET_CONFIRMED_EVENT_MISSING");
          await tx.update(factoryResetRuns).set({ confirmedEventId: event.eventId }).where(eq(factoryResetRuns.publicId, publicId));
        });
      } catch (error) {
        // Single use: a second confirm with the same token hits the unique index; one open run: the active slot.
        if (error instanceof Error && /ER_DUP_ENTRY|Duplicate entry/u.test(`${error.message} ${String((error as { cause?: unknown }).cause ?? "")}`)) {
          throw /active_slot/u.test(`${error.message} ${String((error as { cause?: unknown }).cause ?? "")}`)
            ? refuse("CONFLICT", "RESET_ALREADY_OPEN") : refuse("CONFLICT", "PREVIEW_STALE");
        }
        throw error;
      }
      await runEvidence(publicId);
      return view(await runByPublicId(publicId), principal);
    },

    async cancel(principalIn: SessionPrincipal | null, runId: string) {
      const principal = requireAdmin(principalIn);
      const run = await db.transaction(async (tx) => {
        const stepUpAt = await strongActor(tx, principal);
        requireStepUp(stepUpAt, null);
        await expireOverdue(tx);
        const [locked] = await tx.select().from(factoryResetRuns).where(eq(factoryResetRuns.publicId, runId)).for("update");
        if (!locked) throw refuse("NOT_FOUND", "RUN_NOT_FOUND");
        if (locked.state === "expired") throw refuse("CONFLICT", "RUN_EXPIRED");
        if (locked.state !== "scheduled" || locked.startedAt !== null) throw refuse("CONFLICT", "INVALID_STATE");
        const t = now();
        // The window is open while evidence is pending and for 10 minutes after it completes.
        if (locked.evidenceState !== "pending" && t.getTime() >= locked.windowEndsAt.getTime()) throw refuse("CONFLICT", "WINDOW_CLOSED");
        await tx.update(factoryResetRuns).set({
          state: "cancelled", activeSlot: null, finishedAt: t, lastReasonCode: null, version: locked.version + 1, updatedAt: t,
        }).where(eq(factoryResetRuns.id, locked.id));
        await audit({
          category: "admin", eventName: "platform.factory_reset.cancelled", action: "transition", outcome: "completed",
          actor: { userId: principal.userId, role: principal.role }, resource: { type: "factory_reset_run", publicId: locked.publicId },
          correlationId: locked.correlationId ?? undefined,
          attributes: optionAttributes(parseJson(locked.optionsJson, { staff: false, backups: false, configuration: false })),
        }, tx);
        return locked;
      });
      // D4.3: the same direct notices as at confirm.
      const evidence = parseJson<Evidence | null>(run.evidenceJson, null);
      if (evidence && await deps.services.jobAdmin.hasSecurityMailRoute()) {
        const cancelled = await sendNotices(await noticeRecipients(db), "cancelled", {}, async () => undefined);
        evidence.notices = { cancelled };
        await db.update(factoryResetRuns).set({ evidenceJson: JSON.stringify(evidence), updatedAt: now() })
          .where(eq(factoryResetRuns.id, run.id));
      }
      return view(await runByPublicId(runId), principal);
    },

    /** Exposed for tests and the later runner: resume a pending evidence step. */
    resumeEvidence: runEvidence,
  };
}

export type FactoryResetService = ReturnType<typeof createFactoryResetService>;
