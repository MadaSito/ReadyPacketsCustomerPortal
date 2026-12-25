/**
 * Increment 25, D3 (lead's ruling): the expiry transition is recorded once, by whoever sees it first (the housekeeping
 * sweep or a read), with one audit record and one expired notice; an expired run cannot be started or cancelled.
 * Also D9 (WINDOW_OPEN carries windowEndsAt) and readiness.lastRun.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { engineFor } from "../../server/modules/jobs/queue.js";
import { MANIFEST_VERSION } from "../../server/modules/factoryReset/manifest.js";
import { FACTORY_RESET_STAGES, factoryResetRuns } from "../../server/modules/factoryReset/schema.js";
import { FACTORY_RESET_EXPIRY_SWEEP_JOB, FACTORY_RESET_EXPIRY_SWEEP_SCHEDULE } from "../../server/modules/factoryReset/index.js";
import { startRuntimeTasks } from "../../server/runtime.js";
import {
  HOST, bootstrapAdmin, Browser, createSystem, nextTotpStep, stepUp, totpCode, type ReadyAdmin, type System,
} from "./harness.js";

let sys: System;
let admin: ReadyAdmin;

type Preview = { previewToken: string; requiredAcknowledgements: string[] };
type Run = { runId: string; state: string; lastReasonCode: string | null; windowEndsAt: string; startDeadline: string };
const NO_OPTIONS = { staff: false, backups: false, configuration: false };
/** The start deadline is 60 minutes after the 10-minute cancel window. */
const PAST_DEADLINE_MS = 71 * 60_000;
const EXPIRED_SUBJECT = `Factory reset expired on ${HOST}`;

async function freshStepUp() {
  Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret));
}

async function signInAgain(): Promise<void> {
  const browser = sys.browser();
  Browser.ok(await browser.mutate("identity.signIn", { email: admin.email, password: admin.password }));
  nextTotpStep(sys.clock);
  Browser.ok(await browser.mutate("assurance.challenge", { method: "totp", code: totpCode(admin.secret, sys.clock) }));
  admin = { ...admin, browser };
}

async function confirmFresh(): Promise<Run> {
  await freshStepUp();
  const p = Browser.ok(await admin.browser.mutate<Preview>("factoryReset.preview", { options: NO_OPTIONS }));
  await freshStepUp();
  const acknowledgements = Object.fromEntries(p.requiredAcknowledgements.map((key) => [key, true]));
  return Browser.ok(await admin.browser.mutate<Run>("factoryReset.confirm", { previewToken: p.previewToken, confirmationHost: HOST, acknowledgements }));
}

let sends: { mock: { calls: unknown[][] }; mockRejectedValueOnce(error: Error): unknown };
const expiredSends = () => sends.mock.calls.filter((args) => (args[0] as { subject: string }).subject === EXPIRED_SUBJECT).length;
const expiredAudits = async () => (await sys.audit({ eventName: "platform.factory_reset.expired" })).length;
const rowOf = async (runId: string) => (await sys.t.db.select().from(factoryResetRuns).where(eq(factoryResetRuns.publicId, runId)))[0]!;

const notice = (row: { evidenceJson: string }) => (JSON.parse(row.evidenceJson) as { notices: { expired?: unknown } }).notices.expired;
let inserted = 0;

/** A finished run row as a stopped process would leave it (no active slot), finished `agoMs` before now. */
async function insertFinished(state: "expired" | "cancelled" | "abandoned" | "failed", notices: Record<string, unknown>, agoMs = 0,
  extra: Partial<typeof factoryResetRuns.$inferInsert> = {}): Promise<string> {
  inserted += 1;
  const t = new Date(sys.clock.now().getTime() - agoMs);
  const publicId = `01JZZZZZZZZZZZZZZZZZZZZZ${String(inserted).padStart(2, "0")}`;
  const evidence = { actorPublicId: admin.publicId, mailRoute: true, mail: {}, siem: [], checkpoint: null, confirmedSeq: null,
    requiredAcknowledgements: [], notices };
  await sys.t.db.insert(factoryResetRuns).values({
    publicId, state, optionsJson: JSON.stringify(NO_OPTIONS), fingerprint: "0".repeat(64),
    previewTokenHash: String(inserted).padStart(64, "e"), actorUserId: 1, actorSessionId: "01JZZZZZZZZZZZZZZZZZZZZZZX",
    acknowledgementsJson: "[]", confirmedAt: new Date(t.getTime() - 80 * 60_000), windowEndsAt: new Date(t.getTime() - 70 * 60_000),
    startDeadline: new Date(t.getTime() - 10 * 60_000), countsJson: "{}", notRemovedJson: "{}", evidenceState: "sent",
    evidenceJson: JSON.stringify(evidence), manifestVersion: MANIFEST_VERSION, activeSlot: null, finishedAt: t,
    lastReasonCode: state === "expired" ? "RUN_EXPIRED" : null, ...extra,
  });
  return publicId;
}

beforeAll(async () => {
  sys = await createSystem();
  admin = await bootstrapAdmin(sys, "zeus.greene@example.test");
  const jobs = sys.container.services.jobAdmin;
  vi.spyOn(jobs, "hasSecurityMailRoute").mockResolvedValue(true);
  sends = vi.spyOn(jobs, "sendSecurityNoticeNow").mockResolvedValue("accepted");
  await freshStepUp();
  Browser.ok(await admin.browser.mutate("jobs.admin.setMaintenance", { active: true, expectedActive: false }));
  await sys.drainJobs();
  const current = Browser.ok(await admin.browser.query<{ version: number }>("jobs.admin.customerMaintenance"));
  Browser.ok(await admin.browser.mutate("jobs.admin.setCustomerMaintenance", {
    enabled: true, message: "Planned maintenance.", startsAt: null, endsAt: null, expectedVersion: current.version,
  }));
}, 180_000);
afterAll(async () => { vi.restoreAllMocks(); await sys?.close(); });

describe("factory reset expiry (D3), WINDOW_OPEN details (D9) and readiness.lastRun", () => {
  it("D9: start inside the cancel window is refused with windowEndsAt as ISO in the details", async () => {
    const run = await confirmFresh();
    // D5: only the actor's own mail was delivered (one administrator, no SIEM): delivered, not counted as independent.
    const view = Browser.ok(await admin.browser.query<{ evidence: { summary: string; notCounted: { mail: number; siem: number } } }>(
      "factoryReset.current"));
    expect(view.evidence.summary).toBe("delivered_not_counted");
    expect(view.evidence.notCounted).toEqual({ mail: 0, siem: 0 });
    await freshStepUp();
    const refused = await admin.browser.mutate("factoryReset.start", { runId: run.runId });
    expect(refused.error?.safe.reasonCode).toBe("WINDOW_OPEN");
    const details = (refused.error?.safe as { details?: { windowEndsAt?: string } }).details;
    expect(details?.windowEndsAt).toBe(run.windowEndsAt);
    expect(new Date(details!.windowEndsAt!).toISOString()).toBe(details!.windowEndsAt);
    await freshStepUp();
    Browser.ok(await admin.browser.mutate("factoryReset.cancel", { runId: run.runId }));
  });

  it("the housekeeping sweep expires an overdue run with one audit record and one notice; a second sweep does nothing", async () => {
    const run = await confirmFresh();
    const auditsBefore = await expiredAudits();
    const sendsBefore = expiredSends();
    const service = sys.container.services.factoryReset.service;
    // Nothing overdue: the sweep is a no-op.
    expect(await service.sweepExpired()).toBe(0);
    sys.clock.advance(PAST_DEADLINE_MS);
    expect(await service.sweepExpired()).toBe(1);
    expect(await service.sweepExpired()).toBe(0);
    expect(await expiredAudits()).toBe(auditsBefore + 1);
    expect(expiredSends() - sendsBefore).toBe(1); // one verified administrator
    const row = await rowOf(run.runId);
    expect(row).toMatchObject({ state: "expired", activeSlot: null, lastReasonCode: "RUN_EXPIRED" });
    expect(typeof (JSON.parse(row.evidenceJson) as { notices: { expired: unknown } }).notices.expired).toBe("object");
    await signInAgain();
  });

  it("the sweep is registered as a 5-minute schedule of the routine supersedable type", async () => {
    expect(FACTORY_RESET_EXPIRY_SWEEP_JOB).toBe("platform.factory_reset.expiry_sweep");
    expect(FACTORY_RESET_EXPIRY_SWEEP_SCHEDULE).toBe("factory_reset.expiry.sweep");
    expect(engineFor(sys.container.services.jobs)!.schedules()).toContainEqual(
      { name: FACTORY_RESET_EXPIRY_SWEEP_SCHEDULE, type: FACTORY_RESET_EXPIRY_SWEEP_JOB, everyMs: 5 * 60_000 });
  });

  it("two concurrent readers record one expiry and send one notice; start and cancel afterwards are refused", async () => {
    const run = await confirmFresh();
    const auditsBefore = await expiredAudits();
    const sendsBefore = expiredSends();
    sys.clock.advance(PAST_DEADLINE_MS);
    await signInAgain();
    const [current, readiness] = await Promise.all([
      admin.browser.query<Run | null>("factoryReset.current"),
      admin.browser.query<{ lastRun: { runId: string; state: string; finishedAt: string } | null }>("factoryReset.readiness"),
    ]);
    Browser.ok(current);
    Browser.ok(readiness);
    expect(await expiredAudits()).toBe(auditsBefore + 1);
    expect(expiredSends() - sendsBefore).toBe(1);
    expect((await rowOf(run.runId)).state).toBe("expired");

    await freshStepUp();
    expect((await admin.browser.mutate("factoryReset.start", { runId: run.runId })).error?.safe.reasonCode).toBe("RUN_EXPIRED");
    await freshStepUp();
    expect((await admin.browser.mutate("factoryReset.cancel", { runId: run.runId })).error?.safe.reasonCode).toBe("RUN_EXPIRED");
    expect(await expiredAudits()).toBe(auditsBefore + 1);
    expect(expiredSends() - sendsBefore).toBe(1);

    // readiness.lastRun names the latest finished run (approved D3 field).
    const after = Browser.ok(await admin.browser.query<{ lastRun: { runId: string; state: string; finishedAt: string } | null }>(
      "factoryReset.readiness"));
    expect(after.lastRun).toMatchObject({ runId: run.runId, state: "expired" });
  });

  it("a mail failure never undoes the expiry", async () => {
    const run = await confirmFresh();
    const auditsBefore = await expiredAudits();
    sends.mockRejectedValueOnce(new Error("synthetic mail failure"));
    sys.clock.advance(PAST_DEADLINE_MS);
    expect(await sys.container.services.factoryReset.service.sweepExpired()).toBe(1);
    const row = await rowOf(run.runId);
    expect(row).toMatchObject({ state: "expired", activeSlot: null, lastReasonCode: "RUN_EXPIRED" });
    expect(await expiredAudits()).toBe(auditsBefore + 1);
    // The failed send is recorded as an unknown outcome for the one administrator; the notice is never retried.
    expect((JSON.parse(row.evidenceJson) as { notices: { expired: unknown } }).notices.expired).toEqual({ [admin.publicId]: "unknown" });
    expect(await sys.container.services.factoryReset.service.sweepExpired()).toBe(0);
    await signInAgain();
  });

  it("LD-25-3: the sweep sends a notice a stopped winner left due, exactly once; a claimed or older one is never re-sent", async () => {
    const service = sys.container.services.factoryReset.service;
    const due = await insertFinished("expired", { expired: "due" });
    const claimed = await insertFinished("expired", { expired: "claimed" });
    const old = await insertFinished("expired", { expired: "due" }, 25 * 3_600_000);
    const auditsBefore = await expiredAudits();
    const sendsBefore = expiredSends();
    expect(await service.sweepExpired()).toBe(0); // nothing newly overdue
    expect(expiredSends() - sendsBefore).toBe(1);
    expect(notice(await rowOf(due))).toEqual({ [admin.publicId]: "accepted" });
    expect(await service.sweepExpired()).toBe(0);
    expect(expiredSends() - sendsBefore).toBe(1);
    expect(notice(await rowOf(claimed))).toBe("claimed");
    expect(notice(await rowOf(old))).toBe("due"); // outside the 24-hour bound; the audit record is the notice
    expect(await expiredAudits()).toBe(auditsBefore); // the retry writes no second expiry record
    // A read does not retry it (only the sweep does).
    const read = await insertFinished("expired", { expired: "due" });
    Browser.ok(await admin.browser.query("factoryReset.current"));
    expect(notice(await rowOf(read))).toBe("due");
    await service.sweepExpired();
    expect(notice(await rowOf(read))).toEqual({ [admin.publicId]: "accepted" });
  });

  it("LD-25-4: a run that can run no further stage reports backups kept, never to_delete; an open one still to_delete", async () => {
    const backups = { staff: false, backups: true, configuration: false };
    const outcomeOf = async (runId: string) => Browser.ok(await admin.browser.query<{ effectiveOptions: { backups: string } }>(
      "factoryReset.report", { runId })).effectiveOptions.backups;
    await freshStepUp();
    for (const [state, extra] of [
      ["cancelled", {}], ["expired", {}],
      ["abandoned", { startedAt: sys.clock.now(), stageIndex: 0, abandonedBy: "administrator" as const }],
      ["failed", {}], // failed before it started: cannot be continued
    ] as const) {
      const runId = await insertFinished(state, {}, 0, { optionsJson: JSON.stringify(backups), ...extra });
      expect(await outcomeOf(runId), state).toBe("kept");
    }
    // An open run with the option still reports to_delete.
    const p = Browser.ok(await admin.browser.mutate<Preview>("factoryReset.preview", { options: backups }));
    await freshStepUp();
    const acknowledgements = Object.fromEntries(p.requiredAcknowledgements.map((key) => [key, true]));
    const open = Browser.ok(await admin.browser.mutate<Run>("factoryReset.confirm", { previewToken: p.previewToken, confirmationHost: HOST, acknowledgements }));
    expect(await outcomeOf(open.runId)).toBe("to_delete");
    await freshStepUp();
    Browser.ok(await admin.browser.mutate("factoryReset.cancel", { runId: open.runId }));
    expect(await outcomeOf(open.runId)).toBe("kept");
  });

  it("N-25z: a run that expired while its evidence was pending reports not_completed, never pending", async () => {
    const runId = await insertFinished("expired", {}, 0, { evidenceState: "pending" });
    await freshStepUp();
    const report = Browser.ok(await admin.browser.query<{ state: string; evidence: { summary: string } }>("factoryReset.report", { runId }));
    expect(report.state).toBe("expired");
    expect(report.evidence.summary).toBe("not_completed");
  });

  it("N-25ab: a start whose own transaction wins the expiry refuses RUN_EXPIRED and rolls it back; the next sweep records it once", async () => {
    const run = await confirmFresh();
    // Sign in and step up close to the deadline (each TOTP step moves the fake clock 31 s, and the step-up stays
    // fresh for 2 minutes), then stop one second before the start deadline: the read before the transaction finds
    // nothing overdue.
    const deadline = new Date(run.startDeadline).getTime();
    sys.clock.advance(deadline - sys.clock.now().getTime() - 90_000);
    await signInAgain();
    await freshStepUp();
    const remaining = deadline - sys.clock.now().getTime() - 1_000;
    expect(remaining).toBeGreaterThan(0);
    sys.clock.advance(remaining);
    const auditsBefore = await expiredAudits();
    const sendsBefore = expiredSends();
    // The deadline passes between that read (the expiry probe selects only the run id) and the start's own transaction.
    const originalSelect = sys.t.db.select.bind(sys.t.db);
    const originalTransaction = sys.t.db.transaction.bind(sys.t.db);
    let armed = false;
    let crossed = false;
    const selectSpy = vi.spyOn(sys.t.db, "select").mockImplementation(((fields?: Record<string, unknown>) => {
      if (fields && Object.keys(fields).length === 1 && fields.id === factoryResetRuns.id) armed = true;
      return originalSelect(fields as never);
    }) as typeof originalSelect);
    const transactionSpy = vi.spyOn(sys.t.db, "transaction").mockImplementation(((...args: Parameters<typeof originalTransaction>) => {
      if (armed && !crossed) { crossed = true; sys.clock.advance(2_000); }
      return originalTransaction(...args);
    }) as typeof originalTransaction);
    let refused;
    try {
      refused = await admin.browser.mutate("factoryReset.start", { runId: run.runId });
    } finally {
      selectSpy.mockRestore();
      transactionSpy.mockRestore();
    }
    expect(crossed).toBe(true);
    expect(refused.error?.safe.reasonCode).toBe("RUN_EXPIRED");
    // The refusal rolled the in-transaction expiry back: no record, no mail from that call.
    expect(await expiredAudits()).toBe(auditsBefore);
    expect(expiredSends()).toBe(sendsBefore);
    expect((await rowOf(run.runId)).state).toBe("scheduled");
    expect(await sys.container.services.factoryReset.service.sweepExpired()).toBe(1);
    expect(await expiredAudits()).toBe(auditsBefore + 1);
    expect(expiredSends() - sendsBefore).toBe(1);
  });

  it("readiness.lastRun is returned while the gate is held", async () => {
    const previous = (await sys.t.db.select().from(factoryResetRuns)).filter((r) => r.finishedAt !== null)
      .sort((a, b) => b.finishedAt!.getTime() - a.finishedAt!.getTime() || b.id - a.id)[0]!;
    const run = await confirmFresh();
    expect(await sys.container.services.factoryReset.gate.isHeld()).toBe(true);
    const readiness = Browser.ok(await admin.browser.query<{ lastRun: { runId: string; state: string } | null }>("factoryReset.readiness"));
    expect(readiness.lastRun).toMatchObject({ runId: previous.publicId, state: previous.state });
    await freshStepUp();
    Browser.ok(await admin.browser.mutate("factoryReset.cancel", { runId: run.runId }));
  });
});

describe("L-25af and N-25ag: effectiveOptions.backups after a run can no longer run", () => {
  const BACKUPS_ON = JSON.stringify({ staff: false, backups: true, configuration: false });
  const atBackups = (removedBackups: number): Partial<typeof factoryResetRuns.$inferInsert> => ({
    optionsJson: BACKUPS_ON, stage: "backups", stageIndex: FACTORY_RESET_STAGES.indexOf("backups"),
    startedAt: new Date(sys.clock.now().getTime() - 30 * 60_000),
    countsJson: JSON.stringify({ planned: {}, removed: removedBackups > 0 ? { removed_backups: removedBackups } : {} }),
  });
  type Report = { state: string; effectiveOptions: { backups: string } };
  const reportOf = async (runId: string) => {
    await freshStepUp();
    return Browser.ok(await admin.browser.query<Report>("factoryReset.report", { runId }));
  };

  it("L-25af: abandoned at the backups stage reads partly_deleted when archives were removed, kept when none were", async () => {
    const partly = await insertFinished("abandoned", {}, 0, atBackups(2));
    expect(await reportOf(partly)).toMatchObject({ state: "abandoned", effectiveOptions: { backups: "partly_deleted" } });
    const none = await insertFinished("abandoned", {}, 0, atBackups(0));
    expect(await reportOf(none)).toMatchObject({ state: "abandoned", effectiveOptions: { backups: "kept" } });
  });

  it("L-25af: the abandoned audit carries the same outcome (partly_deleted), and the run view agrees", async () => {
    const runId = await insertFinished("failed", {}, 0, { ...atBackups(3), activeSlot: 1, finishedAt: null, lastReasonCode: "BACKUP_DELETE_PARTIAL" });
    // While the failed run can still be continued, the backups are still to be deleted.
    expect((await reportOf(runId)).effectiveOptions.backups).toBe("to_delete");
    await freshStepUp();
    Browser.ok(await admin.browser.mutate("factoryReset.abandon", { runId, confirmationHost: HOST }));
    const audits = await sys.audit({ eventName: "platform.factory_reset.abandoned" });
    expect(audits.at(-1)!.attributes).toMatchObject({ stage: "backups", backups_outcome: "partly_deleted" });
    expect((await reportOf(runId)).effectiveOptions.backups).toBe("partly_deleted");
  });

  it("N-25ag: a stored scheduled row past its deadline reads expired and kept, never to_delete", async () => {
    // Not in the active slot, so no expiry transition rewrites it: the view's derived state alone decides.
    const runId = await insertFinished("expired", {}, 0, { state: "scheduled", optionsJson: BACKUPS_ON, finishedAt: null, lastReasonCode: null });
    expect((await rowOf(runId)).state).toBe("scheduled");
    expect(await reportOf(runId)).toMatchObject({ state: "expired", effectiveOptions: { backups: "kept" } });
  });

  it("L-25aq: unattended run expires while job maintenance is ON through the real start-up wiring, with one audit and one notice", async () => {
    const run = await confirmFresh();
    expect(await sys.container.services.factoryReset.gate.isHeld()).toBe(true);
    const auditsBefore = await expiredAudits();
    const sendsBefore = expiredSends();

    const shutdownTasks = await startRuntimeTasks(sys.container.services, "all", { factoryResetSweepIntervalMs: 25 });
    try {
      // Advance past the 60-minute start deadline without calling sweepExpired() or any factoryReset.* endpoint.
      sys.clock.advance(PAST_DEADLINE_MS);
      // Wait for the post-commit notice send and outcomes write, not only the expiry commit, so the row is not
      // read while evidenceJson.notices.expired is still "due" or "claimed" (N-25db).
      await vi.waitFor(async () => {
        const row = await rowOf(run.runId);
        expect(row.state).toBe("expired");
        expect(row.activeSlot).toBeNull();
        expect(notice(row)).not.toBeNull();
        expect(typeof notice(row)).toBe("object");
      }, { timeout: 5_000, interval: 20 });

      // Let several more ticks fire to confirm idempotency (notice sent once, audit written once).
      await new Promise((resolve) => setTimeout(resolve, 100));

      const row = await rowOf(run.runId);
      expect(row).toMatchObject({ state: "expired", activeSlot: null, lastReasonCode: "RUN_EXPIRED" });
      expect(await sys.container.services.factoryReset.gate.isHeld()).toBe(false);
      expect(await expiredAudits()).toBe(auditsBefore + 1);
      expect(expiredSends() - sendsBefore).toBe(1);
      expect(notice(row)).not.toBeNull();
      expect(typeof notice(row)).toBe("object");
    } finally {
      await Promise.all(shutdownTasks.map((task) => task()));
    }

    await signInAgain();
    // Confirm job maintenance remained ON throughout (the timer ran outside the draining job queue).
    const maint = Browser.ok(await admin.browser.query<{ active: boolean }>("jobs.admin.maintenance"));
    expect(maint.active).toBe(true);
  });
});

