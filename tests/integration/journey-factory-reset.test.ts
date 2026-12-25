/**
 * Increment 25, checkpoint 1: factory reset readiness, preview, confirm, gate, cancel window, expiry and the evidence
 * step, through the assembled system (real MySQL, real HTTP stack, fake clock). No stage deletes anything yet.
 * SYNTHETIC data only (example.test).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { MANIFEST_VERSION } from "../../server/modules/factoryReset/manifest.js";
import { EVIDENCE_LEASE_MS } from "../../server/modules/factoryReset/service.js";
import { factoryResetRuns } from "../../server/modules/factoryReset/schema.js";
import { createAuditEmitter } from "../../server/modules/audit/emitter.js";
import { createLogger } from "../../server/observability/logger.js";
import { createFieldCrypto } from "../../server/security/fieldCrypto.js";
import type { SessionPrincipal } from "../../server/core/types.js";
import {
  HOST, bootstrapAdmin, Browser, createSystem, enrolTotp, linkToken, nextTotpStep, registerCustomer, stepUp, STRONG_PASSWORD, totpCode,
  type ReadyAdmin, type ReadyCustomer, type System,
} from "./harness.js";

let sys: System;
let admin: ReadyAdmin;

type Preview = { previewToken: string; requiredAcknowledgements: string[]; removed: { category: string; count: number }[];
  evidence: { offBoxEvidence: boolean; otherRecipients: number; siemDestinations: number; independence?: string }; confirmationHost: string };
type Run = { runId: string; state: string; evidence: { state: string; mail: { sent: number; otherThanActor: number }; siem: { destinationName: string; status: string }[];
    summary: string; notCounted: { mail: number; siem: number } };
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

const STAFF_EMAIL = "apollo.staff@example.test";
const CUSTOMER_EMAIL = "hera.example@example.test";
let customer: ReadyCustomer;
let staff: Browser;

/** Every mounted factoryReset.* procedure with a well-formed input (L-G / lead's ruling 1). */
const RUN_ID = "01JZZZZZZZZZZZZZZZZZZZZZZV";
const PROCEDURES: [string, "query" | "mutation", unknown][] = [
  ["factoryReset.readiness", "query", undefined],
  ["factoryReset.current", "query", undefined],
  ["factoryReset.report", "query", { runId: RUN_ID }],
  ["factoryReset.preview", "mutation", { options: NO_OPTIONS }],
  ["factoryReset.confirm", "mutation", { previewToken: "x.y", confirmationHost: HOST, acknowledgements: {} }],
  ["factoryReset.cancel", "mutation", { runId: RUN_ID }],
];

async function call(browser: Browser, [path, kind, input]: [string, "query" | "mutation", unknown]) {
  return kind === "query" ? browser.query(path, input) : browser.mutate(path, input);
}

/** A principal for the administrator's newest live session, for direct calls into module services (D10.4). */
async function adminPrincipal(): Promise<SessionPrincipal> {
  const [rows] = await sys.t.pool.query(
    `SELECT s.public_id AS sessionId, u.id AS userId FROM user_sessions s JOIN users u ON u.id = s.user_id
      WHERE u.public_id = ? AND s.auth_method = 'local' AND s.revoked_at IS NULL ORDER BY s.id DESC LIMIT 1`, [admin.publicId]);
  const row = (rows as { sessionId: string; userId: number }[])[0]!;
  // The real, live principal of the administrator's browser session (identity's server-side re-hydration).
  return sys.container.services.identity.sessions.principalForJob(row.sessionId, row.userId);
}

async function userSessionCount(email: string): Promise<number> {
  const [rows] = await sys.t.pool.query("SELECT COUNT(*) AS n FROM user_sessions WHERE user_id = ?", [await userIdByEmail(email)]);
  return Number((rows as { n: number }[])[0]!.n);
}

const userIds = new Map<string, number>();
async function userIdByEmail(email: string): Promise<number> {
  return userIds.get(email)!;
}

/** B5.3 / lead's M-B ruling: CHECKSUM of every table except the named append-only or per-request tables. */
const CHECKSUM_EXCLUDED = Object.freeze([
  "audit_events", "audit_chain", "audit_chain_head", // append-only audit of every request (N-f)
  "http_rate_limit_counters", // every request counts (N-f)
  "user_sessions", // last-seen and idle updates (N-f)
]);
async function checksums(): Promise<Map<string, string>> {
  const [tables] = await sys.t.pool.query(
    "SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME", [sys.t.name]);
  const names = (tables as { t: string }[]).map((r) => r.t).filter((t) => !CHECKSUM_EXCLUDED.includes(t));
  const [rows] = await sys.t.pool.query(`CHECKSUM TABLE ${names.map((n) => `\`${n}\``).join(", ")} EXTENDED`);
  return new Map((rows as { Table: string; Checksum: string | null }[]).map((r) => [r.Table, String(r.Checksum)]));
}

beforeAll(async () => {
  sys = await createSystem();
  admin = await bootstrapAdmin(sys, "zeus.greene@example.test");
  customer = await registerCustomer(sys, CUSTOMER_EMAIL, "Hera Example");
  // A real staff account: invited after step-up, activated by mail, signed in with TOTP.
  await freshStepUp();
  Browser.ok(await admin.browser.mutate("identity.admin.staff.create", { email: STAFF_EMAIL, name: "Apollo Staff", role: "staff" }));
  const [invite] = await sys.inbox(STAFF_EMAIL);
  staff = sys.browser();
  Browser.ok(await staff.mutate("identity.activateAccount", { token: linkToken(invite!.text), password: STRONG_PASSWORD }));
  Browser.ok(await staff.mutate("identity.signIn", { email: STAFF_EMAIL, password: STRONG_PASSWORD }));
  await enrolTotp(sys, staff);
  const [ids] = await sys.t.pool.query("SELECT id, role FROM users");
  for (const email of [CUSTOMER_EMAIL, STAFF_EMAIL]) {
    const role = email === STAFF_EMAIL ? "staff" : "customer";
    userIds.set(email, (ids as { id: number; role: string }[]).find((r) => r.role === role)!.id);
  }
}, 180_000);
afterAll(async () => sys?.close());

describe("factory reset, checkpoint 1 (no deletion stage)", () => {
  it("L-G / ruling 1: every factoryReset.* procedure refuses signed-in staff and customers, signed-out callers and API tokens", async () => {
    expect(Browser.ok(await staff.query<{ state: string }>("identity.me")).state).toBe("full");
    expect(Browser.ok(await customer.browser.query<{ state: string }>("identity.me")).state).toBe("full");
    const anonymous = sys.browser();
    for (const procedure of PROCEDURES) {
      for (const [who, browser] of [["staff", staff], ["customer", customer.browser]] as const) {
        const result = await call(browser, procedure);
        expect(result.error?.safe.domainCode, `${who} ${procedure[0]}`).toBe("FORBIDDEN");
      }
      const signedOut = await call(anonymous, procedure);
      expect(signedOut.error?.safe.domainCode, `anonymous ${procedure[0]}`).toMatch(/^(UNAUTHENTICATED|FORBIDDEN)$/u);
    }
    // An API key is a bearer for /api/v1 only; tRPC never accepts it as a session.
    for (const [path] of PROCEDURES) {
      const res = await sys.http.get(`/trpc/${path}`).set("Host", HOST).set("Authorization", "Bearer rpk_live_syntheticsyntheticsynthetic");
      expect(res.status, path).not.toBe(200);
    }
    expect(await sys.audit({ eventName: "platform.factory_reset.previewed" })).toHaveLength(0);
  });

  it("refuses the reset to an administrator whose session is not local (SSO), while its reads stay available", async () => {
    const sso = sys.browser();
    Browser.ok(await sso.mutate("identity.signIn", { email: admin.email, password: admin.password }));
    nextTotpStep(sys.clock);
    Browser.ok(await sso.mutate("assurance.challenge", { method: "totp", code: totpCode(admin.secret, sys.clock) }));
    // Mark this newest session as an SSO (SAML) session; the strong-actor check reads the session's auth method.
    await sys.t.pool.query(`UPDATE user_sessions SET auth_method = 'saml' WHERE id = (SELECT id FROM (SELECT MAX(s.id) AS id FROM user_sessions s
      JOIN users u ON u.id = s.user_id WHERE u.public_id = ?) x)`, [admin.publicId]);
    Browser.ok(await sso.query("factoryReset.readiness"));
    Browser.ok(await sso.query("factoryReset.current"));
    // Even after a step-up attempt, the reset itself needs a local session (D7 strong actor).
    await stepUp(sys, sso, admin.password, admin.secret);
    expect((await sso.mutate("factoryReset.preview", { options: NO_OPTIONS })).error?.safe.reasonCode).toBe("LOCAL_SESSION_REQUIRED");
    for (const procedure of PROCEDURES.filter(([, kind, input]) => kind === "mutation" || input !== undefined)) {
      const result = await call(sso, procedure);
      expect(result.error, procedure[0]).toBeTruthy();
      // confirm checks the preview token's signature (a pure HMAC, no read or write) before the actor; a forged token stops there.
      const expected = procedure[0] === "factoryReset.confirm" ? /^(LOCAL_SESSION_REQUIRED|PREVIEW_STALE)$/u : /^LOCAL_SESSION_REQUIRED$/u;
      expect(result.error?.safe.reasonCode, procedure[0]).toMatch(expected);
    }
    expect(await sys.audit({ eventName: "platform.factory_reset.confirmed" })).toHaveLength(0);
  });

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
    const heraId = await userIdByEmail(CUSTOMER_EMAIL);
    await sys.t.pool.query("UPDATE users SET role = 'staff' WHERE id = ?", [heraId]);
    try {
      await freshStepUp();
      expect((await confirm(p)).error?.safe.reasonCode).toBe("PREVIEW_STALE");
    } finally {
      await sys.t.pool.query("UPDATE users SET role = 'customer' WHERE id = ?", [heraId]);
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
    // Queries are strictly read-only (lead's M-B ruling, B5.3): no table changes except the named exclusions.
    const before = await checksums();
    Browser.ok(await admin.browser.query("factoryReset.current"));
    Browser.ok(await admin.browser.query("factoryReset.readiness"));
    Browser.ok(await admin.browser.query("factoryReset.report", { runId: run.runId }));
    const after = await checksums();
    expect([...after].filter(([table, sum]) => before.get(table) !== sum).map(([table]) => table)).toEqual([]);
    expect(CHECKSUM_EXCLUDED).toHaveLength(5);
    // D10.3: no session for a non-administrator while the gate is held; staff are refused at sign-in.
    const staffSessions = await userSessionCount(STAFF_EMAIL);
    const staffAgain = await sys.browser().mutate("identity.signIn", { email: STAFF_EMAIL, password: STRONG_PASSWORD });
    expect(staffAgain.error?.safe.reasonCode).toBe("FACTORY_RESET_IN_PROGRESS");
    // L-K: the refusal is recorded (sign-in log and audit), like the other sign-in gates.
    const refused = (await sys.audit({ eventName: "auth.login.refused" })).filter((e) => e.reasonCode === "FACTORY_RESET_IN_PROGRESS");
    expect(refused).toHaveLength(1);
    const [logRows] = await sys.t.pool.query("SELECT COUNT(*) AS n FROM identity_sign_in_events WHERE reason_code = 'FACTORY_RESET_IN_PROGRESS'");
    expect(Number((logRows as { n: number }[])[0]!.n)).toBe(1);
    expect(await userSessionCount(STAFF_EMAIL)).toBe(staffSessions);
    // A customer is refused by D10.3 itself, even with customer maintenance lifted underneath the gate.
    await sys.t.pool.query("UPDATE customer_maintenance SET enabled = 0");
    try {
      const customerSessions = await userSessionCount(CUSTOMER_EMAIL);
      const customerAgain = await sys.browser().mutate("identity.signIn", { email: CUSTOMER_EMAIL, password: STRONG_PASSWORD });
      expect(customerAgain.error?.safe.reasonCode).toBe("FACTORY_RESET_IN_PROGRESS");
      expect(await userSessionCount(CUSTOMER_EMAIL)).toBe(customerSessions);
    } finally {
      await sys.t.pool.query("UPDATE customer_maintenance SET enabled = 1");
    }
    // D10.4 defence in depth: the module services refuse on their own, behind the central gate.
    const principal = await adminPrincipal();
    const { jobAdmin, identity, backup, trash } = sys.container.services;
    const inProgress = { reasonCode: "FACTORY_RESET_IN_PROGRESS" };
    await expect(jobAdmin.setMaintenance(principal, { active: false, expectedActive: true })).rejects.toMatchObject(inProgress);
    const cm = await jobAdmin.customerMaintenance(principal);
    await expect(jobAdmin.setCustomerMaintenance(principal, { enabled: false, message: "", startsAt: null, endsAt: null, expectedVersion: cm.version }))
      .rejects.toMatchObject(inProgress);
    await expect(identity.admin.createStaff(principal, { email: "new.admin@example.test", name: "New Admin", role: "admin" }))
      .rejects.toMatchObject(inProgress);
    const [heraRow] = await sys.t.pool.query("SELECT public_id AS p, version AS v FROM users WHERE id = ?", [await userIdByEmail(CUSTOMER_EMAIL)]);
    const hera = (heraRow as { p: string; v: number }[])[0]!;
    await expect(identity.admin.changeRole(principal, hera.p, "staff", hera.v)).rejects.toMatchObject(inProgress);
    await expect(backup.runBackupDirect()).rejects.toMatchObject(inProgress);
    const trashService = trash as unknown as { purge(p: SessionPrincipal, input: unknown): Promise<unknown> };
    await expect(trashService.purge(principal, {
      items: [{ kind: "customer", publicId: hera.p, batchId: RUN_ID }], confirmation: "DELETE", idempotencyKey: "01JZZZZZZZZZZZZZZZZZZZZZZT",
    })).rejects.toMatchObject(inProgress);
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
    // LD-25-5: an older (independent) channel accepted: counted, nothing set aside.
    expect(ok.evidence.summary).toBe("independent_delivery");
    expect(ok.evidence.notCounted).toEqual({ mail: 0, siem: 0 });
    await freshStepUp();
    Browser.ok(await admin.browser.mutate("factoryReset.cancel", { runId: ok.runId }));
    route.mockRestore(); send.mockRestore();
  });

  it("M-B, crash then resume: the evidence step is single-flight; after a runner dies and its claim lapses, the resume continues without re-sending", async () => {
    const jobs = sys.container.services.jobAdmin;
    const audit = sys.container.services.auditCenter;
    const route = vi.spyOn(jobs, "hasSecurityMailRoute").mockResolvedValue(true);
    const checkpoint = vi.spyOn(audit, "createSystemCheckpoint");
    const sentTo: number[] = [];
    let release: () => void = () => {};
    const hung = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const send = vi.spyOn(jobs, "sendSecurityNoticeNow").mockImplementation(async ({ userId }) => {
      sentTo.push(userId);
      calls += 1;
      if (calls === 2) await hung; // the first runner stalls on its second recipient
      return "accepted";
    });
    const p = await preview();
    expect(p.evidence.otherRecipients).toBe(1);
    await freshStepUp();
    const confirming = confirm(p);
    for (let i = 0; i < 200 && calls < 2; i += 1) await new Promise((r) => setTimeout(r, 25));
    expect(calls).toBe(2);
    // A second screen polls while the first runner is still sending: it must not run the step.
    const polled = Browser.ok(await admin.browser.query<Run>("factoryReset.current"));
    expect(polled.evidence.state).toBe("pending");
    expect(calls).toBe(2);
    expect(checkpoint).toHaveBeenCalledTimes(1);
    // The claim lapses (the first runner is stuck); a resume continues with the recipient not yet recorded only.
    sys.clock.advance(EVIDENCE_LEASE_MS + 1_000);
    await sys.container.services.factoryReset.service.resumeEvidence(polled.runId);
    expect(checkpoint).toHaveBeenCalledTimes(1);
    expect(sentTo).toHaveLength(3);
    expect(sentTo[2]).toBe(sentTo[1]); // at least once: the stalled send is repeated, the recorded one is not
    const [row] = await sys.t.db.select().from(factoryResetRuns).where(eq(factoryResetRuns.publicId, polled.runId));
    expect(row!.evidenceState).toBe("sent");
    // The stalled runner wakes up, finds it lost the claim and writes nothing.
    release();
    const late = await confirming;
    expect(late.error).toBeUndefined();
    const [after] = await sys.t.db.select().from(factoryResetRuns).where(eq(factoryResetRuns.publicId, polled.runId));
    expect(after!.version).toBe(row!.version);
    expect(sentTo).toHaveLength(3);
    const sentEvents = (await sys.audit({ eventName: "platform.factory_reset.evidence_sent" }))
      .filter((e) => e.resourcePublicId === polled.runId);
    expect(sentEvents).toHaveLength(1);
    await freshStepUp();
    Browser.ok(await admin.browser.mutate("factoryReset.cancel", { runId: polled.runId }));
    route.mockRestore(); send.mockRestore(); checkpoint.mockRestore();
  });

  it("L-H / L-J: a stalled pending run shows cancel and cancels; the woken runner sends and records nothing", async () => {
    const jobs = sys.container.services.jobAdmin;
    const route = vi.spyOn(jobs, "hasSecurityMailRoute").mockResolvedValue(true);
    let release: () => void = () => {};
    const hung = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const send = vi.spyOn(jobs, "sendSecurityNoticeNow").mockImplementation(async () => {
      calls += 1;
      if (calls === 1) await hung; // the runner stalls on its first recipient
      return "accepted";
    });
    try {
      const p = await preview();
      await freshStepUp();
      const confirming = confirm(p);
      for (let i = 0; i < 200 && calls < 1; i += 1) await new Promise((r) => setTimeout(r, 25));
      expect(calls).toBe(1);
      const stalled = Browser.ok(await admin.browser.query<Run>("factoryReset.current"));
      expect(stalled.evidence.state).toBe("pending");
      expect(stalled.can.cancel).toBe(true);
      await freshStepUp();
      Browser.ok(await admin.browser.mutate("factoryReset.cancel", { runId: stalled.runId }));
      expect(await held()).toBe(false);
      const afterCancel = calls; // the stalled send plus the cancel's own notices (D4.3)
      release();
      expect((await confirming).error).toBeUndefined();
      expect(calls).toBe(afterCancel);
      const [row] = await sys.t.db.select().from(factoryResetRuns).where(eq(factoryResetRuns.publicId, stalled.runId));
      expect(row!.state).toBe("cancelled");
      const failedEvidence = (await sys.audit({ eventName: "platform.factory_reset.evidence_sent" }))
        .filter((e) => e.resourcePublicId === stalled.runId);
      expect(failedEvidence).toHaveLength(0);
    } finally {
      release(); route.mockRestore(); send.mockRestore();
    }
  });

  it("L-J takeover: only the runner that holds the claim records the failed evidence event", async () => {
    const jobs = sys.container.services.jobAdmin;
    const route = vi.spyOn(jobs, "hasSecurityMailRoute").mockResolvedValue(true);
    let release: () => void = () => {};
    const hung = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const send = vi.spyOn(jobs, "sendSecurityNoticeNow").mockImplementation(async () => {
      calls += 1;
      if (calls === 1) await hung; // runner A stalls on its first send
      return "rejected"; // every delivery fails: the evidence step fails
    });
    try {
      const p = await preview();
      await freshStepUp();
      const confirming = confirm(p);
      for (let i = 0; i < 200 && calls < 1; i += 1) await new Promise((r) => setTimeout(r, 25));
      const stalled = Browser.ok(await admin.browser.query<Run>("factoryReset.current"));
      sys.clock.advance(EVIDENCE_LEASE_MS + 1_000);
      await sys.container.services.factoryReset.service.resumeEvidence(stalled.runId); // runner B takes over and fails the run
      const [row] = await sys.t.db.select().from(factoryResetRuns).where(eq(factoryResetRuns.publicId, stalled.runId));
      expect(row!.state).toBe("failed");
      release();
      expect((await confirming).error).toBeUndefined(); // runner A wakes, finds the claim lost, records nothing
      const failed = (await sys.audit({ eventName: "platform.factory_reset.evidence_sent" }))
        .filter((e) => e.resourcePublicId === stalled.runId);
      expect(failed).toHaveLength(1);
      expect(failed[0]!.outcome).toBe("failed");
      const [after] = await sys.t.db.select().from(factoryResetRuns).where(eq(factoryResetRuns.publicId, stalled.runId));
      expect(after!.version).toBe(row!.version);
    } finally {
      release(); route.mockRestore(); send.mockRestore();
    }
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
    // D3: the housekeeping sweep records the expiry (and sends its notice) even though nobody looks.
    expect(await sys.container.services.factoryReset.service.sweepExpired()).toBe(1);
  });

  it("N concurrent current calls plus one confirm give one checkpoint and one mail per recipient (M-B)", async () => {
    await signInAgain();
    expect(await held()).toBe(false);
    const jobs = sys.container.services.jobAdmin;
    const route = vi.spyOn(jobs, "hasSecurityMailRoute").mockResolvedValue(true);
    const checkpoint = vi.spyOn(sys.container.services.auditCenter, "createSystemCheckpoint");
    const transmit = vi.spyOn(sys.container.services.siem, "transmitNow");
    const sentTo: number[] = [];
    const send = vi.spyOn(jobs, "sendSecurityNoticeNow").mockImplementation(async ({ userId }) => { sentTo.push(userId); return "accepted"; });
    const p = await preview();
    await freshStepUp();
    const [confirmed, ...polls] = await Promise.all([
      confirm(p), ...Array.from({ length: 6 }, () => admin.browser.query<Run | null>("factoryReset.current")),
    ]);
    const run = Browser.ok(confirmed);
    for (const poll of polls) expect(poll.error).toBeUndefined();
    expect(run.evidence.state).toBe("sent");
    expect(checkpoint).toHaveBeenCalledTimes(1);
    expect(transmit).toHaveBeenCalledTimes(0); // no SIEM destination in the harness: one per destination = none
    expect(sentTo.length).toBe(new Set(sentTo).size);
    expect(sentTo).toHaveLength(run.evidence.mail.sent);
    await freshStepUp();
    Browser.ok(await admin.browser.mutate("factoryReset.cancel", { runId: run.runId }));
    route.mockRestore(); send.mockRestore(); checkpoint.mockRestore(); transmit.mockRestore();
  });

  it("lead's ruling on M-B: two SIEM destinations under concurrent current + confirm get exactly one transmit attempt each", async () => {
    await signInAgain();
    expect(await held()).toBe(false);
    const ok = "01JZZZZZZZZZZZZZZZZZZZZZZA";
    const bad = "01JZZZZZZZZZZZZZZZZZZZZZZB";
    for (const [publicId, name] of [[ok, "Synthetic SIEM A"], [bad, "Synthetic SIEM B"]]) {
      await sys.t.pool.query(
        "INSERT INTO siem_destinations (public_id, name, format, host, categories_json, enabled, created_at) VALUES (?, ?, 'json', 'siem.example.test', '[]', 1, ?)",
        [publicId, name, new Date(sys.clock.now().getTime() - 48 * 3_600_000)]);
    }
    const jobs = sys.container.services.jobAdmin;
    const route = vi.spyOn(jobs, "hasSecurityMailRoute").mockResolvedValue(true);
    const send = vi.spyOn(jobs, "sendSecurityNoticeNow").mockResolvedValue("accepted");
    const attempts: string[] = [];
    // The SIEM port: one transmission per enabled destination; A delivers, B fails.
    const transmit = vi.spyOn(sys.container.services.siem, "transmitNow").mockImplementation(async () => {
      const [enabled] = await sys.t.pool.query("SELECT public_id AS p FROM siem_destinations WHERE enabled = 1 ORDER BY id");
      return (enabled as { p: string }[]).map(({ p }) => {
        attempts.push(p);
        return p === ok ? { publicId: p, status: "delivered" as const } : { publicId: p, status: "failed" as const, reasonCode: "CONNECT_FAILED" };
      }) as unknown as Awaited<ReturnType<typeof sys.container.services.siem.transmitNow>>;
    });
    try {
      const p = await preview();
      expect(p.evidence.siemDestinations).toBe(2);
      await freshStepUp();
      const [confirmed, ...polls] = await Promise.all([
        confirm(p), ...Array.from({ length: 6 }, () => admin.browser.query<Run | null>("factoryReset.current")),
      ]);
      for (const poll of polls) expect(poll.error).toBeUndefined();
      const run = Browser.ok(confirmed);
      expect(transmit).toHaveBeenCalledTimes(1);
      expect([...attempts].sort()).toEqual([ok, bad].sort());
      const [row] = await sys.t.db.select().from(factoryResetRuns).where(eq(factoryResetRuns.publicId, run.runId));
      const stored = JSON.parse(row!.evidenceJson) as { siem: { publicId: string; status: string }[] };
      expect(stored.siem.map((d) => [d.publicId, d.status]).sort()).toEqual([[ok, "delivered"], [bad, "failed"]].sort());
      expect(run.evidence.siem.map((d) => [d.destinationName, d.status]).sort())
        .toEqual([["Synthetic SIEM A", "delivered"], ["Synthetic SIEM B", "failed"]]);
      await freshStepUp();
      Browser.ok(await admin.browser.mutate("factoryReset.cancel", { runId: run.runId }));
    } finally {
      route.mockRestore(); send.mockRestore(); transmit.mockRestore();
      await sys.t.pool.query("DELETE FROM siem_destinations WHERE public_id IN (?, ?)", [ok, bad]);
    }
  });

  it("a channel change in the last 24 hours requires the evidence_channels_changed acknowledgement", async () => {
    await signInAgain();
    expect(await held()).toBe(false);
    const emitter = createAuditEmitter({ config: sys.config, db: sys.t.db, clock: sys.clock, logger: createLogger(sys.config), crypto: createFieldCrypto(sys.config) });
    await sys.t.db.transaction((tx) => emitter.record({
      category: "admin", eventName: "platform.setting.changed", action: "update", outcome: "completed",
      resource: { type: "platform_setting" }, attributes: { setting_key: "integrations.smtp.config" },
    }, tx));
    const p = await preview();
    expect(p.requiredAcknowledgements).toContain("evidence_channels_changed");
    await freshStepUp();
    const withoutAck = await confirm(p, { acknowledgements: Object.fromEntries(p.requiredAcknowledgements
      .filter((a) => a !== "evidence_channels_changed").map((a) => [a, true])) });
    expect(withoutAck.error?.safe.reasonCode).toBe("ACKNOWLEDGEMENT_REQUIRED");
    // Older than 24 hours no longer counts.
    sys.clock.advance(25 * 3_600_000);
    await signInAgain();
    expect((await preview()).requiredAcknowledgements).not.toContain("evidence_channels_changed");
    // L-I: a SIEM destination added (or re-enabled) is a channel change as well.
    for (const eventName of ["siem.destination.created", "siem.destination.enabled"]) {
      await sys.t.db.transaction((tx) => emitter.record({
        category: "admin", eventName, action: "update", outcome: "completed", resource: { type: "siem_destination" },
      }, tx));
      expect((await preview()).requiredAcknowledgements, eventName).toContain("evidence_channels_changed");
      sys.clock.advance(25 * 3_600_000);
      await signInAgain();
    }
  });

  it("a stale running backup is reported and marked unknown at confirm; a live one refuses the preview", async () => {
    await signInAgain();
    expect(await held()).toBe(false);
    const t = sys.clock.now();
    const insert = (publicId: string, updatedAt: Date) => sys.t.pool.query(
      `INSERT INTO backup_archives (public_id, state, installation_id, release_ref, created_at, updated_at)
       VALUES (?, 'running', 'synthetic', 'synthetic', ?, ?)`, [publicId, updatedAt, updatedAt]);
    await insert("01JZZZZZZZZZZZZZZZZZZZZZZS", new Date(t.getTime() - 7 * 3_600_000));
    const readiness = Browser.ok(await admin.browser.query<{ checks: { code: string; ok: boolean; plainReason: string }[] }>("factoryReset.readiness"));
    const check = readiness.checks.find((c) => c.code === "BACKUP_RUNNING")!;
    expect(check.ok).toBe(true);
    expect(check.plainReason).toContain("1 backup record(s) look abandoned");
    const p = await preview();
    await freshStepUp();
    const run = Browser.ok(await confirm(p));
    const [stale] = await sys.t.pool.query("SELECT state, reason_code AS reason FROM backup_archives WHERE public_id = '01JZZZZZZZZZZZZZZZZZZZZZZS'");
    expect((stale as { state: string; reason: string }[])[0]).toEqual({ state: "unknown", reason: "STALE_RUNNING" });
    await freshStepUp();
    Browser.ok(await admin.browser.mutate("factoryReset.cancel", { runId: run.runId }));
    await insert("01JZZZZZZZZZZZZZZZZZZZZZZR", sys.clock.now());
    try {
      await freshStepUp();
      expect((await admin.browser.mutate("factoryReset.preview", { options: NO_OPTIONS })).error?.safe.reasonCode).toBe("BACKUP_RUNNING");
    } finally {
      await sys.t.pool.query("DELETE FROM backup_archives WHERE public_id = '01JZZZZZZZZZZZZZZZZZZZZZZR'");
    }
  });

  it("an event that cannot be sealed within the bound fails the run AUDIT_SEAL_INCOMPLETE before any notice", async () => {
    await signInAgain();
    expect(await held()).toBe(false);
    const center = sys.container.services.auditCenter;
    const realNow = Date.now.bind(Date);
    let offset = 0;
    const clockSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
    const read = vi.spyOn(center, "readSealedEventsByIds").mockImplementation(async (ids: readonly string[]) =>
      ({ events: [], unsealedEventIds: [...ids] }) as unknown as Awaited<ReturnType<typeof center.readSealedEventsByIds>>);
    const seal = vi.spyOn(center, "sealPending").mockImplementation(async () => { offset += 10_000; return undefined as never; });
    const send = vi.spyOn(sys.container.services.jobAdmin, "sendSecurityNoticeNow");
    try {
      const p = await preview();
      await freshStepUp();
      const run = Browser.ok(await confirm(p));
      expect(run.state).toBe("failed");
      expect(run.lastReasonCode).toBe("AUDIT_SEAL_INCOMPLETE");
      expect(seal.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(send).not.toHaveBeenCalled();
      expect(await held()).toBe(false);
    } finally {
      clockSpy.mockRestore(); read.mockRestore(); seal.mockRestore(); send.mockRestore();
    }
  });

  it("L-25cw (LD-25-25): confirm evidence fails closed on sealPending rejection with 1 bounded call, slot release, and zero notices/mail/SIEM", async () => {
    await signInAgain();
    expect(await held()).toBe(false);
    const center = sys.container.services.auditCenter;
    const realNow = Date.now.bind(Date);
    let offset = 0;
    const clockSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
    // Mutations caught:
    // - fake success on seal error (treating rejection as true instead of false)
    // - keep looping after rejection (calling sealPending > 1 time instead of returning null immediately)
    // - omitting or unbounding lockWaitTimeoutSec (must be passed and within 1..10 s)
    const seal = vi.spyOn(center, "sealPending").mockImplementation(async () => {
      offset += 10_000;
      throw Object.assign(new Error("synthetic confirm seal lock wait timeout"), { errno: 1205, name: "MySqlLockWaitError" });
    });
    const checkpoint = vi.spyOn(center, "createSystemCheckpoint");
    const send = vi.spyOn(sys.container.services.jobAdmin, "sendSecurityNoticeNow");
    const spoolNow = vi.spyOn(sys.container.services.siem, "spoolNow");
    const transmitNow = vi.spyOn(sys.container.services.siem, "transmitNow");
    try {
      const p = await preview();
      await freshStepUp();
      const run = Browser.ok(await confirm(p)) as unknown as {
        runId: string;
        state: string;
        lastReasonCode: string | null;
        plainStatus: string;
        notices: string[];
        evidence: { mail: { recipients: number; sent: number; failed: number; otherThanActor: number }; siem: unknown[] };
      };
      expect(seal).toHaveBeenCalledTimes(1);
      const firstCallArg = seal.mock.calls[0]?.[0];
      expect(typeof firstCallArg?.lockWaitTimeoutSec).toBe("number");
      expect(firstCallArg!.lockWaitTimeoutSec).toBeGreaterThanOrEqual(1);
      expect(firstCallArg!.lockWaitTimeoutSec).toBeLessThanOrEqual(10);
      expect(run.state).toBe("failed");
      expect(run.lastReasonCode).toBe("AUDIT_SEAL_INCOMPLETE");
      expect(run.plainStatus).toBe(
        "The reset stopped before anything was deleted. Review the reason and start again with a new preview. "
        + "The audit log could not be sealed in time, so the reset stopped before anything was deleted.",
      );
      expect(await held()).toBe(false);
      const [[slotRow]] = (await sys.t.pool.query(
        "SELECT active_slot AS activeSlot FROM factory_reset_runs WHERE public_id = ?", [run.runId],
      )) as unknown as [[{ activeSlot: number | null }]];
      expect(slotRow!.activeSlot).toBeNull();
      expect(checkpoint).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(spoolNow).not.toHaveBeenCalled();
      expect(transmitNow).not.toHaveBeenCalled();
      expect(run.evidence.mail).toEqual({ recipients: 0, sent: 0, failed: 0, otherThanActor: 0 });
      expect(run.evidence.siem).toEqual([]);
      expect(run.notices).toEqual([]);
    } finally {
      clockSpy.mockRestore();
      seal.mockRestore();
      checkpoint.mockRestore();
      send.mockRestore();
      spoolNow.mockRestore();
      transmitNow.mockRestore();
    }
  });

  it("L-I (b): a channel changed in the last 24 hours is notified but is not independent evidence", async () => {
    await signInAgain();
    expect(await held()).toBe(false);
    const emitter = createAuditEmitter({ config: sys.config, db: sys.t.db, clock: sys.clock, logger: createLogger(sys.config), crypto: createFieldCrypto(sys.config) });
    const OLD_ADMIN = "01JZZZZZZZZZZZZZZZZZZZZZZW"; // the second administrator from the L-E test, older than 24 hours
    const NEW_ADMIN = "01JZZZZZZZZZZZZZZZZZZZZZZX";
    const NEW_DEST = "01JZZZZZZZZZZZZZZZZZZZZZZC";
    const jobs = sys.container.services.jobAdmin;
    const route = vi.spyOn(jobs, "hasSecurityMailRoute").mockResolvedValue(true);
    const sentTo: string[] = [];
    const send = vi.spyOn(jobs, "sendSecurityNoticeNow").mockImplementation(async ({ userId }) => {
      const [r] = await sys.t.pool.query("SELECT public_id AS p FROM users WHERE id = ?", [userId]);
      sentTo.push((r as { p: string }[])[0]!.p);
      return "accepted";
    });
    await sys.t.pool.query("UPDATE users SET status = 'deactivated' WHERE public_id = ?", [OLD_ADMIN]);
    try {
      // (1) An administrator promoted just now: a channel change, notified, but not independent.
      await sys.t.pool.query(`INSERT INTO users (public_id, role, status, email_enc, email_index, email_verified_at, name_enc,
        must_change_password, auth_source, origin, mfa_method, version, created_at, updated_at)
        SELECT ?, 'admin', 'active', email_enc, REPEAT('c', 64), NOW(3), name_enc, 0, 'local', origin,
        mfa_method, 0, NOW(3), NOW(3) FROM users WHERE public_id = ?`, [NEW_ADMIN, admin.publicId]);
      await sys.t.db.transaction((tx) => emitter.record({
        category: "admin", eventName: "admin.staff.role_changed", action: "update", outcome: "completed",
        resource: { type: "user", publicId: NEW_ADMIN }, attributes: { from_role: "staff", to_role: "admin", mfa_method_reset: false },
      }, tx));
      const p = await preview();
      expect(p.evidence).toMatchObject({ otherRecipients: 1, independence: "only_recent_channels", offBoxEvidence: false });
      expect(p.requiredAcknowledgements).toEqual(expect.arrayContaining(["no_off_box_evidence", "evidence_channels_changed"]));
      await freshStepUp();
      const run = Browser.ok(await confirm(p));
      expect(run.evidence.state).toBe("none_acknowledged");
      expect(sentTo).toContain(NEW_ADMIN); // still notified
      // LD-25-5: accepted by an administrator changed in the last 24 hours: delivered, not counted.
      expect(run.evidence.summary).toBe("delivered_not_counted");
      expect(run.evidence.notCounted).toEqual({ mail: 1, siem: 0 });
      const confirmed = (await sys.audit({ eventName: "platform.factory_reset.confirmed" })).filter((e) => e.resourcePublicId === run.runId);
      expect(confirmed[0]?.reasonCode).toBe("ONLY_RECENT_CHANNELS");
      expect((confirmed[0]?.attributes as Record<string, unknown>)?.evidence_independent).toBe(false);
      await freshStepUp();
      Browser.ok(await admin.browser.mutate("factoryReset.cancel", { runId: run.runId }));
      // (2) A SIEM destination added just now, with no other channel: the same warning.
      await sys.t.pool.query("UPDATE users SET status = 'deactivated' WHERE public_id = ?", [NEW_ADMIN]);
      await sys.t.pool.query(
        "INSERT INTO siem_destinations (public_id, name, format, host, categories_json, enabled, created_at) VALUES (?, 'Synthetic SIEM C', 'json', 'siem.example.test', '[]', 1, ?)",
        [NEW_DEST, sys.clock.now()]);
      await sys.t.db.transaction((tx) => emitter.record({
        category: "admin", eventName: "siem.destination.created", action: "create", outcome: "completed",
        resource: { type: "siem_destination", publicId: NEW_DEST },
      }, tx));
      const p2 = await preview();
      expect(p2.evidence).toMatchObject({ siemDestinations: 1, independence: "only_recent_channels" });
      expect(p2.requiredAcknowledgements).toContain("no_off_box_evidence");
      // LD-25-5: that recent destination delivers: delivered, not counted (SIEM side).
      const transmit = vi.spyOn(sys.container.services.siem, "transmitNow").mockResolvedValue(
        [{ publicId: NEW_DEST, status: "delivered" }] as unknown as Awaited<ReturnType<typeof sys.container.services.siem.transmitNow>>);
      try {
        await freshStepUp();
        const recentSiem = Browser.ok(await confirm(p2));
        expect(recentSiem.evidence.summary).toBe("delivered_not_counted");
        expect(recentSiem.evidence.notCounted).toEqual({ mail: 0, siem: 1 });
        await freshStepUp();
        Browser.ok(await admin.browser.mutate("factoryReset.cancel", { runId: recentSiem.runId }));
      } finally {
        transmit.mockRestore();
      }
      // (3) Older than 24 hours, the same destination is independent.
      sys.clock.advance(25 * 3_600_000);
      await signInAgain();
      const p3 = await preview();
      expect(p3.evidence).toMatchObject({ independence: "independent", offBoxEvidence: true });
      expect(p3.requiredAcknowledgements).not.toContain("no_off_box_evidence");
      // (4) L-L: an edit of that older destination (endpoint changed) makes it recent again.
      await sys.t.db.transaction((tx) => emitter.record({
        category: "admin", eventName: "siem.destination.updated", action: "update", outcome: "completed",
        resource: { type: "siem_destination", publicId: NEW_DEST }, attributes: { endpoint_changed: true, enabled: true },
      }, tx));
      expect((await preview()).evidence).toMatchObject({ independence: "only_recent_channels", offBoxEvidence: false });
      sys.clock.advance(25 * 3_600_000);
      await signInAgain();
      // (5) N-q: an older administrator reactivated in the last 24 hours is not independent either.
      await sys.t.pool.query("UPDATE siem_destinations SET enabled = 0 WHERE public_id = ?", [NEW_DEST]);
      await sys.t.pool.query("UPDATE users SET status = 'active', status_changed_at = ? WHERE public_id = ?", [sys.clock.now(), OLD_ADMIN]);
      expect((await preview()).evidence).toMatchObject({ otherRecipients: 1, independence: "only_recent_channels" });
    } finally {
      route.mockRestore(); send.mockRestore();
      await sys.t.pool.query("DELETE FROM siem_destinations WHERE public_id = ?", [NEW_DEST]);
      await sys.t.pool.query("UPDATE users SET status = 'deactivated' WHERE public_id = ?", [NEW_ADMIN]);
      await sys.t.pool.query("UPDATE users SET status = 'active' WHERE public_id = ?", [OLD_ADMIN]);
    }
  });
});
