/**
 * Increment 25, lead's merge items 3b and 3c.
 *  - D12 interleavings, driven with a second MySQL connection holding an uncommitted write:
 *    (1) a backup starting while confirm counts: confirm's locking BACKUP_RUNNING read waits for the backup's
 *        uncommitted `running` row, then refuses;
 *    (2) a reset committed while a backup is starting: the backup passed its first (plain) check, and the FOR SHARE
 *        re-check after its `running` row waits for the run row, sees it and refuses; the archive row ends `failed`;
 *    (3) a backup starting during a running run refuses at the first check and writes no archive row.
 *  - A5.4: host recovery while a run is open succeeds, the run row is unchanged and the gate stays held.
 *  - A5.1: the sole administrator, recovered mid-run, signs in with the temporary password, completes the forced
 *    steps with the gate held, steps up, takes the lease over and continues the run to completion.
 */
import { randomBytes } from "node:crypto";
import type { PoolConnection } from "mysql2/promise";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { recoverAdministrator } from "../../scripts/ops/lib/recoverAdmin.js";
import { RUNNER_LIMITS, STEP_BUDGET_MS } from "../../server/modules/factoryReset/runner.js";
import { HOST, bootstrapAdmin, Browser, createSystem, enrolTotp, stepUp, type ReadyAdmin, type System } from "./harness.js";

let sys: System;
let admin: ReadyAdmin;

type Preview = { previewToken: string; requiredAcknowledgements: string[] };
type Run = { runId: string; state: string; stage: string | null; lastReasonCode: string | null };

const freshStepUp = async () => { Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret)); };
async function count(query: string, params: unknown[] = []): Promise<number> {
  const [rows] = await sys.t.pool.query(query, params);
  return Number((rows as { n: number }[])[0]!.n);
}
/** Resolves to "pending" if the promise has not settled within `ms` of real time. */
const settledWithin = (p: Promise<unknown>, ms: number) =>
  Promise.race([p.then(() => "settled", () => "settled"), new Promise((r) => setTimeout(() => r("pending"), ms))]);

async function preview(options = { staff: false, backups: false, configuration: false }) {
  await freshStepUp();
  const p = Browser.ok(await admin.browser.mutate<Preview>("factoryReset.preview", { options }));
  await freshStepUp();
  return { previewToken: p.previewToken, confirmationHost: HOST, acknowledgements: Object.fromEntries(p.requiredAcknowledgements.map((k) => [k, true])) };
}

let conn: PoolConnection | null = null;

beforeAll(async () => {
  sys = await createSystem();
  admin = await bootstrapAdmin(sys, "zeus.greene@example.test");
  await freshStepUp();
  Browser.ok(await admin.browser.mutate("jobs.admin.setMaintenance", { active: true, expectedActive: false }));
  await sys.drainJobs();
  const current = Browser.ok(await admin.browser.query<{ version: number }>("jobs.admin.customerMaintenance"));
  Browser.ok(await admin.browser.mutate("jobs.admin.setCustomerMaintenance", {
    enabled: true, message: "Planned maintenance.", startsAt: null, endsAt: null, expectedVersion: current.version,
  }));
  // A synthetic backup key, generated per run, so runBackupDirect gets past its key check to the D12 re-check.
  vi.stubEnv("RP_BACKUP_KEY", randomBytes(32).toString("base64"));
}, 180_000);
afterEach(async () => {
  RUNNER_LIMITS.stepBudgetMs = STEP_BUDGET_MS;
  if (conn) { await conn.query("ROLLBACK").catch(() => undefined); conn.release(); conn = null; }
});
afterAll(async () => { vi.unstubAllEnvs(); await sys?.close(); });

describe("factory reset: D12 interleavings and host recovery mid-run", () => {
  it("D12 (1): a backup starting while confirm counts makes confirm wait on its row, then refuse BACKUP_RUNNING", async () => {
    const input = await preview();
    conn = await sys.t.pool.getConnection();
    await conn.query("BEGIN");
    // What runBackupDirect's second transaction holds before it commits: its `running` row.
    await conn.query(`INSERT INTO backup_archives (public_id, state, installation_id, release_ref, created_at, updated_at)
      VALUES ('01JZZZZZZZZZZZZZZZZZZZBK01', 'running', 'synthetic', 'synthetic', ?, ?)`, [sys.clock.now(), sys.clock.now()]);
    const confirm = admin.browser.mutate("factoryReset.confirm", input);
    expect(await settledWithin(confirm, 750)).toBe("pending"); // the locking read waits for the backup's row
    await conn.query("COMMIT");
    // The backup's row is committed `running`, so confirm's re-check refuses with the backup's own reason.
    expect((await confirm).error?.safe.reasonCode).toBe("BACKUP_RUNNING");
    expect(await count("SELECT COUNT(*) AS n FROM factory_reset_runs")).toBe(0);
    expect(await sys.container.services.factoryReset.gate.isHeld()).toBe(false);
    await sys.t.pool.query("UPDATE backup_archives SET state = 'failed', reason_code = 'SYNTHETIC' WHERE public_id = '01JZZZZZZZZZZZZZZZZZZZBK01'");
  });

  it("D12 (2): a reset committed while a backup is starting is seen by the FOR SHARE re-check; the archive row ends failed", async () => {
    const [[user]] = (await sys.t.pool.query("SELECT id FROM users WHERE public_id = ?", [admin.publicId])) as unknown as [[{ id: number }]];
    conn = await sys.t.pool.getConnection();
    await conn.query("BEGIN");
    const now = sys.clock.now();
    // An open run that the backup's first (plain) read cannot see yet: confirm's insert, before its commit.
    await conn.query(`INSERT INTO factory_reset_runs (public_id, state, options_json, fingerprint, preview_token_hash, actor_user_id,
        actor_session_id, acknowledgements_json, confirmed_at, window_ends_at, start_deadline, counts_json, not_removed_json, evidence_state,
        evidence_json, manifest_version, active_slot)
      VALUES ('01JZZZZZZZZZZZZZZZZZZZRUNX', 'scheduled', '{"staff":false,"backups":false,"configuration":false}', ?, ?, ?, '01JZZZZZZZZZZZZZZZZZZZSESS',
        '[]', ?, ?, ?, '{}', '{}', 'pending', '{}', 'synthetic', 1)`,
      ["0".repeat(64), "0".repeat(64), user!.id, now, new Date(now.getTime() + 600_000), new Date(now.getTime() + 3_600_000)]);
    const backup = sys.container.services.backup.runBackupDirect({ backupPublicId: "01JZZZZZZZZZZZZZZZZZZZBK02" });
    expect(await settledWithin(backup, 750)).toBe("pending"); // the re-check waits for the run row
    await conn.query("COMMIT");
    await expect(backup).rejects.toMatchObject({ reasonCode: "FACTORY_RESET_IN_PROGRESS" });
    const [[row]] = (await sys.t.pool.query("SELECT state, reason_code AS reason, storage_key AS `key` FROM backup_archives WHERE public_id = '01JZZZZZZZZZZZZZZZZZZZBK02'")) as unknown as [[{ state: string; reason: string; key: string | null }]];
    expect(row).toEqual({ state: "failed", reason: "FACTORY_RESET_IN_PROGRESS", key: null });
    await sys.t.pool.query("UPDATE factory_reset_runs SET state = 'cancelled', active_slot = NULL WHERE public_id = '01JZZZZZZZZZZZZZZZZZZZRUNX'");
    expect(await sys.container.services.factoryReset.gate.isHeld()).toBe(false);
  });

  it("N-25n: a real deadlock between a starting backup and confirm never surfaces as a 500", async () => {
    const input = await preview();
    conn = await sys.t.pool.getConnection();
    await conn.query("BEGIN");
    // The backup's transaction: its running row first ...
    await conn.query(`INSERT INTO backup_archives (public_id, state, installation_id, release_ref, created_at, updated_at)
      VALUES ('01JZZZZZZZZZZZZZZZZZZZBK03', 'running', 'synthetic', 'synthetic', ?, ?)`, [sys.clock.now(), sys.clock.now()]);
    // ... confirm inserts its run row and waits on the archives ...
    const confirm = admin.browser.mutate<Run>("factoryReset.confirm", input);
    expect(await settledWithin(confirm, 750)).toBe("pending");
    // ... then the backup's FOR SHARE re-check of the run rows closes the cycle: InnoDB rolls one side back.
    const backupSide = await conn.query("SELECT id FROM factory_reset_runs WHERE active_slot = 1 FOR SHARE").then(() => "waited", (e: unknown) => e);
    if (backupSide === "waited") await conn.query("COMMIT"); else await conn.query("ROLLBACK");
    conn.release();
    conn = null;
    const result = await confirm;
    expect(result.status).not.toBe(500);
    if (backupSide === "waited") {
      // Confirm was the victim: it retried, waited for the committed running row, and refused BACKUP_RUNNING.
      expect(result.error?.safe.reasonCode).toBe("BACKUP_RUNNING");
      await sys.t.pool.query("UPDATE backup_archives SET state = 'failed', reason_code = 'SYNTHETIC' WHERE public_id = '01JZZZZZZZZZZZZZZZZZZZBK03'");
    } else {
      // The backup side was the victim (errno 1213; runBackupDirect retries it): confirm went through.
      expect((backupSide as { errno?: number }).errno).toBe(1213);
      expect(result.data?.state).toBe("scheduled");
      await freshStepUp();
      Browser.ok(await admin.browser.mutate("factoryReset.cancel", { runId: result.data!.runId }));
    }
    expect(await sys.container.services.factoryReset.gate.isHeld()).toBe(false);
  });

  it("D12 (3) and A5.4: during a running run a backup refuses before writing a row; host recovery succeeds and leaves the run as it was", async () => {
    const confirmed = Browser.ok(await admin.browser.mutate<Run>("factoryReset.confirm", await preview()));
    sys.clock.advance(11 * 60_000);
    await freshStepUp();
    RUNNER_LIMITS.stepBudgetMs = 0;
    Browser.ok(await admin.browser.mutate<Run>("factoryReset.start", { runId: confirmed.runId }));
    for (let i = 0; i < 2; i += 1) Browser.ok(await admin.browser.mutate<Run>("factoryReset.continue", { runId: confirmed.runId }));

    const archivesBefore = await count("SELECT COUNT(*) AS n FROM backup_archives");
    await expect(sys.container.services.backup.runBackupDirect()).rejects.toMatchObject({ reasonCode: "FACTORY_RESET_IN_PROGRESS" });
    expect(await count("SELECT COUNT(*) AS n FROM backup_archives")).toBe(archivesBefore);

    const [runBefore] = await sys.t.pool.query("SELECT * FROM factory_reset_runs ORDER BY id");
    const { password } = await recoverAdministrator(sys.container.services, admin.email, admin.email);
    const [runAfter] = await sys.t.pool.query("SELECT * FROM factory_reset_runs ORDER BY id");
    expect(runAfter).toEqual(runBefore);
    expect(await sys.container.services.factoryReset.gate.isHeld()).toBe(true);
    expect(await count("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'")).toBe(1);
    admin = { ...admin, password, secret: "" };
  });

  it("A5.1: the recovered sole administrator completes the forced steps with the gate held, steps up and finishes the run", async () => {
    const [[open]] = (await sys.t.pool.query("SELECT public_id AS runId FROM factory_reset_runs WHERE active_slot = 1")) as unknown as [[{ runId: string }]];
    const browser = sys.browser();
    // Recovery cleared every factor: enrol TOTP first, then the forced password change (recover-admin.test.ts order).
    expect(Browser.ok(await browser.mutate<{ nextStep: string | null }>("identity.signIn", { email: admin.email, password: admin.password })).nextStep).toBe("enroll_mfa");
    const { secret } = await enrolTotp(sys, browser);
    const newPassword = "synthetic recovered passphrase 77";
    expect(Browser.ok(await browser.mutate<{ nextStep: string | null }>("identity.changePassword", { currentPassword: admin.password, newPassword })).nextStep).toBeNull();
    expect(await sys.container.services.factoryReset.gate.isHeld()).toBe(true);
    admin = { ...admin, browser, password: newPassword, secret };

    sys.clock.advance(61_000); // the old session's lease lapses (its session was revoked by the recovery)
    await freshStepUp();
    let run = Browser.ok(await browser.mutate<Run>("factoryReset.continue", { runId: open!.runId }));
    for (let i = 0; i < 40 && run.state === "running"; i += 1) {
      run = Browser.ok(await browser.mutate<Run>("factoryReset.continue", { runId: open!.runId }));
    }
    expect(run).toMatchObject({ state: "completed" });
    expect(await sys.container.services.factoryReset.gate.isHeld()).toBe(false);
    expect(await count("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'")).toBe(1);
  });
});
