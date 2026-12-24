/**
 * Increment 25, D3 (lead's ruling): the expiry transition is recorded once, by whoever sees it first (the housekeeping
 * sweep or a read), with one audit record and one expired notice; an expired run cannot be started or cancelled.
 * Also D9 (WINDOW_OPEN carries windowEndsAt) and readiness.lastRun.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { engineFor } from "../../server/modules/jobs/queue.js";
import { factoryResetRuns } from "../../server/modules/factoryReset/schema.js";
import { FACTORY_RESET_EXPIRY_SWEEP_JOB, FACTORY_RESET_EXPIRY_SWEEP_SCHEDULE } from "../../server/modules/factoryReset/index.js";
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
    sends.mockRejectedValueOnce(new Error("synthetic mail failure"));
    sys.clock.advance(PAST_DEADLINE_MS);
    expect(await sys.container.services.factoryReset.service.sweepExpired()).toBe(1);
    expect((await rowOf(run.runId)).state).toBe("expired");
    await signInAgain();
  });

  it("readiness.lastRun is returned while the gate is held", async () => {
    const previous = (await sys.t.db.select().from(factoryResetRuns)).filter((r) => r.finishedAt !== null)
      .sort((a, b) => b.finishedAt!.getTime() - a.finishedAt!.getTime())[0]!;
    const run = await confirmFresh();
    expect(await sys.container.services.factoryReset.gate.isHeld()).toBe(true);
    const readiness = Browser.ok(await admin.browser.query<{ lastRun: { runId: string; state: string } | null }>("factoryReset.readiness"));
    expect(readiness.lastRun).toMatchObject({ runId: previous.publicId, state: previous.state });
    await freshStepUp();
    Browser.ok(await admin.browser.mutate("factoryReset.cancel", { runId: run.runId }));
  });
});
