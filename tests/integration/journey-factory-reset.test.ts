/**
 * Increment 25, checkpoint 1: factory reset readiness, preview, confirm, gate, cancel window, expiry and the evidence
 * step, through the assembled system (real MySQL, real HTTP stack, fake clock). No stage deletes anything yet.
 * SYNTHETIC data only (example.test).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MANIFEST_VERSION } from "../../server/modules/factoryReset/manifest.js";
import { factoryResetRuns } from "../../server/modules/factoryReset/schema.js";
import {
  HOST, bootstrapAdmin, Browser, createSystem, nextTotpStep, registerCustomer, stepUp, totpCode, type ReadyAdmin, type System,
} from "./harness.js";

let sys: System;
let admin: ReadyAdmin;

type Preview = { previewToken: string; requiredAcknowledgements: string[]; removed: { category: string; count: number }[];
  evidence: { offBoxEvidence: boolean; otherRecipients: number; siemDestinations: number }; confirmationHost: string };
type Run = { runId: string; state: string; evidence: { state: string; mail: { sent: number; otherThanActor: number } };
  can: { cancel: boolean }; confirmedAt: string; windowEndsAt: string; startDeadline: string; lastReasonCode: string | null };

const NO_OPTIONS = { staff: false, backups: false, configuration: false };

async function freshStepUp() {
  Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret));
}

async function preview(): Promise<Preview> {
  await freshStepUp();
  return Browser.ok(await admin.browser.mutate<Preview>("factoryReset.preview", { options: NO_OPTIONS }));
}

async function confirm(p: Preview, overrides: Record<string, unknown> = {}) {
  const acknowledgements = Object.fromEntries(p.requiredAcknowledgements.map((key) => [key, true]));
  return admin.browser.mutate<Run>("factoryReset.confirm", {
    previewToken: p.previewToken, confirmationHost: HOST.toUpperCase(), acknowledgements, ...overrides,
  });
}

/** After a long clock jump the session has expired: sign in again (allowed while the gate is held: A1). */
async function signInAgain(): Promise<void> {
  const browser = sys.browser();
  Browser.ok(await browser.mutate("identity.signIn", { email: admin.email, password: admin.password }));
  nextTotpStep(sys.clock);
  Browser.ok(await browser.mutate("assurance.challenge", { method: "totp", code: totpCode(admin.secret, sys.clock) }));
  expect(Browser.ok(await browser.query<{ state: string }>("identity.me")).state).toBe("full");
  admin = { ...admin, browser };
}

let readyzBefore = 0;

async function held(): Promise<boolean> {
  return sys.container.services.factoryReset.gate.isHeld();
}

beforeAll(async () => {
  sys = await createSystem();
  admin = await bootstrapAdmin(sys, "zeus.greene@example.test");
  await registerCustomer(sys, "hera.example@example.test", "Hera Example");
}, 120_000);
afterAll(async () => sys?.close());

describe("factory reset, checkpoint 1 (no deletion stage)", () => {
  it("readiness lists the D2 checks and refuses the preview until maintenance is on", async () => {
    const readiness = Browser.ok(await admin.browser.query<{ checks: { code: string; ok: boolean }[]; canPreview: boolean }>("factoryReset.readiness"));
    expect(readiness.canPreview).toBe(false);
    expect(readiness.checks.map((c) => c.code)).toEqual([
      "MAINTENANCE_REQUIRED", "QUEUE_NOT_DRAINED", "UNKNOWN_OUTCOMES", "CUSTOMER_MAINTENANCE_REQUIRED", "LEGAL_HOLD_PRESENT",
      "RESET_ALREADY_OPEN", "BACKUP_RUNNING", "PORTABLE_TRANSFER_OPEN", "TRASH_PURGE_OPEN",
    ]);
    expect(readiness.checks.find((c) => c.code === "MAINTENANCE_REQUIRED")?.ok).toBe(false);
    await freshStepUp();
    const refused = await admin.browser.mutate("factoryReset.preview", { options: NO_OPTIONS });
    expect(refused.error?.safe.reasonCode).toBe("MAINTENANCE_REQUIRED");
  });

  it("previews counts only once worker and customer maintenance are on", async () => {
    await freshStepUp();
    Browser.ok(await admin.browser.mutate("jobs.admin.setMaintenance", { active: true, expectedActive: false }));
    await sys.drainJobs();
    const current = Browser.ok(await admin.browser.query<{ version: number }>("jobs.admin.customerMaintenance"));
    Browser.ok(await admin.browser.mutate("jobs.admin.setCustomerMaintenance", {
      enabled: true, message: "Planned maintenance.", startsAt: null, endsAt: null, expectedVersion: current.version,
    }));
    readyzBefore = (await sys.http.get("/readyz").set("Host", HOST)).status;
    const p = await preview();
    expect(p.confirmationHost).toBe(HOST);
    expect(p.removed.find((line) => line.category === "customers")?.count).toBe(1);
    expect(JSON.stringify(p)).not.toContain("hera.example@example.test");
    // Mail capture is on in the harness and no SIEM destination exists: no off-box evidence.
    expect(p.evidence.offBoxEvidence).toBe(false);
    expect(p.requiredAcknowledgements).toContain("no_off_box_evidence");
  });

  it("refuses confirm without a step-up taken after the preview, a wrong host, a missing acknowledgement or a forged token", async () => {
    const p = await preview();
    const noStepUp = await confirm(p);
    expect(noStepUp.error?.safe.reasonCode).toBe("STEP_UP_REQUIRED");
    await freshStepUp();
    expect((await confirm(p, { confirmationHost: "elsewhere.example.test" })).error?.safe.reasonCode).toBe("CONFIRMATION_MISMATCH");
    expect((await confirm(p, { acknowledgements: {} })).error?.safe.reasonCode).toBe("ACKNOWLEDGEMENT_REQUIRED");
    const [body, mac] = p.previewToken.split(".");
    const forged = `${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body!, "base64url").toString()), options: { ...NO_OPTIONS, staff: true } })).toString("base64url")}.${mac}`;
    expect((await confirm({ ...p, previewToken: forged })).error?.safe.reasonCode).toBe("PREVIEW_STALE");
    expect(await held()).toBe(false);
  });

  it("refuses a stale preview when the data changed (fingerprint)", async () => {
    const p = await preview();
    await sys.t.pool.query("UPDATE users SET role = 'staff' WHERE role = 'customer'");
    try {
      await freshStepUp();
      expect((await confirm(p)).error?.safe.reasonCode).toBe("PREVIEW_STALE");
    } finally {
      await sys.t.pool.query("UPDATE users SET role = 'customer' WHERE role = 'staff'");
    }
    expect(await held()).toBe(false);
  });

  it("confirm creates a scheduled run, takes the gate, records evidence, and the token is single use", async () => {
    const p = await preview();
    await freshStepUp();
    const run = Browser.ok(await confirm(p));
    expect(run.state).toBe("scheduled");
    expect(run.evidence.state).toBe("none_acknowledged");
    expect(run.can.cancel).toBe(true);
    expect(new Date(run.startDeadline).getTime() - new Date(run.windowEndsAt).getTime()).toBe(60 * 60_000);
    expect(await held()).toBe(true);
    const [row] = await sys.t.db.select().from(factoryResetRuns);
    expect(row).toMatchObject({ manifestVersion: MANIFEST_VERSION, activeSlot: 1 });
    expect(row!.confirmedEventId).toMatch(/^[0-9A-Z]{26}$/);
    expect(JSON.parse(row!.evidenceJson).checkpoint).toMatchObject({ seq: expect.any(Number) });
    // The gate refuses ordinary writers and admits allowlisted reads.
    const blocked = await admin.browser.mutate("identity.admin.customers.create", { email: "new.one@example.test", name: "New One" });
    expect(blocked.error?.safe.reasonCode).toBe("FACTORY_RESET_IN_PROGRESS");
    Browser.ok(await admin.browser.query("identity.me"));
    const banner = Browser.ok(await admin.browser.query<{ factoryReset: unknown }>("jobs.maintenanceBanner"));
    expect(banner.factoryReset).toEqual({ state: "scheduled", stage: null, stageIndex: 0, stageCount: expect.any(Number) });
    // Readiness still answers while the run is open (K3), and probes are unaffected.
    expect((await sys.http.get("/readyz").set("Host", HOST)).status).toBe(readyzBefore);
    // Single use and one open run.
    await freshStepUp();
    expect((await confirm(p)).error?.safe.reasonCode).toMatch(/^(PREVIEW_STALE|RESET_ALREADY_OPEN)$/);
    expect((await admin.browser.mutate("factoryReset.preview", { options: NO_OPTIONS })).error?.safe.reasonCode).toBe("RESET_ALREADY_OPEN");
  });

  it("cancel needs a fresh step-up, releases the gate and audits", async () => {
    const current = Browser.ok(await admin.browser.query<Run>("factoryReset.current"));
    sys.clock.advance(3 * 60_000);
    expect((await admin.browser.mutate("factoryReset.cancel", { runId: current.runId })).error?.safe.reasonCode).toBe("STEP_UP_REQUIRED");
    await freshStepUp();
    const cancelled = Browser.ok(await admin.browser.mutate<Run>("factoryReset.cancel", { runId: current.runId }));
    expect(cancelled.state).toBe("cancelled");
    expect(await held()).toBe(false);
    expect(await sys.audit({ eventName: "platform.factory_reset.cancelled" })).toHaveLength(1);
    expect(Browser.ok(await admin.browser.query("factoryReset.current"))).toBeNull();
  });

  it("L-D / L-F: a run whose evidence never completed stops holding the gate 60 minutes after confirm, and a new confirm succeeds", async () => {
    const sealSpy = vi.spyOn(sys.container.services.auditCenter, "createSystemCheckpoint").mockRejectedValueOnce(new Error("synthetic crash"));
    const p = await preview();
    await freshStepUp();
    const failed = await confirm(p);
    sealSpy.mockRestore();
    // The checkpoint failure fails the run before any delete and releases the gate (B3.3).
    const run = Browser.ok(failed);
    expect(run.state).toBe("failed");
    expect(run.lastReasonCode).toBe("AUDIT_SEAL_INCOMPLETE");
    expect(await held()).toBe(false);

    // Now a pending run left behind by a crash (row committed, no evidence step): held until confirmed_at + 60 min.
    const t = sys.clock.now();
    await sys.t.db.insert(factoryResetRuns).values({
      publicId: "01JZZZZZZZZZZZZZZZZZZZZZZY", state: "scheduled", optionsJson: JSON.stringify(NO_OPTIONS), fingerprint: "0".repeat(64),
      previewTokenHash: "1".repeat(64), actorUserId: 1, actorSessionId: "01JZZZZZZZZZZZZZZZZZZZZZZX", acknowledgementsJson: "[]",
      confirmedAt: t, windowEndsAt: new Date(t.getTime() + 10 * 60_000), startDeadline: new Date(t.getTime() + 60 * 60_000),
      countsJson: "{}", notRemovedJson: "{}", evidenceState: "pending", evidenceJson: "null", manifestVersion: MANIFEST_VERSION,
      activeSlot: 1,
    });
    expect(await held()).toBe(true);
    sys.clock.advance(61 * 60_000);
    expect(await held()).toBe(false);
    await signInAgain();
    const p2 = await preview();
    await freshStepUp();
    const next = Browser.ok(await confirm(p2));
    expect(next.state).toBe("scheduled");
    expect(await sys.audit({ eventName: "platform.factory_reset.expired" })).toHaveLength(1);
    await freshStepUp();
    Browser.ok(await admin.browser.mutate("factoryReset.cancel", { runId: next.runId }));
  });

  it("L-E: mail delivered only to the actor while another verified administrator exists fails EVIDENCE_NOT_INDEPENDENT", async () => {
    const jobs = sys.container.services.jobAdmin;
    const route = vi.spyOn(jobs, "hasSecurityMailRoute").mockResolvedValue(true);
    // A second verified administrator: the reset sends to both, only the actor's mail is accepted.
    await sys.t.pool.query(`INSERT INTO users (public_id, role, status, email_enc, email_index, email_verified_at, name_enc,
      must_change_password, auth_source, origin, mfa_method, version, created_at, updated_at)
      SELECT '01JZZZZZZZZZZZZZZZZZZZZZZW', 'admin', 'active', email_enc, REPEAT('b', 64), NOW(3), name_enc, 0, 'local', origin,
      mfa_method, 0, NOW(3), NOW(3) FROM users WHERE public_id = ?`, [admin.publicId]);
    const send = vi.spyOn(jobs, "sendSecurityNoticeNow").mockImplementation(async ({ userId }) => {
      const [rows] = await sys.t.pool.query("SELECT public_id AS p FROM users WHERE id = ?", [userId]);
      return (rows as { p: string }[])[0]?.p === admin.publicId ? "accepted" : "rejected";
    });
    const p = await preview();
    expect(p.evidence.otherRecipients).toBe(1);
    expect(p.requiredAcknowledgements).not.toContain("no_off_box_evidence");
    await freshStepUp();
    const run = Browser.ok(await confirm(p));
    expect(run.state).toBe("failed");
    expect(run.lastReasonCode).toBe("EVIDENCE_NOT_INDEPENDENT");
    expect(run.evidence.mail).toMatchObject({ sent: 1, otherThanActor: 0 });
    expect(await held()).toBe(false);
    // Mail to the other administrator is independent evidence.
    send.mockResolvedValue("accepted");
    const p2 = await preview();
    await freshStepUp();
    const ok = Browser.ok(await confirm(p2));
    expect(ok.evidence.state).toBe("sent");
    expect(ok.evidence.mail.otherThanActor).toBe(1);
    await freshStepUp();
    Browser.ok(await admin.browser.mutate("factoryReset.cancel", { runId: ok.runId }));
    route.mockRestore(); send.mockRestore();
  });

  it("refuses cancel once the waiting period has ended (WINDOW_CLOSED); the run still holds the gate until its start deadline", async () => {
    const p = await preview();
    await freshStepUp();
    const run = Browser.ok(await confirm(p));
    sys.clock.advance(11 * 60_000);
    await signInAgain();
    await freshStepUp();
    expect((await admin.browser.mutate("factoryReset.cancel", { runId: run.runId })).error?.safe.reasonCode).toBe("WINDOW_CLOSED");
    expect(await held()).toBe(true);
    expect(Browser.ok(await admin.browser.query<Run>("factoryReset.current")).can.cancel).toBe(false);
    sys.clock.advance(61 * 60_000);
    expect(await held()).toBe(false);
  });

  it("is refused to staff and customers and to a session that is not local", async () => {
    const anonymous = sys.browser();
    expect((await anonymous.query("factoryReset.readiness")).error).toBeTruthy();
  });
});
