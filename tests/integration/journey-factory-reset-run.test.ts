/**
 * Increment 25, checkpoint 2: the factory-reset run through the assembled system (real MySQL, real HTTP stack, fake
 * clock): start, bounded steps, lease takeover, a failed step and its resume, completion, abandon, and
 * MANIFEST_CHANGED. SYNTHETIC data only (example.test).
 */
import { spawnSync } from "node:child_process";
import { chmod, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ACCOUNT_BATCH, BACKUPS_DELETED, BACKUPS_KEPT, BACKUPS_NOT_DELETED, BACKUPS_NOT_DELETED_NOTHING_ERASED,
  BACKUPS_PENDING_DELETE, BACKUPS_PENDING_DELETE_NOTHING_ERASED, CONFIGURATION_RESET_MAIL_NOTICE,
  CONFIGURATION_RESET_NOTICE, DELETE_BATCH, LEASE_MS, MAIL_SETTINGS_RESET, MAIL_SETTINGS_RESET_PREVIEW,
  NOTICES_QUEUED, NOTICES_QUEUED_MAIL_READY, RUNNER_LIMITS, SEAL_ATTEMPTS, SEAL_LOCK_WAIT_TIMEOUT_SEC,
  SEAL_RETRY_BUDGET_MS, SIEM_SPOOL_INCOMPLETE_TEXT, STEP_BUDGET_MS, backupsPartlyDeletedInProgressNotice,
  backupsPartlyDeletedNotice, createRunner,
} from "../../server/modules/factoryReset/runner.js";
import { DomainError } from "../../server/core/errors.js";
import { CATEGORIES } from "../../server/modules/factoryReset/categories.js";
import { HELD_SQL, HELD_SQL_DB_CLOCK, isHeld } from "../../server/modules/factoryReset/gate.js";
import { REASON_TEXT } from "../../server/modules/factoryReset/service.js";
import { FACTORY_RESET_STAGES } from "../../server/modules/factoryReset/schema.js";
import { ATOMIC_GROUP_MAX_ROWS, FINGERPRINT_VOLATILE, takeInventory } from "../../server/modules/factoryReset/inventory.js";
import { CONFIGURATION_ATOMIC_GROUP_SPECS, CONFIGURATION_PREREQUISITES, STAGE_TABLES, TABLE_MANIFEST } from "../../server/modules/factoryReset/manifest.js";
import { ulid } from "../../server/core/ids.js";
import { createObjectStorage } from "../../server/modules/files/storage.js";
import { MAIL_CAPTURE } from "../../server/modules/jobs/mail.js";
import { readSetting } from "../../server/modules/platform/settingsRegistry.js";
import { silentLogger } from "../helpers/fakes.js";
import { syntheticAuthenticator } from "../../server/modules/assurance/webauthn.test-fixture.js";
import { describeOpenRun, releaseFactoryReset } from "../../scripts/ops/lib/factoryResetRelease.js";
import {
  HOST, bootstrapAdmin, Browser, createSystem, enrolTotp, linkToken, nextTotpStep, registerCustomer, stepUp, STRONG_PASSWORD, totpCode,
  type ReadyAdmin, type System,
} from "./harness.js";

let sys: System;
let admin: ReadyAdmin;

type Preview = {
  previewToken: string; requiredAcknowledgements: string[]; mailSettingsReset: boolean; mailSettingsResetNotice: string | null;
  backupsNotice: string;
};
type Run = {
  runId: string; state: string; stage: string | null; stageIndex: number; lastReasonCode: string | null; plainStatus?: string; abandonedBy: string | null;
  removed: { category: string; count: number }[]; can: { cancel: boolean; start: boolean; continue: boolean; abandon: boolean };
  lease: { held: boolean; byYou: boolean }; external: { label: string; count: number | null }[]; notices: string[];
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
  // Lead 3:13 PM + N-25av: the option iii preview says in preview tense before confirm that completion notices need mail set up again.
  expect(p.mailSettingsReset).toBe(options.configuration);
  expect(p.mailSettingsResetNotice).toBe(options.configuration ? MAIL_SETTINGS_RESET_PREVIEW : null);
  // N-25t: the preview says what the backups choice leaves behind.
  expect(p.backupsNotice).toBe(options.backups ? BACKUPS_DELETED : BACKUPS_KEPT);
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
afterEach(() => {
  Object.assign(RUNNER_LIMITS, {
    stepBudgetMs: STEP_BUDGET_MS,
    accountDeleteBatch: DELETE_BATCH,
    accountUnits: ACCOUNT_BATCH,
    atomicGroupMaxRows: ATOMIC_GROUP_MAX_ROWS,
    sealLockWaitTimeoutSec: SEAL_LOCK_WAIT_TIMEOUT_SEC,
  });
  vi.restoreAllMocks();
});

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
    expect(await count("SELECT COUNT(*) AS n FROM users WHERE id = ? AND NOT (status_reason_code <=> 'FACTORY_RESET' AND purge_started_at IS NOT NULL)", [staffId])).toBe(0);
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
    // L-25af: the host release reports the same closed backups outcome (backups not requested here: kept).
    expect(event!.attributes).toMatchObject({ stage: expect.any(String), backups_outcome: "kept" });
    expect(await count("SELECT COUNT(*) AS n FROM mail_outbox WHERE template = 'factory_reset.abandoned'")).toBe(released.noticesQueued);
    expect(await count("SELECT COUNT(*) AS n FROM job_maintenance WHERE active = 1")).toBe(1);
    await expect(releaseFactoryReset(services, HOST, "ABANDON")).rejects.toMatchObject({ reasonCode: "HOST_RELEASE_INELIGIBLE" });
  });
  it("fingerprint: the administrators' own requests and rows between preview and confirm never move it; removable data does (B12.10, L-M)", async () => {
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

    // L-M regression, one confirm per step-up method the server allows an administrator, against the real
    // database-backed rate limiter. The e-mail code is not one: no administrator can hold the e-mail method (B10.4).
    const adminId = await count("SELECT id AS n FROM users WHERE public_id = ?", [admin.publicId]);
    const insertSession = (userId: number) => {
      const sid = ulid(sys.clock.now().getTime());
      const t = sys.clock.now();
      return sys.t.pool.query(`INSERT INTO user_sessions (public_id, user_id, token_hash, csrf_secret_enc, authenticated_at, last_seen_at, absolute_expires_at)
        VALUES (?, ?, ?, 'synthetic', ?, ?, ?)`, [sid, userId, sid.toLowerCase().padEnd(64, "0"), t, t, new Date(t.getTime() + 3_600_000)]);
    };
    const confirmThenCancel = async (between: () => Promise<void>) => {
      await freshStepUp();
      const pv = Browser.ok(await admin.browser.mutate<Preview>("factoryReset.preview", { options }));
      await between();
      const acks = Object.fromEntries(pv.requiredAcknowledgements.map((key) => [key, true]));
      const confirmed = Browser.ok(await admin.browser.mutate<Run>("factoryReset.confirm", { previewToken: pv.previewToken, confirmationHost: HOST, acknowledgements: acks }));
      expect(confirmed.state).toBe("scheduled");
      await freshStepUp();
      Browser.ok(await admin.browser.mutate("factoryReset.cancel", { runId: confirmed.runId }));
      expect(await sys.container.services.factoryReset.gate.isHeld()).toBe(false);
    };

    // (a) Authenticator code step-up between preview and confirm.
    await confirmThenCancel(() => freshStepUp());

    // (b) Passkey step-up between preview and confirm: the real WebAuthn ceremony (begin writes a step_up row to
    // assurance_challenges, a REMOVE_OWNED table; before L-M this made confirm refuse PREVIEW_STALE every time).
    const device = syntheticAuthenticator(sys.config.canonicalOrigin);
    await freshStepUp();
    const reg = Browser.ok(await admin.browser.mutate<{ challengeId: string; options: { challenge: string } }>("assurance.beginPasskeyRegistration"));
    Browser.ok(await admin.browser.mutate("assurance.finishPasskeyRegistration", {
      challengeId: reg.challengeId, response: device.registration(reg.options.challenge), name: "Synthetic key",
    }));
    let counter = 1;
    const passkeyStepUp = async () => {
      sys.clock.advance(1_000); // the step-up must be later than the preview's issuedAt; TOTP step-ups advance the clock themselves
      const begin = Browser.ok(await admin.browser.mutate<{ challengeId: string; options: { challenge: string } }>(
        "assurance.beginPasskeyAuthentication", { purpose: "step_up" }));
      counter += 1;
      Browser.ok(await admin.browser.mutate("assurance.stepUp", {
        password: admin.password, factor: { method: "passkey", challengeId: begin.challengeId, response: device.authentication(begin.options.challenge, counter) },
      }));
    };
    await confirmThenCancel(passkeyStepUp);

    // (c) A second administrator signing in for real between preview and confirm (user_sessions,
    // identity_sign_in_events and assurance rows of a kept account).
    const second = { email: "athena.second@example.test", password: STRONG_PASSWORD, secret: "" };
    await sys.t.db.transaction((tx) => sys.container.services.identity.provisionLocalAccount({
      email: second.email, name: "Athena Second", role: "admin", password: second.password, mustChangePassword: false,
    }, { tx, reason: "demo_seed" }));
    const enrolBrowser = sys.browser();
    Browser.ok(await enrolBrowser.mutate("identity.signIn", { email: second.email, password: second.password }));
    second.secret = (await enrolTotp(sys, enrolBrowser)).secret;
    await confirmThenCancel(async () => {
      const secondBrowser = sys.browser();
      Browser.ok(await secondBrowser.mutate("identity.signIn", { email: second.email, password: second.password }));
      nextTotpStep(sys.clock);
      Browser.ok(await secondBrowser.mutate("assurance.challenge", { method: "totp", code: totpCode(second.secret, sys.clock) }));
      await freshStepUp();
    });
    // The second administrator stays out of the later tests' way.
    await sys.t.pool.query("UPDATE users SET status = 'suspended' WHERE email_index = ?", [sys.container.services.crypto.blindIndex(second.email, "users.email")]);
    expect(adminId).toBeGreaterThan(0);

    // A new session of an account the run removes (a customer) is part of the plan: confirm refuses PREVIEW_STALE.
    const customerId = await count("SELECT id AS n FROM users WHERE role = 'customer' AND status = 'active' ORDER BY id DESC LIMIT 1");
    await freshStepUp();
    const p4 = Browser.ok(await admin.browser.mutate<Preview>("factoryReset.preview", { options }));
    await insertSession(customerId);
    await freshStepUp();
    const ack4 = Object.fromEntries(p4.requiredAcknowledgements.map((key) => [key, true]));
    expect((await admin.browser.mutate("factoryReset.confirm", { previewToken: p4.previewToken, confirmationHost: HOST, acknowledgements: ack4 }))
      .error?.safe.reasonCode).toBe("PREVIEW_STALE");
  });

  it("option ii and L-N: local archives are removed, off-site records stay, and an object a kept row still names survives", async () => {
    const storage = createObjectStorage({ config: { storageDir: sys.config.storageDir }, logger: silentLogger });
    const now = sys.clock.now();
    const adminId = await count("SELECT id AS n FROM users WHERE public_id = ?", [admin.publicId]);
    // One local archive with an off-site copy record.
    const archiveKey = storage.newKey("backups");
    await storage.put(archiveKey, Buffer.from("synthetic archive"));
    const archiveId = ulid(now.getTime() + 1);
    await sys.t.pool.query(`INSERT INTO backup_archives (public_id, state, installation_id, release_ref, storage_key, created_at, updated_at)
      VALUES (?, 'completed', 'synthetic-installation', 'synthetic', ?, ?, ?)`, [archiveId, archiveKey, now, now]);
    const backupId = await count("SELECT id AS n FROM backup_archives WHERE public_id = ?", [archiveId]);
    await sys.t.pool.query(`INSERT INTO backup_remote_copies (public_id, backup_id, connection_public_id, provider_kind, connection_name, object_name, archive_sha256)
      VALUES (?, ?, 'conn-synthetic', 'sftp', 'Off-site (synthetic)', 'rp-backup-synthetic.tar', ?)`, [ulid(now.getTime() + 2), backupId, "b".repeat(64)]);
    const remoteBefore = (await sys.t.pool.query("SELECT * FROM backup_remote_copies ORDER BY id"))[0];
    // One object named by a removed row (a finished portable export) and by a kept row (a branding image, kept
    // without option iii); and one object named only by the removed row.
    const shared = storage.newKey("files");
    await storage.put(shared, Buffer.from("synthetic shared object"));
    const onlyRemoved = storage.newKey("exports");
    await storage.put(onlyRemoved, Buffer.from("synthetic export"));
    for (const [i, key] of [shared, onlyRemoved].entries()) {
      await sys.t.pool.query(`INSERT INTO portable_exports (public_id, requested_by, requester_public_id, requester_session_id, state, selection, storage_key, expires_at)
        VALUES (?, ?, ?, 'synthetic-session', 'completed', 'all', ?, ?)`, [ulid(now.getTime() + 10 + i), adminId, admin.publicId, key, new Date(now.getTime() + 86_400_000)]);
    }
    await sys.t.pool.query(`INSERT INTO platform_presentation_images (public_id, storage_key, mime_type, byte_size, sha256, width, height)
      VALUES (?, ?, 'image/png', 23, ?, 1, 1)`, [ulid(now.getTime() + 20), shared, "c".repeat(64)]);

    const runId = await confirmAndWait({ staff: false, backups: true, configuration: false });
    sys.clock.advance(11 * 60_000);
    await freshStepUp();
    const started = Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId }));
    const done = started.state === "running" ? await continueUntilDone(runId) : started; // a full step budget may finish in start
    expect(done.state).toBe("completed");

    await expect(storage.stat(archiveKey)).resolves.toBeNull();
    expect((await sys.t.pool.query("SELECT storage_key AS k, reason_code AS r FROM backup_archives WHERE public_id = ?", [archiveId]))[0])
      .toEqual([{ k: null, r: "FACTORY_RESET_PURGED" }]);
    expect((await sys.t.pool.query("SELECT * FROM backup_remote_copies ORDER BY id"))[0]).toEqual(remoteBefore);
    expect(await count("SELECT COUNT(*) AS n FROM portable_exports")).toBe(0);
    await expect(storage.stat(shared)).resolves.not.toBeNull(); // L-N: the kept branding row still names it
    await expect(storage.stat(onlyRemoved)).resolves.toBeNull();
    expect(await count("SELECT COUNT(*) AS n FROM platform_presentation_images WHERE storage_key = ?", [shared])).toBe(1);
    const [[report]] = (await sys.t.pool.query("SELECT counts_json AS c FROM factory_reset_runs WHERE public_id = ?", [runId])) as unknown as [[{ c: string }]];
    expect(JSON.parse(report!.c).notRemoved.still_referenced).toBeGreaterThanOrEqual(1);
    expect(JSON.parse(report!.c).notices).toContain(BACKUPS_DELETED); // N-25t: the report records the choice
  });
  it("L-25al/L-25af: a partial archive delete on the first call counts what it purged; continue does not double-count; abandon reads partly_deleted", async () => {
    const storage = createObjectStorage({ config: { storageDir: sys.config.storageDir }, logger: silentLogger });
    const now = sys.clock.now();
    const insertArchive = async (key: string, i: number) => {
      const publicId = ulid(now.getTime() + 100 + i);
      await sys.t.pool.query(`INSERT INTO backup_archives (public_id, state, installation_id, release_ref, storage_key, created_at, updated_at)
        VALUES (?, 'completed', 'synthetic-installation', 'synthetic', ?, ?, ?)`, [publicId, key, now, now]);
      return publicId;
    };
    // Two ordinary archives, and one the storage layer refuses to delete (not owner-only: safe custody fails, not ENOENT).
    const deletable = [storage.newKey("backups"), storage.newKey("backups")];
    for (const key of deletable) await storage.put(key, Buffer.from("synthetic archive"));
    const stuck = storage.newKey("backups");
    await writeFile(join(sys.config.storageDir, stuck), "synthetic stuck archive");
    await chmod(join(sys.config.storageDir, stuck), 0o644);
    const archiveIds = [await insertArchive(deletable[0]!, 0), await insertArchive(stuck, 1), await insertArchive(deletable[1]!, 2)];
    const removedBackups = async () => {
      const [[row]] = (await sys.t.pool.query("SELECT counts_json AS c FROM factory_reset_runs WHERE public_id = ?", [runId])) as unknown as [[{ c: string }]];
      return (JSON.parse(row!.c) as { removed: Record<string, number> }).removed.removed_backups ?? 0;
    };
    const untilStopped = async () => {
      for (let i = 0; i < 40; i += 1) {
        const run = Browser.ok(await admin.browser.mutate<Run>("factoryReset.continue", { runId }));
        if (run.state !== "running") return run;
      }
      throw new Error("run did not stop");
    };
    type Effective = { effectiveOptions: { backups: string } };

    const runId = await confirmAndWait({ staff: false, backups: true, configuration: false });
    sys.clock.advance(11 * 60_000);
    await freshStepUp();
    // A full step budget: the run goes through the earlier stages and reaches backups in a few calls.
    const started = Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId }));
    try {
      const failed = started.state === "running" ? await untilStopped() : started;
      // The first (and only) call purged the two deletable archives, then threw for the stuck one.
      expect(failed).toMatchObject({ state: "failed", stage: "backups", lastReasonCode: "BACKUP_DELETE_PARTIAL" });
      expect(await removedBackups()).toBe(2);
      for (const key of deletable) await expect(storage.stat(key)).resolves.toBeNull();
      expect(await count("SELECT COUNT(*) AS n FROM backup_archives WHERE storage_key IS NOT NULL AND public_id IN (?)", [archiveIds])).toBe(1);
      // A failed run can still be continued: the backups are still to be deleted (Q25-11: honest in-progress count, never BACKUPS_DELETED).
      await freshStepUp();
      const failedReport = Browser.ok(await admin.browser.query<Run & Effective>("factoryReset.report", { runId }));
      expect(failedReport.effectiveOptions.backups).toBe("to_delete");
      expect(failedReport.notices).toContain(backupsPartlyDeletedInProgressNotice(2));
      expect(failedReport.notices).not.toContain(BACKUPS_DELETED);

      // Continue after the failure: the stuck archive fails again, nothing new was purged, and the count stays 2.
      sys.clock.advance(61_000);
      await freshStepUp();
      expect(await untilStopped()).toMatchObject({ state: "failed", stage: "backups", lastReasonCode: "BACKUP_DELETE_PARTIAL" });
      expect(await removedBackups()).toBe(2);

      // Abandon: the audit, the view, and Notices all read partly_deleted (2 archives removed; Q25-11: never BACKUPS_DELETED).
      sys.clock.advance(61_000);
      await freshStepUp();
      const abandoned = Browser.ok(await admin.browser.mutate<Run & Effective>("factoryReset.abandon", { runId, confirmationHost: HOST }));
      expect(abandoned.notices).toContain(backupsPartlyDeletedNotice(2));
      expect(abandoned.notices).not.toContain(BACKUPS_DELETED);
      expect(abandoned).toMatchObject({ state: "abandoned", effectiveOptions: { backups: "partly_deleted" } });
      const event = (await sys.audit({ eventName: "platform.factory_reset.abandoned" })).at(-1);
      expect(event!.attributes).toMatchObject({ stage: "backups", backups_outcome: "partly_deleted" });
      expect(event!.safeCounts).toMatchObject({ removed_backups: 2 });

    } finally {
      // Never leave the gate held for the later tests, then clean up the stuck object so later runs see no archive.
      if (await sys.container.services.factoryReset.gate.isHeld()) await releaseFactoryReset(sys.container.services, HOST, "ABANDON").catch(() => undefined);
      await rm(join(sys.config.storageDir, stuck), { force: true });
      await sys.t.pool.query("DELETE FROM backup_archives WHERE public_id IN (?)", [archiveIds]);
    }
  });
  it("N-r: a stage that deletes does not start until the audit log is sealed and spooled; the run fails continuably and resumes", async () => {
    await sys.t.pool.query(`INSERT INTO order_name_history (order_id, old_name, new_name, actor_role, created_at)
      VALUES (999999, 'Synthetic old', 'Synthetic new', 'system', ?)`, [sys.clock.now()]);
    const runId = await confirmAndWait();
    sys.clock.advance(11 * 60_000);
    await freshStepUp();
    RUNNER_LIMITS.stepBudgetMs = 0;
    Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId }));
    const untilStopped = async () => {
      for (let i = 0; i < 20; i += 1) {
        const run = Browser.ok(await admin.browser.mutate<Run>("factoryReset.continue", { runId }));
        if (run.state !== "running") return run;
      }
      throw new Error("run did not stop");
    };

    // (1) The local seal fails: the run stops at the start of `orders`, nothing in orders is deleted.
    const seal = vi.spyOn(sys.container.services.auditCenter, "sealPending").mockRejectedValue(new Error("synthetic seal fault"));
    const failedSeal = await untilStopped();
    expect(failedSeal).toMatchObject({ state: "failed", stage: "orders", lastReasonCode: "AUDIT_SEAL_INCOMPLETE" });
    expect(seal.mock.calls.length).toBeGreaterThanOrEqual(3); // bounded retry
    expect(await count("SELECT COUNT(*) AS n FROM order_name_history")).toBe(1);
    expect(await sys.container.services.factoryReset.gate.isHeld()).toBe(true);
    seal.mockRestore();

    // (2) An enabled SIEM destination whose spool fails blocks the same way; disabling it (an audited change) is the
    // only way past.
    const destination = ulid(sys.clock.now().getTime());
    await sys.t.pool.query(`INSERT INTO siem_destinations (public_id, name, format, host, categories_json, enabled)
      VALUES (?, 'Synthetic SIEM', 'rfc5424', 'siem.example.test', '[]', 1)`, [destination]);
    const spool = vi.spyOn(sys.container.services.siem, "spoolNow")
      .mockResolvedValue({ destinations: [{ publicId: destination, state: "failing", spooled: 0 }], cursorSeq: 0 });
    sys.clock.advance(61_000);
    await freshStepUp();
    const failedSpool = await untilStopped();
    expect(failedSpool).toMatchObject({
      state: "failed", stage: "orders", lastReasonCode: "SIEM_SPOOL_INCOMPLETE", plainStatus: SIEM_SPOOL_INCOMPLETE_TEXT,
    });
    expect(await count("SELECT COUNT(*) AS n FROM order_name_history")).toBe(1);
    // L-25m: a result that leaves an enabled destination out (empty list) is not a pass.
    spool.mockResolvedValue({ destinations: [], cursorSeq: 0 });
    sys.clock.advance(61_000);
    await freshStepUp();
    expect(await untilStopped()).toMatchObject({
      state: "failed", stage: "orders", lastReasonCode: "SIEM_SPOOL_INCOMPLETE", plainStatus: SIEM_SPOOL_INCOMPLETE_TEXT,
    });
    expect(await count("SELECT COUNT(*) AS n FROM order_name_history")).toBe(1);
    spool.mockRejectedValue(new Error("synthetic spool fault"));
    sys.clock.advance(61_000);
    await freshStepUp();
    expect(await untilStopped()).toMatchObject({
      state: "failed", lastReasonCode: "SIEM_SPOOL_INCOMPLETE", plainStatus: SIEM_SPOOL_INCOMPLETE_TEXT,
    });
    expect(await count("SELECT COUNT(*) AS n FROM order_name_history")).toBe(1);
    spool.mockRestore();
    await sys.t.pool.query("UPDATE siem_destinations SET enabled = 0 WHERE public_id = ?", [destination]);

    // (3) With the fault gone the run continues and completes.
    sys.clock.advance(5 * 60_000 + 1);
    await freshStepUp();
    RUNNER_LIMITS.stepBudgetMs = STEP_BUDGET_MS;
    expect((await continueUntilDone(runId)).state).toBe("completed");
    expect(await count("SELECT COUNT(*) AS n FROM order_name_history")).toBe(0);
    await sys.t.pool.query("DELETE FROM siem_destinations WHERE public_id = ?", [destination]);
  });
  it("N-s and N-u/N-v: an account larger than one chunk is removed across units and resumed; the sweep keeps an object written mid-run", async () => {
    const storage = createObjectStorage({ config: { storageDir: sys.config.storageDir }, logger: silentLogger });
    const publicId = ulid(sys.clock.now().getTime());
    const email = "nike.chunked@example.test";
    const { crypto } = sys.container.services;
    await sys.t.pool.query("INSERT INTO users (public_id, role, status, email_enc, email_index, name_enc) VALUES (?, 'customer', 'active', ?, ?, ?)", [
      publicId, crypto.encrypt(email, `users.email:${publicId}`), crypto.blindIndex(email, "users.email"), crypto.encrypt("Nike Chunked", `users.name:${publicId}`),
    ]);
    const userId = await count("SELECT id AS n FROM users WHERE public_id = ?", [publicId]);
    for (let i = 0; i < 7; i += 1) {
      const sid = ulid(sys.clock.now().getTime() + i);
      const t = sys.clock.now();
      await sys.t.pool.query(`INSERT INTO user_sessions (public_id, user_id, token_hash, csrf_secret_enc, authenticated_at, last_seen_at, absolute_expires_at, revoked_at)
        VALUES (?, ?, ?, 'synthetic', ?, ?, ?, ?)`, [sid, userId, sid.toLowerCase().padEnd(64, "0"), t, t, new Date(t.getTime() + 3_600_000), t]);
    }
    // An orphan object written an hour ago (swept) and, later, one written mid-run (kept).
    const oldOrphan = storage.newKey("files");
    await storage.put(oldOrphan, Buffer.from("synthetic old orphan"));
    const hourAgo = new Date(Date.now() - 60 * 60_000);
    await utimes(join(sys.config.storageDir, oldOrphan), hourAgo, hourAgo);

    const runId = await confirmAndWait();
    sys.clock.advance(11 * 60_000);
    await freshStepUp();
    RUNNER_LIMITS.stepBudgetMs = 0;
    RUNNER_LIMITS.accountDeleteBatch = 3;
    RUNNER_LIMITS.accountUnits = 1;
    Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId }));
    const midRun = storage.newKey("files");
    await storage.put(midRun, Buffer.from("synthetic mid-run upload"));
    const sessions = () => count("SELECT COUNT(*) AS n FROM user_sessions WHERE user_id = ?", [userId]);
    let calls = 0;
    // One unit per call; the rate-limit window is re-opened every 25 calls.
    const until = async (done: () => Promise<boolean>) => {
      for (let i = 0; i < 600; i += 1) {
        if (await done()) return;
        if (calls++ % 25 === 24) {
          // A new rate-limit window; the lease lapses too, so taking it again needs a fresh step-up (D9.4).
          sys.clock.advance(5 * 60_000 + 1);
          await freshStepUp();
        }
        const run = Browser.ok(await admin.browser.mutate<Run>("factoryReset.continue", { runId }));
        expect(run.state).toBe("running");
      }
      throw new Error("condition not reached");
    };
    await until(async () => (await sessions()) < 7);
    // Interrupted after one chunk: three rows gone, the account row still open, the cursor names the account.
    expect(await sessions()).toBe(4);
    expect(await count("SELECT COUNT(*) AS n FROM users WHERE id = ? AND status = 'active'", [userId])).toBe(1);
    const [[mid]] = (await sys.t.pool.query("SELECT counts_json AS c, stage FROM factory_reset_runs WHERE public_id = ?", [runId])) as unknown as [[{ c: string; stage: string }]];
    expect(mid!.stage).toBe("accounts");
    expect(JSON.parse(mid!.c).account).toMatchObject({ userId });

    // Continued by another session after the lease lapses: the same account resumes, then closes.
    sys.clock.advance(5 * 60_000 + 1);
    const other = await signInAgain();
    await freshStepUp(other);
    RUNNER_LIMITS.stepBudgetMs = STEP_BUDGET_MS;
    RUNNER_LIMITS.accountUnits = 25;
    expect((await continueUntilDone(runId, other)).state).toBe("completed");
    admin = { ...admin, browser: other };
    expect(await sessions()).toBe(0);
    expect((await sys.t.pool.query("SELECT status, status_reason_code AS r FROM users WHERE id = ?", [userId]))[0]).toEqual([{ status: "deactivated", r: "FACTORY_RESET" }]);
    await expect(storage.stat(oldOrphan)).resolves.toBeNull();
    await expect(storage.stat(midRun)).resolves.not.toBeNull();
    const [[end]] = (await sys.t.pool.query("SELECT counts_json AS c FROM factory_reset_runs WHERE public_id = ?", [runId])) as unknown as [[{ c: string }]];
    const sweep = JSON.parse(end!.c).sweep as Record<string, { removed: number; kept: number; last: string | null }>;
    expect(sweep.files!.removed).toBeGreaterThanOrEqual(1);
    expect(sweep.files!.kept).toBeGreaterThanOrEqual(1);
  });
  it("N-t and option iii: the finished notice waits 72 hours, the report says why, and it renders from the built-in template", async () => {
    await sys.t.pool.query(
      `INSERT INTO platform_settings (setting_key, kind, value_json, version)
       VALUES ('integrations.smtp.config', 'value', '{"host":"mail.example.test"}', 1)
       ON DUPLICATE KEY UPDATE value_json = VALUES(value_json)`,
    );
    const runId = await confirmAndWait({ staff: false, backups: false, configuration: true });
    sys.clock.advance(11 * 60_000);
    await freshStepUp();
    const started = Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId }));
    expect((started.state === "running" ? await continueUntilDone(runId) : started).state).toBe("completed");
    expect(await count("SELECT COUNT(*) AS n FROM mail_templates")).toBe(0);
    const [notices] = (await sys.t.pool.query(`SELECT expires_at AS e, created_at AS c FROM mail_outbox WHERE template = 'factory_reset.finished'
      ORDER BY id DESC LIMIT 1`)) as unknown as [{ e: Date; c: Date }[]];
    expect(notices).toHaveLength(1);
    expect(notices[0]!.e.getTime() - notices[0]!.c.getTime()).toBe(72 * 60 * 60_000);
    const [[report]] = (await sys.t.pool.query("SELECT counts_json AS c FROM factory_reset_runs WHERE public_id = ?", [runId])) as unknown as [[{ c: string }]];
    expect(JSON.parse(report!.c).notices).toEqual(expect.arrayContaining([NOTICES_QUEUED, MAIL_SETTINGS_RESET, BACKUPS_KEPT]));
    // Rendered by the mail module from the template registered in code (mail_templates is empty).
    // Option iii resets the mail delivery settings, so a delivery attempt before mail is set up holds the notice
    // (MAIL_NOT_CONFIGURED); a held notice is sent by a resend from the mail log while it is unexpired (72 h).
    const [[held]] = (await sys.t.pool.query("SELECT public_id AS id, state FROM mail_outbox WHERE template = 'factory_reset.finished' ORDER BY id DESC LIMIT 1")) as unknown as [[{ id: string; state: string }]];
    expect(["queued", "held"]).toContain(held!.state);
    // "Set up mail": here the test system's capture transport.
    await sys.container.services.settings.set(MAIL_CAPTURE.key, true);
    expect(await readSetting(sys.container.services.settings, MAIL_CAPTURE)).toBe(true);
    await freshStepUp();
    Browser.ok(await admin.browser.mutate("jobs.admin.setMaintenance", { active: false, expectedActive: true }));
    await sys.drainJobs();
    const [[after]] = (await sys.t.pool.query("SELECT state FROM mail_outbox WHERE public_id = ?", [held!.id])) as unknown as [[{ state: string }]];
    if (after!.state === "held") Browser.ok(await admin.browser.mutate("jobs.admin.resend", { publicId: held!.id }));
    const mail = await sys.inbox(admin.email);
    expect(mail.some((m) => m.subject.startsWith("Factory reset finished on ") && m.text.includes("has finished"))).toBe(true);
  });

  it("Q25-3: LEASE_HELD and EVIDENCE_PENDING return plain-language REASON_TEXT from the server", async () => {
    await freshStepUp();
    Browser.ok(await admin.browser.mutate("jobs.admin.setMaintenance", { active: true, expectedActive: false }));
    sys.clock.advance(5 * 60_000 + 1);
    const runId = await confirmAndWait();

    // EVIDENCE_PENDING: advance past the window, then mark evidence pending with a live evidence lease so start() cannot finish it and refuses.
    sys.clock.advance(11 * 60_000);
    const [[row]] = (await sys.t.pool.query("SELECT evidence_json AS e FROM factory_reset_runs WHERE public_id = ?", [runId])) as unknown as [[{ e: string }]];
    const evidence = JSON.parse(row!.e) as Record<string, unknown>;
    evidence.lease = { id: ulid(), until: sys.clock.now().getTime() + 60_000 };
    await sys.t.pool.query("UPDATE factory_reset_runs SET evidence_state = 'pending', evidence_json = ? WHERE public_id = ?", [JSON.stringify(evidence), runId]);
    await freshStepUp();
    const pendingRefused = await admin.browser.mutate("factoryReset.start", { runId });
    expect(pendingRefused.error?.safe.reasonCode).toBe("EVIDENCE_PENDING");
    expect(String(pendingRefused.res.body?.error?.json?.message ?? "")).toBe(REASON_TEXT.EVIDENCE_PENDING);

    // Clear pending state, start with budget 0 so lease is live, then check LEASE_HELD wording on abandon.
    delete evidence.lease;
    await sys.t.pool.query("UPDATE factory_reset_runs SET evidence_state = 'sent', evidence_json = ? WHERE public_id = ?", [JSON.stringify(evidence), runId]);
    RUNNER_LIMITS.stepBudgetMs = 0;
    await freshStepUp();
    const started = Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId }));
    expect(started.state).toBe("running");
    const leaseRefused = await admin.browser.mutate("factoryReset.abandon", { runId, confirmationHost: HOST });
    expect(leaseRefused.error?.safe.reasonCode).toBe("LEASE_HELD");
    expect(String(leaseRefused.res.body?.error?.json?.message ?? "")).toBe(REASON_TEXT.LEASE_HELD);

    sys.clock.advance(61_000);
    await freshStepUp();
    Browser.ok(await admin.browser.mutate<Run>("factoryReset.abandon", { runId, confirmationHost: HOST }));
  });

  it("Q25-6 (LD-25-13): seal retry respects SEAL_RETRY_BUDGET_MS, fast retries up to SEAL_ATTEMPTS, and stops on fence change", async () => {
    // Prepare a run parked at stage `orders` (first deleting stage) with an unsealed audit row.
    const prepareAtOrders = async () => {
      sys.clock.advance(5 * 60_000 + 1);
      const runId = await confirmAndWait();
      sys.clock.advance(11 * 60_000);
      admin = { ...admin, browser: await signInAgain() };
      RUNNER_LIMITS.stepBudgetMs = 0;
      await freshStepUp();
      Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId }));
      const ordersIdx = FACTORY_RESET_STAGES.indexOf("orders");
      await sys.t.pool.query("UPDATE factory_reset_runs SET stage = 'orders', stage_index = ? WHERE public_id = ?", [ordersIdx, runId]);
      // Write a fresh audit row that will not be sealed when sealPending is stubbed to reject.
      await sys.container.services.audit.record({
        category: "system", eventName: "platform.factory_reset.expired", action: "transition", outcome: "completed",
        actor: { role: "system" }, attributes: { reason_code: "RUN_EXPIRED" },
      });
      return runId;
    };

    // (1) Slow failing attempt past SEAL_RETRY_BUDGET_MS: exactly 1 attempt, ends in failed / AUDIT_SEAL_INCOMPLETE.
    const runSlow = await prepareAtOrders();
    const slowSpy = vi.spyOn(sys.container.services.auditCenter, "sealPending").mockImplementation(async () => {
      sys.clock.advance(SEAL_RETRY_BUDGET_MS + 10_000);
      throw new Error("synthetic lock wait timeout");
    });
    const slowRes = Browser.ok(await admin.browser.mutate<Run>("factoryReset.continue", { runId: runSlow }));
    expect(slowSpy).toHaveBeenCalledTimes(1);
    slowSpy.mockRestore();
    expect(slowRes).toMatchObject({ state: "failed", lastReasonCode: "AUDIT_SEAL_INCOMPLETE" });

    // (2) Fast failures within budget: up to SEAL_ATTEMPTS (3) attempts, ends in failed / AUDIT_SEAL_INCOMPLETE.
    await freshStepUp();
    const fastSpy = vi.spyOn(sys.container.services.auditCenter, "sealPending").mockImplementation(async () => {
      sys.clock.advance(1_000);
      throw new Error("synthetic transient seal error");
    });
    const fastRes = Browser.ok(await admin.browser.mutate<Run>("factoryReset.continue", { runId: runSlow }));
    expect(fastSpy).toHaveBeenCalledTimes(SEAL_ATTEMPTS);
    fastSpy.mockRestore();
    expect(fastRes).toMatchObject({ state: "failed", lastReasonCode: "AUDIT_SEAL_INCOMPLETE" });

    // (3) L-25bv: a slow first attempt (35 s, < 40 s budget) that has not yet reached the mark is followed by a
    // fenced lease renewal before attempt 2, so a 50 s lock wait on attempt 2 (85 s total) stays inside the renewed
    // 60 s lease and attempt 3 does not run because total elapsed (85 s) >= SEAL_RETRY_BUDGET_MS.
    await freshStepUp();
    let renewedLeaseMs = 0;
    let attempt2EndMs = 0;
    let twoStepCalls = 0;
    const renewSpy = vi.spyOn(sys.container.services.auditCenter, "sealPending").mockImplementation(async () => {
      twoStepCalls += 1;
      if (twoStepCalls === 1) {
        sys.clock.advance(35_000);
        return { sealed: 0, headSeq: 0, headHash: "0".repeat(64) };
      }
      // Capture the lease_expires_at renewed by unit(fence, ...) immediately before attempt 2 began.
      const [[row]] = (await sys.t.pool.query(
        "SELECT lease_expires_at AS leaseExpiresAt FROM factory_reset_runs WHERE public_id = ?", [runSlow],
      )) as unknown as [[{ leaseExpiresAt: Date | string }]];
      renewedLeaseMs = new Date(row!.leaseExpiresAt).getTime();
      sys.clock.advance(50_000);
      attempt2EndMs = sys.clock.now().getTime();
      throw new Error("synthetic 50s lock wait timeout");
    });
    const renewRes = Browser.ok(await admin.browser.mutate<Run>("factoryReset.continue", { runId: runSlow }));
    expect(renewSpy).toHaveBeenCalledTimes(2);
    renewSpy.mockRestore();
    // Attempt 2 started with a fresh 60 s lease, so even after a 50 s lock wait the lease had 10 s remaining.
    expect(renewedLeaseMs).toBeGreaterThanOrEqual(attempt2EndMs + (LEASE_MS - 50_000) - 1_000);
    expect(renewRes).toMatchObject({ state: "failed", lastReasonCode: "AUDIT_SEAL_INCOMPLETE" });

    // (3b) L-25bv (strengthened): lease nearly expired on entry to ensureEvidence() (only 3 s left), then attempt 1
    // blocks for the 50 s lock wait. Because unit(fence, no-op) runs before EVERY attempt (including the first), the
    // lease is renewed before attempt 1 begins and remains valid at the end of the 50 s wait.
    await freshStepUp();
    let entryRenewedLeaseMs = 0;
    let attempt1EndMs = 0;
    let advancedOnEntry = false;
    const origExecute = sys.t.db.execute.bind(sys.t.db);
    const entrySpy = vi.spyOn(sys.t.db, "execute").mockImplementation(async (query: Parameters<typeof origExecute>[0]) => {
      const result = await origExecute(query);
      if (!advancedOnEntry && JSON.stringify(query).includes("audit_events")) {
        advancedOnEntry = true;
        // Simulate 57 s elapsed since claim(), leaving only 3 s on the original 60 s lease on entry to the loop.
        sys.clock.advance(LEASE_MS - 3_000);
      }
      return result;
    });
    const firstAttemptSpy = vi.spyOn(sys.container.services.auditCenter, "sealPending").mockImplementation(async () => {
      const [[row]] = (await sys.t.pool.query(
        "SELECT lease_expires_at AS leaseExpiresAt FROM factory_reset_runs WHERE public_id = ?", [runSlow],
      )) as unknown as [[{ leaseExpiresAt: Date | string }]];
      entryRenewedLeaseMs = new Date(row!.leaseExpiresAt).getTime();
      sys.clock.advance(50_000);
      attempt1EndMs = sys.clock.now().getTime();
      throw new Error("synthetic 50s lock wait on attempt 1");
    });
    const entryRes = Browser.ok(await admin.browser.mutate<Run>("factoryReset.continue", { runId: runSlow }));
    entrySpy.mockRestore();
    firstAttemptSpy.mockRestore();
    expect(advancedOnEntry).toBe(true);
    // Lease was renewed before attempt 1, so even after the 50 s lock wait it still had ~10 s left (> attempt1EndMs).
    expect(entryRenewedLeaseMs).toBeGreaterThan(attempt1EndMs);
    expect(entryRenewedLeaseMs).toBeGreaterThanOrEqual(attempt1EndMs + (LEASE_MS - 50_000) - 1_000);
    expect(entryRes).toMatchObject({ state: "failed", lastReasonCode: "AUDIT_SEAL_INCOMPLETE" });

    // (3c) L-25cd: a non-LeaseLost DB error during fenced lease renewal logs safe metadata only (errno + errorName,
    // never error.message or SQL text), breaks cleanly to AUDIT_SEAL_INCOMPLETE, and is never rethrown out of the runner.
    await freshStepUp();
    const warnSpy = vi.spyOn(sys.container.services.logger, "warn");
    const origTx = sys.t.db.transaction.bind(sys.t.db);
    let injectedRenewalError = false;
    const renewalErrSpy = vi.spyOn(sys.t.db, "transaction").mockImplementation(async (fn) => {
      // Target only the first runner unit() transaction (fenced lease renewal in ensureEvidence), not rate-limit or claim().
      if (!injectedRenewalError && fn.toString().includes("lockFenced")) {
        injectedRenewalError = true;
        throw Object.assign(new Error("Lock wait timeout exceeded; SELECT * FROM secret_sql_text"), {
          name: "MySqlLockWaitError",
          errno: 1205,
        });
      }
      return origTx(fn);
    });
    const renewalSealSpy = vi.spyOn(sys.container.services.auditCenter, "sealPending");
    try {
      const renewalErrRes = Browser.ok(await admin.browser.mutate<Run>("factoryReset.continue", { runId: runSlow }));
      expect(renewalErrRes).toMatchObject({ state: "failed", lastReasonCode: "AUDIT_SEAL_INCOMPLETE" });
      expect(renewalSealSpy).not.toHaveBeenCalled();
      const renewalCall = warnSpy.mock.calls.find(([msg]) => msg === "factory reset lease renewal failed");
      expect(renewalCall).toBeDefined();
      const [warnMsg, warnFields] = renewalCall!;
      expect(warnMsg).toBe("factory reset lease renewal failed");
      expect(warnFields).toEqual({
        runPublicId: runSlow,
        errno: 1205,
        errorName: "MySqlLockWaitError",
      });
      const serialized = JSON.stringify(warnFields);
      expect(serialized).not.toContain("secret_sql_text");
      expect(serialized).not.toContain("Lock wait timeout exceeded");
    } finally {
      renewalErrSpy.mockRestore();
      renewalSealSpy.mockRestore();
      warnSpy.mockRestore();
    }

    // (4) Fence change between attempts stops the loop without calling sealPending again.
    await freshStepUp();
    const fenceSpy = vi.spyOn(sys.container.services.auditCenter, "sealPending").mockImplementation(async () => {
      sys.clock.advance(1_000);
      await sys.t.pool.query("UPDATE factory_reset_runs SET fencing_token = fencing_token + 1 WHERE public_id = ?", [runSlow]);
      throw new Error("synthetic seal error before takeover");
    });
    const fenceCall = await admin.browser.mutate<Run>("factoryReset.continue", { runId: runSlow });
    expect(fenceSpy).toHaveBeenCalledTimes(1);
    fenceSpy.mockRestore();
    expect(fenceCall.error?.safe.reasonCode ?? "").toBe("LEASE_LOST");

    // Clean up the run.
    sys.clock.advance(61_000);
    await freshStepUp();
    Browser.ok(await admin.browser.mutate<Run>("factoryReset.abandon", { runId: runSlow, confirmationHost: HOST }));
  });

  it("Q25-8: completed report uses mail-ready wording when mail is kept and configured, and setup wording when mail is not configured", async () => {
    // Branch 1: configuration: false AND mail configured -> NOTICES_QUEUED_MAIL_READY, NOT NOTICES_QUEUED.
    const readyMailSpy = vi.spyOn(sys.container.services.jobAdmin, "hasSecurityMailRoute").mockResolvedValue(true);
    try {
      sys.clock.advance(5 * 60_000 + 1);
      const runReady = await confirmAndWait({ staff: false, backups: false, configuration: false });
      sys.clock.advance(11 * 60_000);
      await freshStepUp();
      RUNNER_LIMITS.stepBudgetMs = STEP_BUDGET_MS;
      const startedReady = Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId: runReady }));
      const doneReady = startedReady.state === "running" ? await continueUntilDone(runReady) : startedReady;
      expect(doneReady.state).toBe("completed");
      expect(doneReady.notices).toContain(NOTICES_QUEUED_MAIL_READY);
      expect(doneReady.notices).not.toContain(NOTICES_QUEUED);
    } finally {
      readyMailSpy.mockRestore();
    }

    // Branch 2: configuration: false AND mail NOT configured -> NOTICES_QUEUED ("Set up mail first").
    const noMailSpy = vi.spyOn(sys.container.services.jobAdmin, "hasSecurityMailRoute").mockResolvedValue(false);
    try {
      sys.clock.advance(5 * 60_000 + 1);
      const runNoMail = await confirmAndWait({ staff: false, backups: false, configuration: false });
      sys.clock.advance(11 * 60_000);
      await freshStepUp();
      const startedNoMail = Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId: runNoMail }));
      const doneNoMail = startedNoMail.state === "running" ? await continueUntilDone(runNoMail) : startedNoMail;
      expect(doneNoMail.state).toBe("completed");
      expect(doneNoMail.notices).toContain(NOTICES_QUEUED);
      expect(doneNoMail.notices).not.toContain(NOTICES_QUEUED_MAIL_READY);
    } finally {
      noMailSpy.mockRestore();
    }
  });

  it("Q25-10 (LD-25-14): previewed (default & all options) and completed (>16 categories) emit 0 dropped attributes, reassemble exactly, and bind confirmed to inventory_sha256", async () => {
    type AuditRow = { event_name: string; request_id: string | null; correlation_id: string | null; attributes: string | Record<string, unknown>; safe_counts: string | Record<string, number>; dropped_attributes: number };
    const parseJson = <T,>(v: string | T): T => (typeof v === "string" ? (JSON.parse(v) as T) : v);
    const fetchEvents = async (eventName: string, sinceId: number): Promise<AuditRow[]> => {
      const [rows] = (await sys.t.pool.query(
        "SELECT event_name, request_id, correlation_id, attributes, safe_counts, dropped_attributes FROM audit_events WHERE event_name = ? AND id > ? ORDER BY id ASC",
        [eventName, sinceId],
      )) as unknown as [AuditRow[]];
      return rows;
    };
    const maxAuditId = async () => count("SELECT COALESCE(MAX(id), 0) AS n FROM audit_events");

    // 1. Default options preview: reassemble parts and compare with takeInventory() exactly.
    for (const opts of [
      { staff: false, backups: false, configuration: false },
      { staff: true, backups: true, configuration: true },
    ]) {
      const since = await maxAuditId();
      await freshStepUp();
      const expected = await takeInventory(sys.t.db, opts);
      const preview = Browser.ok(await admin.browser.mutate<Preview>("factoryReset.preview", { options: opts }));
      const parts = await fetchEvents("platform.factory_reset.previewed", since);
      expect(parts.length).toBeGreaterThanOrEqual(2);
      // L-25bu: previewed parts share the HTTP request's request_id and inherit its correlation_id (never a synthetic factory-reset:preview:* id).
      const requestIds = new Set(parts.map((p) => p.request_id));
      expect(requestIds.size).toBe(1);
      expect([...requestIds][0]).toBeTruthy();
      const correlationIds = new Set(parts.map((p) => p.correlation_id));
      expect(correlationIds.size).toBe(1);
      expect(String([...correlationIds][0] ?? "")).not.toMatch(/^factory-reset:preview:/);
      const reassembled: Record<string, number> = {};
      const digests = new Set<string>();
      for (let i = 0; i < parts.length; i += 1) {
        const p = parts[i]!;
        expect(p.dropped_attributes).toBe(0);
        const attrs = parseJson<Record<string, unknown>>(p.attributes);
        expect(attrs.part_index).toBe(i + 1);
        expect(attrs.part_total).toBe(parts.length);
        expect(typeof attrs.inventory_sha256).toBe("string");
        digests.add(String(attrs.inventory_sha256));
        const counts = parseJson<Record<string, number>>(p.safe_counts);
        expect(Object.keys(counts).length).toBeLessThanOrEqual(16);
        Object.assign(reassembled, counts);
      }
      expect(digests.size).toBe(1);
      const [previewDigest] = [...digests];
      expect(previewDigest).toBe(expected.fingerprint);
      // Compare every non-volatile count (volatile rate-limit counters increment during the HTTP preview call).
      for (const [k, v] of Object.entries(expected.counts)) {
        if (k === "removed_other_rows") expect(reassembled[k]).toBeGreaterThanOrEqual(v);
        else expect(reassembled[k]).toBe(v);
      }
      expect(Object.keys(reassembled).sort()).toEqual(Object.keys(expected.counts).sort());

      // Confirm with the default-options preview and prove confirmed carries the exact same inventory_sha256.
      if (!opts.staff && !opts.backups && !opts.configuration) {
        const acks = Object.fromEntries(preview.requiredAcknowledgements.map((k) => [k, true]));
        await freshStepUp();
        const confirmed = Browser.ok(await admin.browser.mutate<Run>("factoryReset.confirm", {
          previewToken: preview.previewToken, confirmationHost: HOST, acknowledgements: acks,
        }));
        const [confirmedRow] = await fetchEvents("platform.factory_reset.confirmed", since);
        expect(confirmedRow).toBeDefined();
        expect(confirmedRow!.dropped_attributes).toBe(0);
        const confirmedAttrs = parseJson<Record<string, unknown>>(confirmedRow!.attributes);
        expect(confirmedAttrs.inventory_sha256).toBe(previewDigest);

        // 2. Complete this run with > 16 non-zero removed categories in counts_json -> completed splits cleanly with 0 dropped.
        sys.clock.advance(11 * 60_000);
        await freshStepUp();
        RUNNER_LIMITS.stepBudgetMs = 0;
        Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId: confirmed.runId }));
        const finalIdx = FACTORY_RESET_STAGES.length - 1;
        const finalStage = FACTORY_RESET_STAGES[finalIdx]!;
        const [[runRow]] = (await sys.t.pool.query("SELECT counts_json AS c FROM factory_reset_runs WHERE public_id = ?", [confirmed.runId])) as unknown as [[{ c: string }]];
        const progress = JSON.parse(runRow!.c) as { removed: Record<string, number>; stageBase: Record<string, number>; sealedThroughStageIndex: number };
        const expectedCompleted: Record<string, number> = {};
        for (let i = 0; i < 18; i += 1) {
          const key = `removed_${CATEGORIES[i]!}`;
          progress.removed[key] = i + 1;
          expectedCompleted[key] = i + 1;
        }
        progress.stageBase = { ...progress.removed };
        progress.sealedThroughStageIndex = finalIdx;
        await sys.t.pool.query(
          "UPDATE factory_reset_runs SET stage = ?, stage_index = ?, counts_json = ? WHERE public_id = ?",
          [finalStage, finalIdx, JSON.stringify(progress), confirmed.runId],
        );
        const sinceComplete = await maxAuditId();
        RUNNER_LIMITS.stepBudgetMs = STEP_BUDGET_MS;
        const completedRun = await continueUntilDone(confirmed.runId);
        expect(completedRun.state).toBe("completed");
        const completedParts = await fetchEvents("platform.factory_reset.completed", sinceComplete);
        expect(completedParts).toHaveLength(2);
        const reassembledCompleted: Record<string, number> = {};
        for (let i = 0; i < completedParts.length; i += 1) {
          const cp = completedParts[i]!;
          expect(cp.dropped_attributes).toBe(0);
          const ca = parseJson<Record<string, unknown>>(cp.attributes);
          expect(ca.part_index).toBe(i + 1);
          expect(ca.part_total).toBe(2);
          Object.assign(reassembledCompleted, parseJson<Record<string, number>>(cp.safe_counts));
        }
        expect(reassembledCompleted).toEqual(expectedCompleted);
      }
    }

    // 3. Zero dropped attributes across EVERY factory-reset audit event recorded in the entire run suite.
    expect(await count("SELECT COUNT(*) AS n FROM audit_events WHERE event_name LIKE 'platform.factory_reset.%' AND dropped_attributes > 0")).toBe(0);
  });

  it("Q25-11 + L-25bw: backups=true paused/abandoned before any deleting stage vs after orders stage states what was actually erased", async () => {
    // Case A: stopped before any deleting stage ran (stage 0/1) -> nothing was erased yet.
    sys.clock.advance(5 * 60_000 + 1);
    const runEarly = await confirmAndWait({ staff: false, backups: true, configuration: false });
    sys.clock.advance(11 * 60_000);
    await freshStepUp();
    RUNNER_LIMITS.stepBudgetMs = 0;
    Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId: runEarly }));
    sys.clock.advance(61_000);
    await freshStepUp();
    const pausedEarly = Browser.ok(await admin.browser.query<Run & { effectiveOptions: { backups: string } }>("factoryReset.report", { runId: runEarly }));
    expect(pausedEarly.state).toBe("paused");
    expect(pausedEarly.effectiveOptions.backups).toBe("to_delete");
    expect(pausedEarly.notices).toContain(BACKUPS_PENDING_DELETE_NOTHING_ERASED);
    expect(pausedEarly.notices).not.toContain(BACKUPS_PENDING_DELETE);
    expect(pausedEarly.notices).not.toContain(BACKUPS_DELETED);

    const abandonedEarly = Browser.ok(await admin.browser.mutate<Run & { effectiveOptions: { backups: string } }>(
      "factoryReset.abandon", { runId: runEarly, confirmationHost: HOST },
    ));
    expect(abandonedEarly.state).toBe("abandoned");
    expect(abandonedEarly.effectiveOptions.backups).toBe("kept");
    expect(abandonedEarly.notices).toContain(BACKUPS_NOT_DELETED_NOTHING_ERASED);
    expect(abandonedEarly.notices).not.toContain(BACKUPS_NOT_DELETED);
    expect(abandonedEarly.notices).not.toContain(BACKUPS_DELETED);

    // Case B: stopped after a deleting stage ran (orders completed), before backups stage -> data was erased, archives kept.
    sys.clock.advance(5 * 60_000 + 1);
    const runAfterDelete = await confirmAndWait({ staff: false, backups: true, configuration: false });
    sys.clock.advance(11 * 60_000);
    await freshStepUp();
    RUNNER_LIMITS.stepBudgetMs = 0;
    Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId: runAfterDelete }));
    const filesIdx = FACTORY_RESET_STAGES.indexOf("files");
    const [[row]] = (await sys.t.pool.query("SELECT counts_json AS c FROM factory_reset_runs WHERE public_id = ?", [runAfterDelete])) as unknown as [[{ c: string }]];
    const prog = JSON.parse(row!.c) as { sealedThroughStageIndex: number; removed: Record<string, number> };
    prog.sealedThroughStageIndex = filesIdx;
    prog.removed.removed_orders = 1;
    await sys.t.pool.query(
      "UPDATE factory_reset_runs SET stage = 'files', stage_index = ?, counts_json = ? WHERE public_id = ?",
      [filesIdx, JSON.stringify(prog), runAfterDelete],
    );
    sys.clock.advance(61_000);
    await freshStepUp();
    const pausedAfterDelete = Browser.ok(await admin.browser.query<Run & { effectiveOptions: { backups: string } }>("factoryReset.report", { runId: runAfterDelete }));
    expect(pausedAfterDelete.state).toBe("paused");
    expect(pausedAfterDelete.effectiveOptions.backups).toBe("to_delete");
    expect(pausedAfterDelete.notices).toContain(BACKUPS_PENDING_DELETE);
    expect(pausedAfterDelete.notices).not.toContain(BACKUPS_DELETED);

    const abandonedAfterDelete = Browser.ok(await admin.browser.mutate<Run & { effectiveOptions: { backups: string } }>(
      "factoryReset.abandon", { runId: runAfterDelete, confirmationHost: HOST },
    ));
    expect(abandonedAfterDelete.state).toBe("abandoned");
    expect(abandonedAfterDelete.effectiveOptions.backups).toBe("kept");
    expect(abandonedAfterDelete.notices).toContain(BACKUPS_NOT_DELETED);
    expect(abandonedAfterDelete.notices).not.toContain(BACKUPS_DELETED);

    // Case C (L-25bw): abandoned-before-start (started_at IS NULL, state = 'abandoned') -> nothing was erased.
    sys.clock.advance(5 * 60_000 + 1);
    const runAbandonedBeforeStart = await confirmAndWait({ staff: false, backups: true, configuration: false });
    await sys.t.pool.query(
      "UPDATE factory_reset_runs SET state = 'abandoned', active_slot = NULL, finished_at = NOW(), last_reason_code = 'HOST_RELEASE' WHERE public_id = ?",
      [runAbandonedBeforeStart],
    );
    await freshStepUp();
    const abandonedBeforeStart = Browser.ok(await admin.browser.query<Run & { effectiveOptions: { backups: string } }>(
      "factoryReset.report", { runId: runAbandonedBeforeStart },
    ));
    expect(abandonedBeforeStart.state).toBe("abandoned");
    expect(abandonedBeforeStart.effectiveOptions.backups).toBe("kept");
    expect(abandonedBeforeStart.notices).toContain(BACKUPS_NOT_DELETED_NOTHING_ERASED);
    expect(abandonedBeforeStart.notices).not.toContain(BACKUPS_NOT_DELETED);
    expect(abandonedBeforeStart.notices).not.toContain(BACKUPS_DELETED);

    // Case D (N-25cf): failed AFTER evidence sealed for orders stage, BEFORE first batch commits (only removed_sessions > 0)
    // -> nothing-erased wording; once one non-session batch commits (removed_orders = 1) -> erased wording.
    sys.clock.advance(5 * 60_000 + 1);
    const runSealedNoBatch = await confirmAndWait({ staff: false, backups: true, configuration: false });
    sys.clock.advance(11 * 60_000);
    await freshStepUp();
    RUNNER_LIMITS.stepBudgetMs = 0;
    Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId: runSealedNoBatch }));
    const ordersIdx = FACTORY_RESET_STAGES.indexOf("orders");
    const [[sealedRow]] = (await sys.t.pool.query(
      "SELECT counts_json AS c FROM factory_reset_runs WHERE public_id = ?", [runSealedNoBatch],
    )) as unknown as [[{ c: string }]];
    const sealedProg = JSON.parse(sealedRow!.c) as { sealedThroughStageIndex: number; removed: Record<string, number> };
    sealedProg.sealedThroughStageIndex = ordersIdx;
    sealedProg.removed = { removed_sessions: 1 };
    await sys.t.pool.query(
      "UPDATE factory_reset_runs SET state = 'failed', stage = 'orders', stage_index = ?, last_reason_code = 'STAGE_FAILED', counts_json = ? WHERE public_id = ?",
      [ordersIdx, JSON.stringify(sealedProg), runSealedNoBatch],
    );
    await freshStepUp();
    const failedBeforeBatch = Browser.ok(await admin.browser.query<Run & { effectiveOptions: { backups: string } }>(
      "factoryReset.report", { runId: runSealedNoBatch },
    ));
    expect(failedBeforeBatch.state).toBe("failed");
    expect(failedBeforeBatch.notices).toContain(BACKUPS_PENDING_DELETE_NOTHING_ERASED);
    expect(failedBeforeBatch.notices).not.toContain(BACKUPS_PENDING_DELETE);

    // Commit one non-session batch (removed_orders = 1) -> now erased wording applies.
    sealedProg.removed.removed_orders = 1;
    await sys.t.pool.query(
      "UPDATE factory_reset_runs SET counts_json = ? WHERE public_id = ?",
      [JSON.stringify(sealedProg), runSealedNoBatch],
    );
    const failedAfterBatch = Browser.ok(await admin.browser.query<Run & { effectiveOptions: { backups: string } }>(
      "factoryReset.report", { runId: runSealedNoBatch },
    ));
    expect(failedAfterBatch.state).toBe("failed");
    expect(failedAfterBatch.notices).toContain(BACKUPS_PENDING_DELETE);
    expect(failedAfterBatch.notices).not.toContain(BACKUPS_PENDING_DELETE_NOTHING_ERASED);

    // Clean up runSealedNoBatch.
    sys.clock.advance(61_000);
    await freshStepUp();
    const abandonedAfterBatch = Browser.ok(await admin.browser.mutate<Run>(
      "factoryReset.abandon", { runId: runSealedNoBatch, confirmationHost: HOST },
    ));
    expect(abandonedAfterBatch.notices).toContain(BACKUPS_NOT_DELETED);
  });

  it("Q25-12 (LD-25-17 / LD-25-19): mail-cleared and setup notices appear only when mail settings were configured and cleared", async () => {
    const mailRouteSpy = vi.spyOn(sys.container.services.jobAdmin, "hasSecurityMailRoute").mockResolvedValue(true);
    const origSeal = sys.container.services.auditCenter.sealPending.bind(sys.container.services.auditCenter);
    const seedMailSetting = async () => {
      await sys.t.pool.query(
        `INSERT INTO platform_settings (setting_key, kind, value_json, version)
         VALUES ('integrations.smtp.config', 'value', '{"host":"mail.example.test"}', 1)
         ON DUPLICATE KEY UPDATE value_json = VALUES(value_json)`,
      );
    };
    try {
      // Subcase A (abandoned before platform_settings): mail configured, fails in configuration before platform_settings commits.
      await seedMailSetting();
      sys.clock.advance(5 * 60_000 + 1);
      const runBeforeCfg = await confirmAndWait({ staff: false, backups: false, configuration: true });
      sys.clock.advance(11 * 60_000);
      await freshStepUp();
      RUNNER_LIMITS.stepBudgetMs = STEP_BUDGET_MS;
      const failAtConfigSpy = vi.spyOn(sys.container.services.auditCenter, "sealPending").mockImplementation(async () => {
        const [[row]] = (await sys.t.pool.query(
          "SELECT stage FROM factory_reset_runs WHERE public_id = ?", [runBeforeCfg],
        )) as unknown as [[{ stage: string | null }]];
        if (row?.stage === "configuration") {
          sys.clock.advance(SEAL_RETRY_BUDGET_MS + 1_000);
          throw new Error("synthetic configuration failure before platform_settings commits");
        }
        return origSeal();
      });
      try {
        const stopped = Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId: runBeforeCfg }));
        expect(stopped.state).toBe("failed");
        expect(stopped.stage).toBe("configuration");
      } finally {
        failAtConfigSpy.mockRestore();
      }
      sys.clock.advance(61_000);
      await freshStepUp();
      const abandonedBefore = Browser.ok(await admin.browser.mutate<Run>(
        "factoryReset.abandon", { runId: runBeforeCfg, confirmationHost: HOST },
      ));
      expect(abandonedBefore.state).toBe("abandoned");
      expect(abandonedBefore.notices).not.toContain(MAIL_SETTINGS_RESET);
      expect(abandonedBefore.notices).not.toContain(NOTICES_QUEUED);
      expect(abandonedBefore.notices).toContain(NOTICES_QUEUED_MAIL_READY);

      // Subcase B (configured + cleared): mail setting present, platform_settings commits, fails in objects_sweep, then abandoned.
      await seedMailSetting();
      sys.clock.advance(5 * 60_000 + 1);
      const runAfterCfg = await confirmAndWait({ staff: false, backups: false, configuration: true });
      sys.clock.advance(11 * 60_000);
      await freshStepUp();
      RUNNER_LIMITS.stepBudgetMs = STEP_BUDGET_MS;
      const failAfterConfigSpy = vi.spyOn(sys.container.services.auditCenter, "sealPending").mockImplementation(async () => {
        const [[row]] = (await sys.t.pool.query(
          "SELECT stage FROM factory_reset_runs WHERE public_id = ?", [runAfterCfg],
        )) as unknown as [[{ stage: string | null }]];
        if (row?.stage === "objects_sweep") {
          sys.clock.advance(SEAL_RETRY_BUDGET_MS + 1_000);
          throw new Error("synthetic failure after configuration committed");
        }
        return origSeal();
      });
      try {
        const stoppedAfter = Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId: runAfterCfg }));
        expect(stoppedAfter.state).toBe("failed");
        expect(stoppedAfter.stage).toBe("objects_sweep");
      } finally {
        failAfterConfigSpy.mockRestore();
      }
      sys.clock.advance(61_000);
      await freshStepUp();
      const abandonedAfter = Browser.ok(await admin.browser.mutate<Run>(
        "factoryReset.abandon", { runId: runAfterCfg, confirmationHost: HOST },
      ));
      expect(abandonedAfter.state).toBe("abandoned");
      expect(abandonedAfter.notices).toContain(MAIL_SETTINGS_RESET);
      expect(abandonedAfter.notices).toContain(NOTICES_QUEUED);
      expect(abandonedAfter.notices).not.toContain(NOTICES_QUEUED_MAIL_READY);

      // Subcase C (nothing configured): no mail setting rows in platform_settings -> completed run does NOT emit MAIL_SETTINGS_RESET.
      mailRouteSpy.mockResolvedValue(false);
      await sys.t.pool.query("DELETE FROM platform_settings WHERE setting_key LIKE 'integrations.smtp.%' OR setting_key LIKE 'jobs.mail.%'");
      sys.clock.advance(5 * 60_000 + 1);
      const runUnconfigured = await confirmAndWait({ staff: false, backups: false, configuration: true });
      sys.clock.advance(11 * 60_000);
      await freshStepUp();
      RUNNER_LIMITS.stepBudgetMs = STEP_BUDGET_MS;
      const startedUnconf = Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId: runUnconfigured }));
      const doneUnconf = startedUnconf.state === "running" ? await continueUntilDone(runUnconfigured) : startedUnconf;
      expect(doneUnconf.state).toBe("completed");
      expect(doneUnconf.notices).toContain(NOTICES_QUEUED);
      expect(doneUnconf.notices).not.toContain(MAIL_SETTINGS_RESET);
    } finally {
      mailRouteSpy.mockRestore();
    }
  });

  it("Q25-13 (LD-25-18 / LD-25-19): every configuration unit boundary leaves zero orphans (catalog, SSO, workflow imports, storage), cleans pre-existing orphans, and preserves or frees Packet 1 Standard", async () => {
    const countSql = async (q: string): Promise<number> => {
      const [[row]] = (await sys.t.pool.query(q)) as unknown as [[{ n: number }]];
      return Number(row?.n ?? 0);
    };
    const assertZeroConfigOrphans = async () => {
      expect(await countSql("SELECT COUNT(*) AS n FROM catalog_products p LEFT JOIN catalog_groups g ON g.id = p.group_id WHERE g.id IS NULL")).toBe(0);
      expect(await countSql("SELECT COUNT(*) AS n FROM catalog_product_versions v LEFT JOIN catalog_products p ON p.id = v.product_id WHERE p.id IS NULL")).toBe(0);
      expect(await countSql("SELECT COUNT(*) AS n FROM catalog_products p LEFT JOIN catalog_product_versions v ON v.id = p.current_version_id WHERE p.current_version_id IS NOT NULL AND v.id IS NULL")).toBe(0);
      expect(await countSql("SELECT COUNT(*) AS n FROM automation_versions v LEFT JOIN automations a ON a.id = v.automation_id WHERE a.id IS NULL")).toBe(0);
      expect(await countSql("SELECT COUNT(*) AS n FROM automation_secrets s LEFT JOIN automations a ON a.id = s.automation_id WHERE a.id IS NULL")).toBe(0);
      expect(await countSql("SELECT COUNT(*) AS n FROM order_workflow_versions v LEFT JOIN order_workflows w ON w.id = v.workflow_id WHERE w.id IS NULL")).toBe(0);
      expect(await countSql("SELECT COUNT(*) AS n FROM order_workflows w LEFT JOIN order_workflow_versions v ON v.id = w.current_version_id WHERE w.current_version_id IS NOT NULL AND v.id IS NULL")).toBe(0);
      // LD-25-19 (1): workflow imports must never survive after workflows are gone.
      expect(await countSql("SELECT CASE WHEN (SELECT COUNT(*) FROM order_workflows) = 0 THEN (SELECT COUNT(*) FROM order_workflow_imports) ELSE 0 END AS n")).toBe(0);
      expect(await countSql("SELECT COUNT(*) AS n FROM intake_questionnaire_versions v LEFT JOIN intake_questionnaires q ON q.id = v.questionnaire_id WHERE q.id IS NULL")).toBe(0);
      expect(await countSql("SELECT COUNT(*) AS n FROM intake_questionnaires q LEFT JOIN intake_questionnaire_versions v ON v.id = q.current_published_version_id WHERE q.current_published_version_id IS NOT NULL AND v.id IS NULL")).toBe(0);
      expect(await countSql("SELECT COUNT(*) AS n FROM mail_template_versions v LEFT JOIN mail_templates t ON t.id = v.template_id WHERE t.id IS NULL")).toBe(0);
      expect(await countSql("SELECT COUNT(*) AS n FROM mail_templates t LEFT JOIN mail_template_versions v ON v.id = t.active_published_version_id WHERE t.active_published_version_id IS NOT NULL AND v.id IS NULL")).toBe(0);
      expect(await countSql("SELECT COUNT(*) AS n FROM onboarding_wizard_versions v LEFT JOIN onboarding_wizard w ON w.id = v.wizard_id WHERE w.id IS NULL")).toBe(0);
      expect(await countSql("SELECT COUNT(*) AS n FROM onboarding_wizard w LEFT JOIN onboarding_wizard_versions v ON v.id = w.current_version_id WHERE w.current_version_id IS NOT NULL AND v.id IS NULL")).toBe(0);
      expect(await countSql("SELECT COUNT(*) AS n FROM policy_versions v LEFT JOIN policy_documents d ON d.id = v.document_id WHERE d.id IS NULL")).toBe(0);
      expect(await countSql("SELECT COUNT(*) AS n FROM policy_documents d LEFT JOIN policy_versions v ON v.id = d.current_published_version_id WHERE d.current_published_version_id IS NOT NULL AND v.id IS NULL")).toBe(0);
      expect(await countSql("SELECT COUNT(*) AS n FROM knowledge_articles a LEFT JOIN knowledge_categories c ON c.id = a.category_id WHERE c.id IS NULL")).toBe(0);
      expect(await countSql("SELECT COUNT(*) AS n FROM knowledge_article_versions v LEFT JOIN knowledge_articles a ON a.id = v.article_id WHERE a.id IS NULL")).toBe(0);
      expect(await countSql("SELECT COUNT(*) AS n FROM promo_codes c LEFT JOIN promo_batches b ON b.id = c.batch_id WHERE b.id IS NULL")).toBe(0);
      // LD-25-19 (2): SSO role mappings and SAML certificates must never survive without sso_configuration.
      expect(await countSql("SELECT CASE WHEN (SELECT COUNT(*) FROM sso_configuration) = 0 THEN (SELECT COUNT(*) FROM sso_role_mappings) ELSE 0 END AS n")).toBe(0);
      expect(await countSql("SELECT CASE WHEN (SELECT COUNT(*) FROM sso_configuration) = 0 THEN (SELECT COUNT(*) FROM sso_saml_certificates) ELSE 0 END AS n")).toBe(0);
      // LD-25-19 (3): storage templates, assignments, and SharePoint sync config must never survive without storage_connections.
      expect(await countSql("SELECT CASE WHEN (SELECT COUNT(*) FROM storage_connections) = 0 THEN (SELECT COUNT(*) FROM storage_order_folder_templates) ELSE 0 END AS n")).toBe(0);
      expect(await countSql("SELECT CASE WHEN (SELECT COUNT(*) FROM storage_connections) = 0 THEN (SELECT COUNT(*) FROM storage_assignments) ELSE 0 END AS n")).toBe(0);
      expect(await countSql("SELECT CASE WHEN (SELECT COUNT(*) FROM storage_connections) = 0 THEN (SELECT COUNT(*) FROM sharepoint_sync_config) ELSE 0 END AS n")).toBe(0);
    };

    const seedPacket1Standard = async () => {
      const grp = Browser.ok(await admin.browser.mutate<{ publicId: string }>("orders.admin.catalog.createGroup", {
        name: "Synthetic Packet 1", description: "Synthetic", sortOrder: 0, active: true, groupKey: "syn-packet-1", packetNumber: 1,
      }));
      const prod = Browser.ok(await admin.browser.mutate<{ publicId: string; rowVersion: number }>("orders.admin.catalog.createProduct", {
        groupId: grp.publicId, productKey: "syn-packet-1-standard", sortOrder: 0, active: true,
        name: "Synthetic Packet 1 Standard", description: "Synthetic tier", features: ["Synthetic feature"],
        priceMinor: 10_000, currency: "USD", packetNumber: 1, tier: "Standard",
      }));
      return { groupId: grp.publicId, productId: prod.publicId, rowVersion: prod.rowVersion };
    };

    const [[adminUserRow]] = (await sys.t.pool.query(
      "SELECT id FROM users WHERE role = 'admin' ORDER BY id ASC LIMIT 1",
    )) as unknown as [[{ id: number }]];
    const adminUserId = Number(adminUserRow!.id);

    const seedExtraFamilies = async () => {
      const t = sys.clock.now();
      const ssoCertPid = ulid(t.getTime() + 1);
      await sys.t.pool.query("DELETE FROM sso_role_mappings");
      await sys.t.pool.query("DELETE FROM sso_saml_certificates");
      await sys.t.pool.query("DELETE FROM sso_configuration");
      await sys.t.pool.query("INSERT INTO sso_configuration (enabled, protocol) VALUES (1, 'saml')");
      await sys.t.pool.query("INSERT INTO sso_role_mappings (app_role_value, role) VALUES ('Synthetic.Staff', 'staff')");
      await sys.t.pool.query(
        `INSERT INTO sso_saml_certificates (public_id, fingerprint_sha256, certificate_pem, not_before, not_after, source)
         VALUES (?, ?, '-----BEGIN CERTIFICATE-----\\nSYNTHETIC\\n-----END CERTIFICATE-----', ?, ?, 'manual')`,
        [ssoCertPid, "a".repeat(64), t, new Date(t.getTime() + 86_400_000)],
      );

      // Workflow + workflow import row referencing it.
      const wfPid = ulid(t.getTime() + 2);
      const impPid = ulid(t.getTime() + 3);
      await sys.t.pool.query("DELETE FROM order_workflow_imports");
      await sys.t.pool.query("DELETE FROM order_workflows WHERE workflow_key = 'syn-wf-q2513'");
      await sys.t.pool.query(
        "INSERT INTO order_workflows (public_id, workflow_key, name) VALUES (?, 'syn-wf-q2513', 'Synthetic WF')",
        [wfPid],
      );
      await sys.t.pool.query(
        `INSERT INTO order_workflow_imports (public_id, actor_user_id, idempotency_key, digest, request_hash, outcome)
         VALUES (?, ?, 'syn-idem-q2513', ?, ?, ?)`,
        [impPid, adminUserId, "b".repeat(64), "c".repeat(64), JSON.stringify([{ key: "syn-wf-q2513", action: "create", draftPublicId: null, workflowKey: "syn-wf-q2513" }])],
      );

      // Storage connection + assignment + folder template + SharePoint sync config.
      const connPid = ulid(t.getTime() + 4);
      await sys.t.pool.query("DELETE FROM sharepoint_sync_config");
      await sys.t.pool.query("DELETE FROM storage_order_folder_templates");
      await sys.t.pool.query("DELETE FROM storage_assignments");
      await sys.t.pool.query("DELETE FROM storage_connections");
      await sys.t.pool.query(
        `INSERT INTO storage_connections (public_id, kind, name, config, enabled)
         VALUES (?, 'sharepoint', 'Synthetic SP', '{}', 1)`,
        [connPid],
      );
      await sys.t.pool.query(
        "INSERT INTO storage_assignments (purpose, connection_public_ids) VALUES ('order_files', ?)",
        [JSON.stringify([connPid])],
      );
      await sys.t.pool.query(
        `INSERT INTO storage_order_folder_templates (version, template, extra_destinations, folder_count, created_by_user_id)
         VALUES (1, '{"folders":[]}', ?, 0, ?)`,
        [JSON.stringify([{ connectionPublicId: connPid, destinationVersion: 1 }]), adminUserId],
      );
      await sys.t.pool.query(
        "INSERT INTO sharepoint_sync_config (id, enabled, backfill_scope) VALUES (1, 1, ?)",
        [`1:${connPid}:1`],
      );
    };

    const origSeal = sys.container.services.auditCenter.sealPending.bind(sys.container.services.auditCenter);
    // Clean any leftover catalog rows from earlier tests in this file so Packet 1 Standard starts fresh.
    await sys.t.pool.query("DELETE FROM cart_upsell_offers");
    await sys.t.pool.query("DELETE FROM catalog_product_versions");
    await sys.t.pool.query("DELETE FROM catalog_products");
    await sys.t.pool.query("DELETE FROM catalog_groups");

    // (1) + (3a): Seed Packet 1 Standard + SSO + workflow imports + storage/SharePoint, step through EVERY unit boundary.
    const seeded = await seedPacket1Standard();
    await seedExtraFamilies();
    sys.clock.advance(5 * 60_000 + 1);
    const runBoundaries = await confirmAndWait({ staff: false, backups: false, configuration: true });
    sys.clock.advance(11 * 60_000);
    await freshStepUp();
    RUNNER_LIMITS.stepBudgetMs = STEP_BUDGET_MS;
    // Pause right upon entering the configuration stage before any configuration unit runs.
    const pauseAtConfig = vi.spyOn(sys.container.services.auditCenter, "sealPending").mockImplementation(async () => {
      const [[row]] = (await sys.t.pool.query(
        "SELECT stage FROM factory_reset_runs WHERE public_id = ?", [runBoundaries],
      )) as unknown as [[{ stage: string | null }]];
      if (row?.stage === "configuration") {
        sys.clock.advance(SEAL_RETRY_BUDGET_MS + 1_000);
        throw new Error("pause at configuration entry");
      }
      return origSeal();
    });
    try {
      const entered = Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId: runBoundaries }));
      expect(entered.stage).toBe("configuration");
    } finally {
      pauseAtConfig.mockRestore();
    }

    // Step one unit at a time through the entire configuration stage, checking invariants at every single unit boundary.
    RUNNER_LIMITS.stepBudgetMs = 0;
    let unitsChecked = 0;
    let sawIntactBeforeClear = false;
    let sawCleanAfterClear = false;
    let currentStage: string | null = "configuration";
    while (currentStage === "configuration") {
      sys.clock.advance(5 * 60_000 + 1);
      await freshStepUp();
      const stepped = Browser.ok(await admin.browser.mutate<Run>("factoryReset.continue", { runId: runBoundaries }));
      unitsChecked += 1;
      await assertZeroConfigOrphans();
      const gCount = await countSql("SELECT COUNT(*) AS n FROM catalog_groups");
      const pCount = await countSql("SELECT COUNT(*) AS n FROM catalog_products");
      const vCount = await countSql("SELECT COUNT(*) AS n FROM catalog_product_versions");
      // Catalogue is either completely intact or completely cleared — never split across a boundary.
      expect((gCount > 0 && pCount > 0 && vCount > 0) || (gCount === 0 && pCount === 0 && vCount === 0)).toBe(true);
      // SSO is either completely intact or completely cleared — never split across a boundary.
      const ssoCfg = await countSql("SELECT COUNT(*) AS n FROM sso_configuration");
      const ssoMap = await countSql("SELECT COUNT(*) AS n FROM sso_role_mappings");
      const ssoCert = await countSql("SELECT COUNT(*) AS n FROM sso_saml_certificates");
      expect((ssoCfg > 0 && ssoMap > 0 && ssoCert > 0) || (ssoCfg === 0 && ssoMap === 0 && ssoCert === 0)).toBe(true);
      // Storage + SharePoint is either completely intact or completely cleared — never split across a boundary.
      const stConn = await countSql("SELECT COUNT(*) AS n FROM storage_connections");
      const stAsgn = await countSql("SELECT COUNT(*) AS n FROM storage_assignments");
      const stTpl = await countSql("SELECT COUNT(*) AS n FROM storage_order_folder_templates");
      const spCfg = await countSql("SELECT COUNT(*) AS n FROM sharepoint_sync_config");
      expect((stConn > 0 && stAsgn > 0 && stTpl > 0 && spCfg > 0) || (stConn === 0 && stAsgn === 0 && stTpl === 0 && spCfg === 0)).toBe(true);
      if (gCount > 0) sawIntactBeforeClear = true;
      if (gCount === 0 && !sawCleanAfterClear) sawCleanAfterClear = true;
      currentStage = stepped.stage;
    }
    expect(unitsChecked).toBeGreaterThanOrEqual(15);
    expect(sawIntactBeforeClear).toBe(true);
    expect(sawCleanAfterClear).toBe(true);

    // Abandon right after configuration (at objects_sweep) and verify Packet 1 Standard + key can be created again cleanly.
    sys.clock.advance(61_000);
    await freshStepUp();
    const abandonedAfterCat = Browser.ok(await admin.browser.mutate<Run>(
      "factoryReset.abandon", { runId: runBoundaries, confirmationHost: HOST },
    ));
    expect(abandonedAfterCat.state).toBe("abandoned");
    const recreated = await seedPacket1Standard();
    expect(recreated.productId).not.toBe(seeded.productId);

    // (3b): Abandon BEFORE the catalogue unit commits -> Packet 1 Standard is still visible and editable.
    sys.clock.advance(5 * 60_000 + 1);
    const runBeforeCat = await confirmAndWait({ staff: false, backups: false, configuration: true });
    sys.clock.advance(11 * 60_000);
    await freshStepUp();
    RUNNER_LIMITS.stepBudgetMs = STEP_BUDGET_MS;
    const pauseBeforeCat = vi.spyOn(sys.container.services.auditCenter, "sealPending").mockImplementation(async () => {
      const [[row]] = (await sys.t.pool.query(
        "SELECT stage FROM factory_reset_runs WHERE public_id = ?", [runBeforeCat],
      )) as unknown as [[{ stage: string | null }]];
      if (row?.stage === "configuration") {
        sys.clock.advance(SEAL_RETRY_BUDGET_MS + 1_000);
        throw new Error("pause before catalogue unit");
      }
      return origSeal();
    });
    try {
      Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId: runBeforeCat }));
    } finally {
      pauseBeforeCat.mockRestore();
    }
    // Commit just 1 configuration prerequisite unit (well before catalogue), then abandon.
    RUNNER_LIMITS.stepBudgetMs = 0;
    sys.clock.advance(5 * 60_000 + 1);
    await freshStepUp();
    Browser.ok(await admin.browser.mutate<Run>("factoryReset.continue", { runId: runBeforeCat }));
    sys.clock.advance(61_000);
    await freshStepUp();
    Browser.ok(await admin.browser.mutate<Run>("factoryReset.abandon", { runId: runBeforeCat, confirmationHost: HOST }));
    await assertZeroConfigOrphans();
    const listed = Browser.ok(await admin.browser.query<{ products: { publicId: string; rowVersion: number }[] }[]>("orders.admin.catalog.list"));
    const visibleProd = listed.flatMap((g) => g.products).find((p) => p.publicId === recreated.productId);
    expect(visibleProd).toBeDefined();
    Browser.ok(await admin.browser.mutate("orders.admin.catalog.updateProduct", {
      productId: recreated.productId, expectedVersion: visibleProd!.rowVersion, groupId: recreated.groupId,
      sortOrder: 0, active: true, name: "Synthetic Packet 1 Standard Edited", description: "Edited after abandon",
      features: ["Synthetic feature"], priceMinor: 12_000, currency: "USD", packetNumber: 1, tier: "Standard",
    }));

    // (2): Pre-existing orphan catalog_products (missing group + missing versions) AND pre-existing orphan SSO role
    // mappings + SAML certificates (missing sso_configuration) are all completely cleaned by a later reset.
    const orphanCertPid = ulid(sys.clock.now().getTime() + 99);
    await sys.t.pool.query("DELETE FROM catalog_product_versions");
    await sys.t.pool.query("DELETE FROM catalog_groups");
    await sys.t.pool.query("DELETE FROM sso_configuration");
    await sys.t.pool.query("INSERT INTO sso_role_mappings (app_role_value, role) VALUES ('Synthetic.OrphanStaff', 'staff')");
    await sys.t.pool.query(
      `INSERT INTO sso_saml_certificates (public_id, fingerprint_sha256, certificate_pem, not_before, not_after, source)
       VALUES (?, ?, '-----BEGIN CERTIFICATE-----\\nORPHAN\\n-----END CERTIFICATE-----', ?, ?, 'manual')`,
      [orphanCertPid, "d".repeat(64), sys.clock.now(), new Date(sys.clock.now().getTime() + 86_400_000)],
    );
    expect(await countSql("SELECT COUNT(*) AS n FROM catalog_products p LEFT JOIN catalog_groups g ON g.id = p.group_id WHERE g.id IS NULL")).toBe(1);
    expect(await countSql("SELECT COUNT(*) AS n FROM sso_role_mappings")).toBe(1);
    expect(await countSql("SELECT COUNT(*) AS n FROM sso_saml_certificates")).toBe(1);
    sys.clock.advance(5 * 60_000 + 1);
    const runCleanOrphans = await confirmAndWait({ staff: false, backups: false, configuration: true });
    sys.clock.advance(11 * 60_000);
    await freshStepUp();
    RUNNER_LIMITS.stepBudgetMs = STEP_BUDGET_MS;
    const startedClean = Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId: runCleanOrphans }));
    const doneClean = startedClean.state === "running" ? await continueUntilDone(runCleanOrphans) : startedClean;
    expect(doneClean.state).toBe("completed");
    expect(await countSql("SELECT COUNT(*) AS n FROM catalog_products")).toBe(0);
    expect(await countSql("SELECT COUNT(*) AS n FROM catalog_groups")).toBe(0);
    expect(await countSql("SELECT COUNT(*) AS n FROM catalog_product_versions")).toBe(0);
    expect(await countSql("SELECT COUNT(*) AS n FROM sso_role_mappings")).toBe(0);
    expect(await countSql("SELECT COUNT(*) AS n FROM sso_saml_certificates")).toBe(0);
    await assertZeroConfigOrphans();
    // Recreate Packet 1 Standard with the exact same productKey after cleanup.
    await seedPacket1Standard();
  });

  it("N-25cj (LD-25-22): reseed notice omits 'Set up mail delivery again' when no mail settings were cleared, and includes it when cleared", async () => {
    // Ensure no resettable mail settings exist in platform_settings.
    await sys.t.pool.query(
      "DELETE FROM platform_settings WHERE setting_key IN ('integrations.smtp.config', 'integrations.smtp.password', 'integrations.graph.config', 'integrations.graph.client_secret', 'jobs.mail.routing', 'jobs.mail.sender', 'jobs.mail.capture')",
    );
    sys.clock.advance(5 * 60_000 + 1);
    const runNoMail = await confirmAndWait({ staff: false, backups: false, configuration: true });
    sys.clock.advance(11 * 60_000);
    await freshStepUp();
    const startedNoMail = Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId: runNoMail }));
    const doneNoMail = startedNoMail.state === "running" ? await continueUntilDone(runNoMail) : startedNoMail;
    expect(doneNoMail.state).toBe("completed");
    // Mutation caught: unconditional reseed mail notice would emit CONFIGURATION_RESET_MAIL_NOTICE here.
    expect(doneNoMail.notices).toContain(CONFIGURATION_RESET_NOTICE);
    expect(doneNoMail.notices).not.toContain(CONFIGURATION_RESET_MAIL_NOTICE);
    expect(doneNoMail.notices.join(" ")).not.toContain("Set up mail delivery again");

    // Now seed a resettable mail setting and run configuration reset again.
    await sys.t.pool.query(
      "INSERT INTO platform_settings (setting_key, kind, value_json, updated_at) VALUES ('jobs.mail.sender', 'json', '{\"from\":\"noreply@example.test\"}', ?) ON DUPLICATE KEY UPDATE value_json = VALUES(value_json)",
      [sys.clock.now()],
    );
    sys.clock.advance(5 * 60_000 + 1);
    const runWithMail = await confirmAndWait({ staff: false, backups: false, configuration: true });
    sys.clock.advance(11 * 60_000);
    await freshStepUp();
    const startedWithMail = Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId: runWithMail }));
    const doneWithMail = startedWithMail.state === "running" ? await continueUntilDone(runWithMail) : startedWithMail;
    expect(doneWithMail.state).toBe("completed");
    expect(doneWithMail.notices).toContain(CONFIGURATION_RESET_MAIL_NOTICE);
    expect(doneWithMail.notices).toContain(MAIL_SETTINGS_RESET);
  });

  it("N-25cb (LD-25-22): ensureEvidence bounds the audit seal lock wait and fails closed with AUDIT_SEAL_INCOMPLETE", async () => {
    sys.clock.advance(5 * 60_000 + 1);
    const runId = await confirmAndWait({ staff: false, backups: false, configuration: false });
    sys.clock.advance(11 * 60_000);
    await freshStepUp();
    RUNNER_LIMITS.stepBudgetMs = 0;
    RUNNER_LIMITS.sealLockWaitTimeoutSec = 1;
    // Start and step through non-deleting stages 0 and 1 so the next continue enters stage 2 (EVIDENCE_FROM_STAGE).
    Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId }));
    await sys.t.pool.query("UPDATE factory_reset_runs SET stage = 'orders', stage_index = 2 WHERE public_id = ?", [runId]);

    const blocker = await sys.t.pool.getConnection();
    try {
      await blocker.beginTransaction();
      await blocker.query("SELECT * FROM audit_chain_head WHERE id = 1 FOR UPDATE");
      const t0 = Date.now();
      // Mutation caught: unbounded sealPending lock wait would block for host default (~50s+) instead of failing within bounded retries.
      const res = Browser.ok(await admin.browser.mutate<Run>("factoryReset.continue", { runId }));
      const elapsedMs = Date.now() - t0;
      expect(res.state).toBe("failed");
      expect(res.lastReasonCode).toBe("AUDIT_SEAL_INCOMPLETE");
      expect(elapsedMs).toBeLessThan(15_000);
    } finally {
      await blocker.rollback().catch(() => {});
      blocker.release();
    }

    // Once lock is released, run can be abandoned cleanly so the gate is released.
    await freshStepUp();
    const abandoned = Browser.ok(await admin.browser.mutate<Run>("factoryReset.abandon", { runId, confirmationHost: HOST }));
    expect(abandoned.state).toBe("abandoned");
  });

  it("N-25ck (LD-25-22): atomic group ceiling allows at-limit, refuses over-limit at preview and confirm, and guards run-time defence in depth", async () => {
    const errMsg = (r: { res: { body?: { error?: { json?: { message?: string } } } } }) => String(r.res.body?.error?.json?.message ?? "");
    const countSql = async (q: string) => Number(((await sys.t.pool.query(q)) as unknown as [[{ n: unknown }]])[0]![0]!.n);
    const seedSsoRows = async (n: number) => {
      await sys.t.pool.query("DELETE FROM sso_role_mappings");
      await sys.t.pool.query("DELETE FROM sso_saml_certificates");
      await sys.t.pool.query("DELETE FROM sso_configuration");
      for (let i = 0; i < n; i += 1) {
        await sys.t.pool.query("INSERT INTO sso_role_mappings (app_role_value, role) VALUES (?, 'staff')", [`Synthetic.Role.${i}`]);
      }
    };

    // 1. Over-limit at preview (ceiling = 3, rows = 4): refused with CONFIGURATION_GROUP_TOO_LARGE, nothing scheduled, 0 rows deleted.
    // Mutation caught: removing the preview check allows preview to succeed when over-limit.
    await seedSsoRows(4);
    RUNNER_LIMITS.atomicGroupMaxRows = 3;
    const prevOver = await admin.browser.mutate<{ previewToken: string }>("factoryReset.preview", {
      options: { staff: false, backups: false, configuration: true },
    });
    expect(prevOver.error?.safe.reasonCode).toBe("CONFIGURATION_GROUP_TOO_LARGE");
    expect(errMsg(prevOver)).toContain("4 single sign-on records");
    expect(errMsg(prevOver)).toContain("3");
    expect(errMsg(prevOver)).toContain("one safe step");
    expect(errMsg(prevOver)).toContain("Nothing was scheduled and nothing was erased.");
    expect(errMsg(prevOver)).not.toContain("single-transaction");
    expect(await countSql("SELECT COUNT(*) AS n FROM sso_role_mappings")).toBe(4);
    expect(await isHeld(sys.t.db, sys.clock.now())).toBe(false);

    // 2. Over-limit at confirm (preview taken at limit 3, then 1 row added before confirm):
    // Mutation caught: removing the confirm check would return PREVIEW_STALE or schedule an oversized run instead of CONFIGURATION_GROUP_TOO_LARGE.
    await seedSsoRows(3);
    const prevAtLimit = Browser.ok(await admin.browser.mutate<{ previewToken: string; requiredAcknowledgements: string[] }>("factoryReset.preview", {
      options: { staff: false, backups: false, configuration: true },
    }));
    await sys.t.pool.query("INSERT INTO sso_role_mappings (app_role_value, role) VALUES ('Synthetic.Role.Late', 'staff')");
    await freshStepUp();
    const confirmOver = await admin.browser.mutate<Run>("factoryReset.confirm", {
      previewToken: prevAtLimit.previewToken,
      confirmationHost: HOST,
      acknowledgements: Object.fromEntries(prevAtLimit.requiredAcknowledgements.map((k) => [k, true])),
    });
    expect(confirmOver.error?.safe.reasonCode).toBe("CONFIGURATION_GROUP_TOO_LARGE");
    expect(errMsg(confirmOver)).toContain("Nothing was scheduled and nothing was erased.");
    expect(errMsg(confirmOver)).not.toContain("single-transaction");
    expect(await countSql("SELECT COUNT(*) AS n FROM sso_role_mappings")).toBe(4);
    expect(await isHeld(sys.t.db, sys.clock.now())).toBe(false);

    // 3. At-limit (rows === ceiling === 3) clears atomically.
    // Mutation caught: off-by-one (>= instead of >) would refuse at-limit.
    await seedSsoRows(3);
    sys.clock.advance(5 * 60_000 + 1);
    const runAtLimit = await confirmAndWait({ staff: false, backups: false, configuration: true });
    sys.clock.advance(11 * 60_000);
    await freshStepUp();
    const startedAtLimit = Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId: runAtLimit }));
    const doneAtLimit = startedAtLimit.state === "running" ? await continueUntilDone(runAtLimit) : startedAtLimit;
    expect(doneAtLimit.state).toBe("completed");
    expect(await countSql("SELECT COUNT(*) AS n FROM sso_role_mappings")).toBe(0);

    // 4. Run-time defence in depth: confirm at limit (3 rows), then add 1 row AFTER confirm before configuration stage runs.
    // Mutation caught: removing the run-time guard in atomicTablesBatch would delete the 4 rows instead of failing closed with 0 rows deleted.
    await seedSsoRows(3);
    sys.clock.advance(5 * 60_000 + 1);
    const runRuntime = await confirmAndWait({ staff: false, backups: false, configuration: true });
    await sys.t.pool.query("INSERT INTO sso_role_mappings (app_role_value, role) VALUES ('Synthetic.Role.AfterConfirm', 'staff')");
    sys.clock.advance(11 * 60_000);
    await freshStepUp();
    let cur = Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId: runRuntime }));
    while (cur.state === "running") {
      cur = Browser.ok(await admin.browser.mutate<Run>("factoryReset.continue", { runId: runRuntime }));
    }
    expect(cur.state).toBe("failed");
    expect(cur.lastReasonCode).toBe("CONFIGURATION_GROUP_TOO_LARGE");
    expect(cur.plainStatus).toContain("one safe step");
    expect(cur.plainStatus).toContain("nothing in that group was erased");
    expect(cur.plainStatus).toContain("Abandon this reset");
    expect(cur.plainStatus).not.toContain("single-transaction");
    // 0 rows deleted in the oversized SSO group.
    expect(await countSql("SELECT COUNT(*) AS n FROM sso_role_mappings")).toBe(4);
    await freshStepUp();
    Browser.ok(await admin.browser.mutate<Run>("factoryReset.abandon", { runId: runRuntime, confirmationHost: HOST }));
    await sys.t.pool.query("DELETE FROM sso_role_mappings");
  });

  it("Q25-14 / N-25co (LD-25-21/22/23): manifest-mismatched scheduled run hides start, shows reason, and cancels past windowEndsAt with step-up, audit, and gate release", async () => {
    const heldCount = async () => Number(((await sys.t.pool.query(HELD_SQL, [sys.clock.now()])) as unknown as [[{ held: unknown }]])[0]![0]!.held);
    const heldDbClock = async () => Number(((await sys.t.pool.query(HELD_SQL_DB_CLOCK)) as unknown as [[{ held: unknown }]])[0]![0]!.held);

    // 1. Matching-manifest scheduled run past windowEndsAt keeps WINDOW_CLOSED, can.start === true, and can.cancel === false.
    // Mutation caught: allowing late cancel for a matching manifest, or breaking can.start / plainStatus for matching manifests.
    sys.clock.advance(5 * 60_000 + 1);
    const runMatch = await confirmAndWait({ staff: false, backups: false, configuration: false });
    sys.clock.advance(11 * 60_000);
    const matchView = Browser.ok(await admin.browser.query<Run>("factoryReset.report", { runId: runMatch }));
    expect(matchView.can.start).toBe(true);
    expect(matchView.can.cancel).toBe(false);
    expect(matchView.plainStatus).not.toContain("upgraded");
    await freshStepUp();
    const matchCancel = await admin.browser.mutate<Run>("factoryReset.cancel", { runId: runMatch });
    expect(matchCancel.error?.safe.reasonCode).toBe("WINDOW_CLOSED");

    // 2. Simulate an upgrade changing the manifest on the scheduled run past windowEndsAt.
    // Mutations caught (N-25co): can.start still true on mismatched scheduled run; plainStatus missing MANIFEST_CHANGED guidance.
    await sys.t.pool.query("UPDATE factory_reset_runs SET manifest_version = 'old-manifest-before-upgrade' WHERE public_id = ?", [runMatch]);
    const mismatchView = Browser.ok(await admin.browser.query<Run>("factoryReset.report", { runId: runMatch }));
    expect(mismatchView.can.start).toBe(false);
    expect(mismatchView.can.cancel).toBe(true);
    expect(mismatchView.plainStatus).toContain("Cancel this scheduled reset");
    // start() stays refuse-only with MANIFEST_CHANGED.
    await freshStepUp();
    const startRefused = await admin.browser.mutate<Run>("factoryReset.start", { runId: runMatch });
    expect(startRefused.error?.safe.reasonCode).toBe("MANIFEST_CHANGED");
    expect(String(startRefused.res.body?.error?.json?.message ?? "")).toContain("Cancel this scheduled reset");

    // Mutation caught: skipping step-up on late cancel would succeed after step-up ages out.
    sys.clock.advance(3 * 60_000);
    const noStepUp = await admin.browser.mutate<Run>("factoryReset.cancel", { runId: runMatch });
    expect(noStepUp.error?.safe.reasonCode).toBe("STEP_UP_REQUIRED");

    // Cancel with fresh step-up succeeds, emits audited reason_code MANIFEST_CHANGED, and releases gate & upgrade SQL check.
    const [[{ maxId: beforeAuditId }]] = (await sys.t.pool.query("SELECT COALESCE(MAX(id), 0) AS maxId FROM audit_events")) as unknown as [[{ maxId: number }]];
    await freshStepUp();
    const cancelled = Browser.ok(await admin.browser.mutate<Run>("factoryReset.cancel", { runId: runMatch }));
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.lastReasonCode).toBe("MANIFEST_CHANGED");

    // Mutation caught: skipping the audit event or omitting reason_code MANIFEST_CHANGED.
    const [auditRows] = (await sys.t.pool.query(
      "SELECT reason_code, dropped_attributes FROM audit_events WHERE event_name = 'platform.factory_reset.cancelled' AND id > ?",
      [beforeAuditId],
    )) as unknown as [{ reason_code: string | null; dropped_attributes: number }[]];
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]!.reason_code).toBe("MANIFEST_CHANGED");
    expect(auditRows[0]!.dropped_attributes).toBe(0);

    // Mutation caught: gate or upgrade SQL query still seeing the cancelled run as held.
    expect(await isHeld(sys.t.db, sys.clock.now())).toBe(false);
    expect(await heldCount()).toBe(0);
    expect(await heldDbClock()).toBe(0);

    // Immediate new preview succeeds without waiting up to 60 minutes.
    const newPrev = Browser.ok(await admin.browser.mutate<{ previewToken: string }>("factoryReset.preview", {
      options: { staff: false, backups: false, configuration: false },
    }));
    expect(newPrev.previewToken).toBeTruthy();

    // 3. Started run with mismatched manifest CANNOT be cancelled (stays INVALID_STATE; must be abandoned).
    // Mutation caught: allowing late cancel on a started run would cancel instead of INVALID_STATE.
    sys.clock.advance(5 * 60_000 + 1);
    const runStarted = await confirmAndWait({ staff: false, backups: false, configuration: false });
    sys.clock.advance(11 * 60_000);
    await freshStepUp();
    RUNNER_LIMITS.stepBudgetMs = 0;
    Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId: runStarted }));
    await sys.t.pool.query("UPDATE factory_reset_runs SET manifest_version = 'old-manifest-before-upgrade' WHERE public_id = ?", [runStarted]);
    const startedView = Browser.ok(await admin.browser.query<Run>("factoryReset.report", { runId: runStarted }));
    expect(startedView.can.cancel).toBe(false);
    await freshStepUp();
    const cancelStarted = await admin.browser.mutate<Run>("factoryReset.cancel", { runId: runStarted });
    expect(cancelStarted.error?.safe.reasonCode).toBe("INVALID_STATE");
    await freshStepUp();
    Browser.ok(await admin.browser.mutate<Run>("factoryReset.abandon", { runId: runStarted, confirmationHost: HOST }));
  });

  it("L-25cv (LD-25-25): atomic group limit enforces the sum across tables in the same group at preview, confirm, and run time", async () => {
    const countSql = async (q: string) => Number(((await sys.t.pool.query(q)) as unknown as [[{ n: unknown }]])[0]![0]!.n);
    const insertSamlCert = async (tag: string, hexChar: string) => {
      await sys.t.pool.query(
        `INSERT INTO sso_saml_certificates (public_id, fingerprint_sha256, certificate_pem, not_before, not_after, source)
         VALUES (?, ?, ?, '2026-01-01 00:00:00', '2027-01-01 00:00:00', 'manual')`,
        [ulid(), hexChar.repeat(64), `synthetic-cert-${tag}`],
      );
    };
    const seedSplitSso = async (roleCount: number, certCount: number) => {
      await sys.t.pool.query("DELETE FROM sso_role_mappings");
      await sys.t.pool.query("DELETE FROM sso_saml_certificates");
      await sys.t.pool.query("DELETE FROM sso_configuration");
      for (let i = 0; i < roleCount; i += 1) {
        await sys.t.pool.query("INSERT INTO sso_role_mappings (app_role_value, role) VALUES (?, 'staff')", [`Synthetic.SplitRole.${i}`]);
      }
      const hexChars = ["a", "b", "c", "d"];
      for (let i = 0; i < certCount; i += 1) {
        await insertSamlCert(`init-${i}`, hexChars[i]!);
      }
    };

    try {
      RUNNER_LIMITS.atomicGroupMaxRows = 3;

      // 1. Preview: 2 rows in sso_role_mappings + 2 rows in sso_saml_certificates (each <= 3, sum 4 > 3).
      // Mutation caught: checking count per table instead of group sum in inventory.ts findOversizedAtomicGroup.
      await seedSplitSso(2, 2);
      const prevOver = await admin.browser.mutate<{ previewToken: string }>("factoryReset.preview", {
        options: { staff: false, backups: false, configuration: true },
      });
      expect(prevOver.error?.safe.reasonCode).toBe("CONFIGURATION_GROUP_TOO_LARGE");
      expect(await countSql("SELECT COUNT(*) AS n FROM sso_role_mappings")).toBe(2);
      expect(await countSql("SELECT COUNT(*) AS n FROM sso_saml_certificates")).toBe(2);
      expect(await isHeld(sys.t.db, sys.clock.now())).toBe(false);

      // 2. Confirm: preview at 2 + 1 = 3 (under limit), then add 1 cert so 2 + 2 = 4 > 3 before confirm.
      // Mutation caught: checking count per table at confirm in inventory.ts.
      await seedSplitSso(2, 1);
      const prevAtLimit = Browser.ok(await admin.browser.mutate<{ previewToken: string; requiredAcknowledgements: string[] }>("factoryReset.preview", {
        options: { staff: false, backups: false, configuration: true },
      }));
      await insertSamlCert("confirm-late", "e");
      await freshStepUp();
      const confirmOver = await admin.browser.mutate<Run>("factoryReset.confirm", {
        previewToken: prevAtLimit.previewToken,
        confirmationHost: HOST,
        acknowledgements: Object.fromEntries(prevAtLimit.requiredAcknowledgements.map((k) => [k, true])),
      });
      expect(confirmOver.error?.safe.reasonCode).toBe("CONFIGURATION_GROUP_TOO_LARGE");
      expect(await countSql("SELECT COUNT(*) AS n FROM sso_role_mappings")).toBe(2);
      expect(await countSql("SELECT COUNT(*) AS n FROM sso_saml_certificates")).toBe(2);
      expect(await isHeld(sys.t.db, sys.clock.now())).toBe(false);

      // 3. Run time (atomicTablesBatch): confirm at 2 + 1 = 3, then add 1 cert AFTER confirm so 2 + 2 = 4 > 3.
      // Mutation caught: checking count per table instead of group sum in runner.ts atomicTablesBatch.
      await seedSplitSso(2, 1);
      sys.clock.advance(5 * 60_000 + 1);
      const runRuntime = await confirmAndWait({ staff: false, backups: false, configuration: true });
      await insertSamlCert("runtime-late", "f");
      sys.clock.advance(11 * 60_000);
      await freshStepUp();
      let cur = Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId: runRuntime }));
      while (cur.state === "running") {
        cur = Browser.ok(await admin.browser.mutate<Run>("factoryReset.continue", { runId: runRuntime }));
      }
      expect(cur.state).toBe("failed");
      expect(cur.lastReasonCode).toBe("CONFIGURATION_GROUP_TOO_LARGE");
      expect(await countSql("SELECT COUNT(*) AS n FROM sso_role_mappings")).toBe(2);
      expect(await countSql("SELECT COUNT(*) AS n FROM sso_saml_certificates")).toBe(2);
      await freshStepUp();
      Browser.ok(await admin.browser.mutate<Run>("factoryReset.abandon", { runId: runRuntime, confirmationHost: HOST }));
      expect(await isHeld(sys.t.db, sys.clock.now())).toBe(false);
    } finally {
      await sys.t.pool.query("DELETE FROM sso_role_mappings");
      await sys.t.pool.query("DELETE FROM sso_saml_certificates");
      await sys.t.pool.query("DELETE FROM sso_configuration");
    }
  });

  it("N-25cx (LD-25-25): CONFIGURATION_GROUP_TOO_LARGE wording reflects earlierErased in both runner DomainError and view plainStatus", async () => {
    const runner = createRunner({
      db: sys.t.db,
      clock: sys.clock,
      logger: silentLogger,
      config: sys.config,
      audit: sys.container.services.audit,
      services: sys.container.services,
    } as unknown as Parameters<typeof createRunner>[0]);
    const seedSsoRoles = async (n: number) => {
      await sys.t.pool.query("DELETE FROM sso_role_mappings");
      await sys.t.pool.query("DELETE FROM sso_saml_certificates");
      await sys.t.pool.query("DELETE FROM sso_configuration");
      for (let i = 0; i < n; i += 1) {
        await sys.t.pool.query("INSERT INTO sso_role_mappings (app_role_value, role) VALUES (?, 'staff')", [`Synthetic.BranchRole.${i}`]);
      }
    };
    const invokeRunnerStepDirectly = async (runPublicId: string): Promise<DomainError> => {
      const [[row]] = (await sys.t.pool.query(
        "SELECT id, fencing_token AS token, lease_session_id AS keepSessionId FROM factory_reset_runs WHERE public_id = ?",
        [runPublicId],
      )) as unknown as [[{ id: number; token: number; keepSessionId: string | null }]];
      const nextToken = Number(row!.token) + 1;
      const owner = ulid();
      await sys.t.pool.query(
        "UPDATE factory_reset_runs SET state = 'running', fencing_token = ?, lease_owner = ?, lease_expires_at = ? WHERE id = ?",
        [nextToken, owner, new Date(sys.clock.now().getTime() + LEASE_MS), row!.id],
      );
      try {
        await runner.step({
          runId: Number(row!.id),
          runPublicId,
          token: nextToken,
          owner,
          keepSessionId: String(row!.keepSessionId ?? ""),
        });
        throw new Error("expected runner.step to throw CONFIGURATION_GROUP_TOO_LARGE");
      } catch (err) {
        expect(err).toBeInstanceOf(DomainError);
        return err as DomainError;
      } finally {
        await sys.t.pool.query(
          "UPDATE factory_reset_runs SET state = 'failed', lease_expires_at = NULL WHERE id = ?",
          [row!.id],
        );
      }
    };

    /**
     * The progress the runner records for a table it found empty (runner.ts tableBatch / atomicTablesBatch): the table
     * is added to done, its watermark is COALESCE(MAX(id), 0) = 0 when it has an id column and null otherwise, and
     * nothing is added to removed. Written for every configuration table before the group that holds groupTable, in
     * runner order. Rows may remain in those tables (a watermark of 0 would let verify() pass over them), so the run
     * must not reach verify: it must stop at the group and be abandoned, which the caller asserts.
     */
    const markConfigurationDoneBeforeGroup = async (runPublicId: string, groupTable: string) => {
      const order = [...CONFIGURATION_PREREQUISITES, ...STAGE_TABLES.configuration];
      const group = CONFIGURATION_ATOMIC_GROUP_SPECS.find((g) => g.tables.includes(groupTable))!;
      const before = order.slice(0, Math.min(...group.tables.map((table) => order.indexOf(table))));
      expect(before.length).toBeGreaterThan(0);
      expect(group.tables.filter((table) => before.includes(table))).toEqual([]);
      const [idRows] = (await sys.t.pool.query(
        "SELECT table_name AS t FROM information_schema.columns WHERE table_schema = DATABASE() AND column_name = 'id'",
      )) as unknown as [{ t: string }[]];
      const withId = new Set(idRows.map((r) => r.t));
      const [[row]] = (await sys.t.pool.query(
        "SELECT counts_json AS counts FROM factory_reset_runs WHERE public_id = ?",
        [runPublicId],
      )) as unknown as [[{ counts: string }]];
      const progress = JSON.parse(row!.counts) as { done: string[]; watermarks: Record<string, number | null>; removed: Record<string, number> };
      const removedBefore = { ...progress.removed };
      for (const table of before) {
        if (progress.done.includes(table)) continue;
        if (!(table in progress.watermarks)) progress.watermarks[table] = withId.has(table) ? 0 : null;
        progress.done.push(table);
      }
      expect(progress.removed).toEqual(removedBefore);
      await sys.t.pool.query("UPDATE factory_reset_runs SET counts_json = ? WHERE public_id = ?", [JSON.stringify(progress), runPublicId]);
    };

    try {
      RUNNER_LIMITS.atomicGroupMaxRows = 3;

      // Branch 1: configuration-only run where earlier stages erased 0 non-session records.
      // Mutations caught: swapping earlierErased ternary branches in runner.ts and in service.ts.
      await seedSsoRoles(3);
      sys.clock.advance(5 * 60_000 + 1);
      const runConfigOnly = await confirmAndWait({ staff: false, backups: false, configuration: true });
      await sys.t.pool.query("INSERT INTO sso_role_mappings (app_role_value, role) VALUES ('Synthetic.BranchRole.LateA', 'staff')");
      sys.clock.advance(11 * 60_000);
      await freshStepUp();
      RUNNER_LIMITS.stepBudgetMs = 0;
      Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId: runConfigOnly }));
      const configIdx = FACTORY_RESET_STAGES.indexOf("configuration");
      await sys.t.pool.query(
        "UPDATE factory_reset_runs SET stage = 'configuration', stage_index = ? WHERE public_id = ?",
        [configIdx, runConfigOnly],
      );
      // N-25da: models "the tables before the SSO group were already empty"; this branch tests the wording when nothing was erased earlier.
      // It edits this run's progress state only, no data, so the branch no longer depends on test order.
      await markConfigurationDoneBeforeGroup(runConfigOnly, "sso_role_mappings");
      let curA = Browser.ok(await admin.browser.mutate<Run>("factoryReset.continue", { runId: runConfigOnly }));
      while (curA.state === "running") {
        curA = Browser.ok(await admin.browser.mutate<Run>("factoryReset.continue", { runId: runConfigOnly }));
      }
      RUNNER_LIMITS.stepBudgetMs = STEP_BUDGET_MS;
      expect(curA.state).toBe("failed");
      expect(curA.lastReasonCode).toBe("CONFIGURATION_GROUP_TOO_LARGE");
      expect(curA.removed.filter((r) => r.category !== "sessions" && r.count > 0)).toEqual([]);
      expect(curA.plainStatus).toContain("earlier steps erased no records");
      expect(curA.plainStatus).not.toContain("already erased data");
      const viewA = Browser.ok(await admin.browser.query<Run>("factoryReset.report", { runId: runConfigOnly }));
      expect(viewA.plainStatus).toContain("earlier steps erased no records");
      expect(viewA.plainStatus).not.toContain("already erased data");
      const runnerErrA = await invokeRunnerStepDirectly(runConfigOnly);
      expect(runnerErrA.reasonCode).toBe("CONFIGURATION_GROUP_TOO_LARGE");
      expect(runnerErrA.safeMessage).toContain("earlier steps erased no records");
      expect(runnerErrA.safeMessage).not.toContain("already erased data");
      await freshStepUp();
      const abandonedA = Browser.ok(await admin.browser.mutate<Run>("factoryReset.abandon", { runId: runConfigOnly, confirmationHost: HOST }));
      expect(abandonedA.state).toBe("abandoned"); // N-25da: the run marked done above never reaches verify.

      // Branch 2: run where customers were removed before the configuration stage (earlierErased === true).
      // Mutations caught: swapping earlierErased ternary branches in runner.ts and in service.ts.
      const custPublicId = ulid();
      await sys.t.pool.query(
        `INSERT INTO users (public_id, role, status, email_enc, email_index, name_enc)
         SELECT ?, 'customer', 'active', email_enc, REPEAT('d', 64), name_enc FROM users WHERE public_id = ?`,
        [custPublicId, admin.publicId],
      );
      await seedSsoRoles(3);
      sys.clock.advance(5 * 60_000 + 1);
      const runWithCustomer = await confirmAndWait({ staff: false, backups: false, configuration: true });
      await sys.t.pool.query("INSERT INTO sso_role_mappings (app_role_value, role) VALUES ('Synthetic.BranchRole.LateB', 'staff')");
      sys.clock.advance(11 * 60_000);
      await freshStepUp();
      let curB = Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId: runWithCustomer }));
      while (curB.state === "running") {
        curB = Browser.ok(await admin.browser.mutate<Run>("factoryReset.continue", { runId: runWithCustomer }));
      }
      expect(curB.state).toBe("failed");
      expect(curB.lastReasonCode).toBe("CONFIGURATION_GROUP_TOO_LARGE");
      expect(curB.removed.some((r) => r.category !== "sessions" && r.count > 0)).toBe(true);
      expect(curB.plainStatus).toContain("already erased data");
      expect(curB.plainStatus).not.toContain("earlier steps erased no records");
      const viewB = Browser.ok(await admin.browser.query<Run>("factoryReset.report", { runId: runWithCustomer }));
      expect(viewB.plainStatus).toContain("already erased data");
      expect(viewB.plainStatus).not.toContain("earlier steps erased no records");
      const runnerErrB = await invokeRunnerStepDirectly(runWithCustomer);
      expect(runnerErrB.reasonCode).toBe("CONFIGURATION_GROUP_TOO_LARGE");
      expect(runnerErrB.safeMessage).toContain("already erased data");
      expect(runnerErrB.safeMessage).not.toContain("earlier steps erased no records");
      await freshStepUp();
      Browser.ok(await admin.browser.mutate<Run>("factoryReset.abandon", { runId: runWithCustomer, confirmationHost: HOST }));
    } finally {
      await sys.t.pool.query("DELETE FROM sso_role_mappings");
      await sys.t.pool.query("DELETE FROM sso_saml_certificates");
      await sys.t.pool.query("DELETE FROM sso_configuration");
    }
  });
});
