/**
 * Increment 25, checkpoint 2: the factory-reset run through the assembled system (real MySQL, real HTTP stack, fake
 * clock): start, bounded steps, lease takeover, a failed step and its resume, completion, abandon, and
 * MANIFEST_CHANGED. SYNTHETIC data only (example.test).
 */
import { spawnSync } from "node:child_process";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { RUNNER_LIMITS, STEP_BUDGET_MS } from "../../server/modules/factoryReset/runner.js";
import { FACTORY_RESET_STAGES } from "../../server/modules/factoryReset/schema.js";
import { FINGERPRINT_VOLATILE, takeInventory } from "../../server/modules/factoryReset/inventory.js";
import { TABLE_MANIFEST } from "../../server/modules/factoryReset/manifest.js";
import { ulid } from "../../server/core/ids.js";
import { describeOpenRun, releaseFactoryReset } from "../../scripts/ops/lib/factoryResetRelease.js";
import {
  HOST, bootstrapAdmin, Browser, createSystem, enrolTotp, linkToken, nextTotpStep, registerCustomer, stepUp, STRONG_PASSWORD, totpCode,
  type ReadyAdmin, type System,
} from "./harness.js";

let sys: System;
let admin: ReadyAdmin;

type Preview = { previewToken: string; requiredAcknowledgements: string[] };
type Run = {
  runId: string; state: string; stage: string | null; stageIndex: number; lastReasonCode: string | null; abandonedBy: string | null;
  removed: { category: string; count: number }[]; can: { cancel: boolean; start: boolean; continue: boolean; abandon: boolean };
  lease: { held: boolean; byYou: boolean }; external: { label: string; count: number | null }[];
};

const STAFF_EMAIL = "apollo.staff@example.test";
const CUSTOMER_EMAIL = "hera.example@example.test";

async function freshStepUp(browser = admin.browser) {
  Browser.ok(await stepUp(sys, browser, admin.password, admin.secret));
}

async function count(query: string, params: unknown[] = []): Promise<number> {
  const [rows] = await sys.t.pool.query(query, params);
  return Number((rows as { n: number }[])[0]!.n);
}

/** A second browser for the same administrator (another session). */
async function signInAgain(): Promise<Browser> {
  const browser = sys.browser();
  Browser.ok(await browser.mutate("identity.signIn", { email: admin.email, password: admin.password }));
  nextTotpStep(sys.clock);
  Browser.ok(await browser.mutate("assurance.challenge", { method: "totp", code: totpCode(admin.secret, sys.clock) }));
  return browser;
}

/** Preview, confirm, and let the waiting period pass. Returns the run id. */
async function confirmAndWait(options = { staff: false, backups: false, configuration: false }): Promise<string> {
  await freshStepUp();
  const p = Browser.ok(await admin.browser.mutate<Preview>("factoryReset.preview", { options }));
  await freshStepUp();
  const acknowledgements = Object.fromEntries(p.requiredAcknowledgements.map((key) => [key, true]));
  const run = Browser.ok(await admin.browser.mutate<Run>("factoryReset.confirm", {
    previewToken: p.previewToken, confirmationHost: HOST, acknowledgements,
  }));
  expect(run.state).toBe("scheduled");
  return run.runId;
}

/** Rate limits are per 5 minutes of the fake clock; keep each burst of continue calls inside a fresh window. */
async function continueUntilDone(runId: string, browser = admin.browser): Promise<Run> {
  for (let i = 0; i < 40; i += 1) {
    const run = Browser.ok(await browser.mutate<Run>("factoryReset.continue", { runId }));
    if (run.state !== "running") return run;
  }
  throw new Error("run did not finish");
}

beforeAll(async () => {
  sys = await createSystem();
  admin = await bootstrapAdmin(sys, "zeus.greene@example.test");
  await registerCustomer(sys, CUSTOMER_EMAIL, "Hera Example");
  await freshStepUp();
  Browser.ok(await admin.browser.mutate("identity.admin.staff.create", { email: STAFF_EMAIL, name: "Apollo Staff", role: "staff" }));
  const [invite] = await sys.inbox(STAFF_EMAIL);
  const staff = sys.browser();
  Browser.ok(await staff.mutate("identity.activateAccount", { token: linkToken(invite!.text), password: STRONG_PASSWORD }));
  Browser.ok(await staff.mutate("identity.signIn", { email: STAFF_EMAIL, password: STRONG_PASSWORD }));
  await enrolTotp(sys, staff);
  await freshStepUp();
  Browser.ok(await admin.browser.mutate("jobs.admin.setMaintenance", { active: true, expectedActive: false }));
  await sys.drainJobs();
  const current = Browser.ok(await admin.browser.query<{ version: number }>("jobs.admin.customerMaintenance"));
  Browser.ok(await admin.browser.mutate("jobs.admin.setCustomerMaintenance", {
    enabled: true, message: "Planned maintenance.", startsAt: null, endsAt: null, expectedVersion: current.version,
  }));
}, 180_000);
afterAll(async () => sys?.close());
afterEach(() => { RUNNER_LIMITS.stepBudgetMs = STEP_BUDGET_MS; vi.restoreAllMocks(); });

describe("factory reset, checkpoint 2 (the run)", () => {
  it("start refuses inside the waiting period and with a step-up older than the confirm", async () => {
    // The first confirm on this server, with no earlier confirm (refused or not): it must succeed (B12.10).
    expect(await count("SELECT COUNT(*) AS n FROM audit_events WHERE event_name LIKE 'platform.factory_reset.%'")).toBe(0);
    const runId = await confirmAndWait({ staff: true, backups: false, configuration: false });
    await freshStepUp();
    expect((await admin.browser.mutate("factoryReset.start", { runId })).error?.safe.reasonCode).toBe("WINDOW_OPEN");
    sys.clock.advance(11 * 60_000);
    admin = { ...admin, browser: await signInAgain() };
    // The step-up of the new sign-in is fresh but must also be newer than the confirm: it is. Make it stale instead.
    sys.clock.advance(3 * 60_000);
    expect((await admin.browser.mutate("factoryReset.start", { runId })).error?.safe.reasonCode).toBe("STEP_UP_REQUIRED");
    expect(await count("SELECT COUNT(*) AS n FROM factory_reset_runs WHERE started_at IS NOT NULL")).toBe(0);
  });

  it("runs unit by unit, survives a failed step and a lease takeover, and completes with an honest report", async () => {
    const [[run]] = (await sys.t.pool.query("SELECT public_id AS runId FROM factory_reset_runs WHERE active_slot = 1")) as unknown as [[{ runId: string }]];
    const runId = run!.runId;
    const customerId = await count("SELECT id AS n FROM users WHERE role = 'customer' LIMIT 1");
    const staffId = await count("SELECT id AS n FROM users WHERE role = 'staff' LIMIT 1");
    expect(await count("SELECT COUNT(*) AS n FROM user_sessions WHERE user_id = ? AND revoked_at IS NULL", [customerId])).toBeGreaterThan(0);

    // One unit per call: the run is running, and only the lease holder may continue it.
    RUNNER_LIMITS.stepBudgetMs = 0;
    await freshStepUp();
    const started = Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId }));
    expect(started.state).toBe("running");
    expect(started.can).toMatchObject({ cancel: false, continue: true, abandon: false });
    expect(started.lease).toEqual(expect.objectContaining({ held: true, byYou: true }));
    expect(await sys.audit({ eventName: "platform.factory_reset.started" })).toHaveLength(1);
    // revoke_sessions ends every other session, the actor's own excepted (N-p).
    for (let i = 0; i < 3; i += 1) Browser.ok(await admin.browser.mutate<Run>("factoryReset.continue", { runId }));
    expect(await count("SELECT COUNT(*) AS n FROM user_sessions WHERE user_id IN (?, ?) AND revoked_at IS NULL", [customerId, staffId])).toBe(0);
    Browser.ok(await admin.browser.query("identity.me"));

    // A second session cannot take a live lease. (revoke_sessions ended every earlier session but this one, so the
    // administrator signs in again; the holder's next unit renews its lease meanwhile.)
    const other = await signInAgain();
    Browser.ok(await admin.browser.mutate<Run>("factoryReset.continue", { runId }));
    await freshStepUp(other);
    expect((await other.mutate("factoryReset.continue", { runId })).error?.safe.reasonCode).toBe("LEASE_HELD");

    // A failed step leaves the run failed, continuable and abandonable; nothing is reported removed twice.
    const erase = vi.spyOn(sys.container.services.identity, "eraseCustomerRefsInTx").mockRejectedValueOnce(new Error("synthetic crash"));
    RUNNER_LIMITS.stepBudgetMs = STEP_BUDGET_MS;
    const failed = Browser.ok(await admin.browser.mutate<Run>("factoryReset.continue", { runId }));
    erase.mockRestore();
    expect(failed).toMatchObject({ state: "failed", stage: "customer_ids", lastReasonCode: "STEP_FAILED" });
    expect(failed.can).toMatchObject({ continue: true, abandon: true });
    expect(await sys.audit({ eventName: "platform.factory_reset.stage_failed" })).toHaveLength(1);
    expect(await sys.container.services.factoryReset.gate.isHeld()).toBe(true);

    // Resuming a failed run needs a fresh step-up; the other session takes the lease over.
    sys.clock.advance(5 * 60_000 + 1);
    expect((await other.mutate("factoryReset.continue", { runId })).error?.safe.reasonCode).toBe("STEP_UP_REQUIRED");
    await freshStepUp(other);
    RUNNER_LIMITS.stepBudgetMs = 0;
    const resumed = Browser.ok(await other.mutate<Run>("factoryReset.continue", { runId }));
    expect(resumed.state).toBe("running");
    expect(resumed.lease.byYou).toBe(true);
    expect(await sys.audit({ eventName: "platform.factory_reset.continued" })).toHaveLength(1);
    // The first session's lease is gone: it may not continue while the new holder's lease is live.
    expect((await admin.browser.mutate("factoryReset.continue", { runId })).error?.safe.reasonCode).toBe("LEASE_HELD");

    RUNNER_LIMITS.stepBudgetMs = STEP_BUDGET_MS;
    const done = await continueUntilDone(runId, other);
    expect(done.state).toBe("completed");
    expect(done.stageIndex).toBe(FACTORY_RESET_STAGES.length - 1);
    expect(await sys.container.services.factoryReset.gate.isHeld()).toBe(false);
    const removed = Object.fromEntries(done.removed.map((l) => [l.category, l.count]));
    expect(removed.customers).toBe(1);
    expect((removed.staff ?? 0) + (removed.staff_erased_in_place ?? 0)).toBe(1);
    expect(done.external.length).toBeGreaterThan(0);

    // Accounts: the customer is a FACTORY_RESET tombstone; staff is gone or erased in place; the administrator stays.
    const [[customer]] = (await sys.t.pool.query("SELECT status, status_reason_code AS reason, password_hash AS pw, customer_ref AS ref FROM users WHERE id = ?", [customerId])) as unknown as [[{ status: string; reason: string; pw: string | null; ref: string | null }]];
    expect(customer).toEqual({ status: "deactivated", reason: "FACTORY_RESET", pw: null, ref: null });
    expect(await count("SELECT COUNT(*) AS n FROM users WHERE id = ? AND COALESCE(status_reason_code, '') <> 'FACTORY_RESET'", [staffId])).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'")).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM customer_ref_reservations WHERE reference NOT LIKE 'erased:%'")).toBe(0);
    for (const table of ["user_sessions", "identity_tokens", "assurance_accounts", "identity_sign_in_events"]) {
      expect(await count(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id IN (?, ?)`, [customerId, staffId]), table).toBe(0);
    }
    // The administrator's own factors and the session that ran the reset survive.
    expect(await count("SELECT COUNT(*) AS n FROM assurance_accounts a JOIN users u ON u.id = a.user_id WHERE u.role = 'admin'")).toBe(1);
    Browser.ok(await other.query("identity.me"));

    // Audit: one stage_completed per stage, then completed; the chain still verifies.
    expect(await sys.audit({ eventName: "platform.factory_reset.stage_completed" })).toHaveLength(FACTORY_RESET_STAGES.length);
    expect(await sys.audit({ eventName: "platform.factory_reset.completed" })).toHaveLength(1);
    expect((await sys.container.services.auditCenter.verifyChain()).ok).toBe(true);
    // The "reset finished" notice is queued for the administrator after the mail history was removed.
    expect(await count("SELECT COUNT(*) AS n FROM mail_outbox WHERE template = 'factory_reset.finished'")).toBe(1);
  });

  it("a new customer after the reset gets a customer ID that was never issued before", async () => {
    const browser = sys.browser();
    const refused = await browser.mutate("identity.register", { email: "iris.new@example.test", name: "Iris New", password: STRONG_PASSWORD });
    // Customer maintenance is still on after a reset (maintenance stays on until the administrator lifts it).
    expect(refused.error).toBeTruthy();
    await freshStepUp();
    const current = Browser.ok(await admin.browser.query<{ version: number }>("jobs.admin.customerMaintenance"));
    Browser.ok(await admin.browser.mutate("jobs.admin.setCustomerMaintenance", {
      enabled: false, message: "", startsAt: null, endsAt: null, expectedVersion: current.version,
    }));
    Browser.ok(await admin.browser.mutate("jobs.admin.setMaintenance", { active: false, expectedActive: true }));
    await registerCustomer(sys, "iris.new@example.test", "Iris New");
    const [refs] = await sys.t.pool.query("SELECT reference FROM customer_ref_reservations ORDER BY id");
    const values = (refs as { reference: string }[]).map((r) => r.reference);
    expect(new Set(values).size).toBe(values.length);
    await freshStepUp();
    Browser.ok(await admin.browser.mutate("jobs.admin.setMaintenance", { active: true, expectedActive: false }));
    await sys.drainJobs();
    const again = Browser.ok(await admin.browser.query<{ version: number }>("jobs.admin.customerMaintenance"));
    Browser.ok(await admin.browser.mutate("jobs.admin.setCustomerMaintenance", {
      enabled: true, message: "Planned maintenance.", startsAt: null, endsAt: null, expectedVersion: again.version,
    }));
  });

  it("abandon: refused while the lease is live and with a wrong host; a paused run is abandoned and the gate released", async () => {
    sys.clock.advance(5 * 60_000 + 1);
    const runId = await confirmAndWait();
    sys.clock.advance(11 * 60_000);
    admin = { ...admin, browser: await signInAgain() };
    RUNNER_LIMITS.stepBudgetMs = 0;
    await freshStepUp();
    const started = Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId }));
    expect(started.state).toBe("running");
    expect((await admin.browser.mutate("factoryReset.abandon", { runId, confirmationHost: HOST })).error?.safe.reasonCode).toBe("LEASE_HELD");
    sys.clock.advance(61_000);
    const paused = Browser.ok(await admin.browser.query<Run>("factoryReset.current"));
    expect(paused.state).toBe("paused");
    expect(paused.can).toMatchObject({ continue: true, abandon: true });
    await freshStepUp();
    expect((await admin.browser.mutate("factoryReset.abandon", { runId, confirmationHost: "elsewhere.example.test" })).error?.safe.reasonCode)
      .toBe("CONFIRMATION_MISMATCH");
    const abandoned = Browser.ok(await admin.browser.mutate<Run>("factoryReset.abandon", { runId, confirmationHost: HOST }));
    expect(abandoned).toMatchObject({ state: "abandoned", abandonedBy: "administrator" });
    expect(await sys.container.services.factoryReset.gate.isHeld()).toBe(false);
    expect(await sys.audit({ eventName: "platform.factory_reset.abandoned" })).toHaveLength(1);
    // Maintenance stays on.
    const banner = Browser.ok(await admin.browser.query<{ active?: boolean; maintenance?: { active: boolean } }>("jobs.admin.maintenance"));
    expect(JSON.stringify(banner)).toContain("true");
  });

  it("continue refuses MANIFEST_CHANGED when the running release has a different manifest", async () => {
    sys.clock.advance(5 * 60_000 + 1);
    const runId = await confirmAndWait();
    sys.clock.advance(11 * 60_000);
    admin = { ...admin, browser: await signInAgain() };
    RUNNER_LIMITS.stepBudgetMs = 0;
    await freshStepUp();
    Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId }));
    await sys.t.pool.query("UPDATE factory_reset_runs SET manifest_version = ? WHERE public_id = ?", ["0".repeat(32), runId]);
    expect((await admin.browser.mutate("factoryReset.continue", { runId })).error?.safe.reasonCode).toBe("MANIFEST_CHANGED");
    sys.clock.advance(61_000);
    await freshStepUp();
    Browser.ok(await admin.browser.mutate<Run>("factoryReset.abandon", { runId, confirmationHost: HOST }));
  });

  it("A4 host release: refuses without a terminal, a wrong host or a missing ABANDON; releases a started run and keeps maintenance on", async () => {
    // No TTY (piped stdin and stdout): usage refusal before any configuration or database access.
    const piped = spawnSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/ops/factory-reset-release.ts"], {
      input: "", encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH ?? "" },
    });
    expect(piped.status).toBe(64);
    expect(piped.stderr).toContain("private interactive terminal");

    sys.clock.advance(5 * 60_000 + 1);
    const runId = await confirmAndWait();
    sys.clock.advance(11 * 60_000);
    admin = { ...admin, browser: await signInAgain() };
    RUNNER_LIMITS.stepBudgetMs = 0;
    await freshStepUp();
    Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId }));
    const services = sys.container.services;
    expect((await describeOpenRun(services))?.runId).toBe(runId);
    await expect(releaseFactoryReset(services, "elsewhere.example.test", "ABANDON")).rejects.toMatchObject({ reasonCode: "HOST_RELEASE_CONFIRMATION_MISMATCH" });
    await expect(releaseFactoryReset(services, HOST, "abandon please")).rejects.toMatchObject({ reasonCode: "HOST_RELEASE_CONFIRMATION_MISMATCH" });
    expect(await services.factoryReset.gate.isHeld()).toBe(true);
    // A live lease does not stop the host release: it is the way out when the web cannot continue (A4).
    const released = await releaseFactoryReset(services, HOST.toUpperCase(), "ABANDON");
    expect(released).toMatchObject({ runId, noticesQueued: expect.any(Number) });
    expect(released.noticesQueued).toBeGreaterThan(0);
    expect(await services.factoryReset.gate.isHeld()).toBe(false);
    const view = Browser.ok(await admin.browser.query<Run>("factoryReset.report", { runId }));
    expect(view).toMatchObject({ state: "abandoned", abandonedBy: "host_operator", lastReasonCode: "HOST_RELEASE" });
    const [event] = (await sys.audit({ eventName: "platform.factory_reset.abandoned" })).filter((e) => e.reasonCode === "HOST_RELEASE");
    expect(event).toMatchObject({ severityText: "FATAL", actorRole: "system" });
    expect(await count("SELECT COUNT(*) AS n FROM mail_outbox WHERE template = 'factory_reset.abandoned'")).toBe(released.noticesQueued);
    expect(await count("SELECT COUNT(*) AS n FROM job_maintenance WHERE active = 1")).toBe(1);
    await expect(releaseFactoryReset(services, HOST, "ABANDON")).rejects.toMatchObject({ reasonCode: "HOST_RELEASE_INELIGIBLE" });
  });
  it("fingerprint: the administrator's own requests between preview and confirm never move it; removable data does", async () => {
    const options = { staff: true, backups: false, configuration: false };
    // Every table with its row count and MAX(id), to name exactly what the administrator's requests write.
    const snapshot = async () => {
      const [tables] = await sys.t.pool.query(
        "SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'");
      const out = new Map<string, string>();
      for (const { t } of tables as { t: string }[]) {
        const [cols] = await sys.t.pool.query("SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'id'", [t]);
        const hasId = Number((cols as { n: number }[])[0]!.n) > 0;
        const [r] = await sys.t.pool.query(`SELECT COUNT(*) AS n${hasId ? ", COALESCE(MAX(id), 0) AS m" : ""} FROM \`${t}\``);
        const row = (r as { n: number; m?: number }[])[0]!;
        out.set(t, `${row.n}:${row.m ?? "-"}`);
      }
      return out;
    };
    await freshStepUp();
    const p = Browser.ok(await admin.browser.mutate<Preview>("factoryReset.preview", { options }));
    const before = await snapshot();
    const fingerprintBefore = (await takeInventory(sys.t.db, options)).fingerprint;
    // What an administrator does between preview and confirm: reads, a step-up, a second preview, a refused confirm.
    Browser.ok(await admin.browser.query("identity.me"));
    Browser.ok(await admin.browser.query("factoryReset.readiness"));
    Browser.ok(await admin.browser.query("factoryReset.current"));
    await freshStepUp();
    Browser.ok(await admin.browser.mutate<Preview>("factoryReset.preview", { options }));
    expect((await admin.browser.mutate("factoryReset.confirm", { previewToken: p.previewToken, confirmationHost: "elsewhere.example.test", acknowledgements: {} }))
      .error?.safe.reasonCode).toBe("CONFIRMATION_MISMATCH");
    const after = await snapshot();
    const changed = [...after.keys()].filter((t) => before.get(t) !== after.get(t)).sort();
    // Each written table is KEEP (audit), or one of the short explicit volatile list; nothing else.
    for (const table of changed) {
      expect(TABLE_MANIFEST[table]?.class === "KEEP" || FINGERPRINT_VOLATILE.has(table), `${table} written between preview and confirm`).toBe(true);
    }
    expect((await takeInventory(sys.t.db, options)).fingerprint).toBe(fingerprintBefore);
    // Guard: if a volatile table were fingerprinted again, a new counter row would move the fingerprint.
    await sys.t.pool.query("INSERT INTO http_rate_limit_counters (category, slot, hits, reset_at) VALUES ('auth_high_risk', 4000000001, 1, ?)", [sys.clock.now()]);
    expect((await takeInventory(sys.t.db, options)).fingerprint).toBe(fingerprintBefore);
    expect([...FINGERPRINT_VOLATILE].sort()).toEqual(["api_rate_windows", "http_rate_limit_counters"]);

    // A real change to removable data (a customer created after the preview) still moves it: confirm refuses.
    await freshStepUp();
    const p2 = Browser.ok(await admin.browser.mutate<Preview>("factoryReset.preview", { options }));
    const publicId = ulid(sys.clock.now().getTime());
    const email = "iris.extra@example.test";
    const { crypto } = sys.container.services;
    await sys.t.pool.query("INSERT INTO users (public_id, role, status, email_enc, email_index, name_enc) VALUES (?, 'customer', 'active', ?, ?, ?)", [
      publicId, crypto.encrypt(email, `users.email:${publicId}`), crypto.blindIndex(email, "users.email"), crypto.encrypt("Iris Extra", `users.name:${publicId}`),
    ]);
    try {
      expect((await takeInventory(sys.t.db, options)).fingerprint).not.toBe(fingerprintBefore);
      await freshStepUp();
      const acknowledgements = Object.fromEntries(p2.requiredAcknowledgements.map((key) => [key, true]));
      expect((await admin.browser.mutate("factoryReset.confirm", { previewToken: p2.previewToken, confirmationHost: HOST, acknowledgements }))
        .error?.safe.reasonCode).toBe("PREVIEW_STALE");
    } finally {
      await sys.t.pool.query("DELETE FROM users WHERE public_id = ?", [publicId]);
    }
    expect(await sys.container.services.factoryReset.gate.isHeld()).toBe(false);
  });

});
