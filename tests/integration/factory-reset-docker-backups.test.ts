/**
 * Increment 25 (contract D7.2, D14; lead's ruling of 2026-12-23): a Docker installation keeps no backups, so the
 * `backups` option is native only. Readiness names the installation kind, and the server refuses the option on
 * Docker at preview and at confirm (`BACKUPS_NOT_AVAILABLE`), before anything is read or written. N-25ad: a run row that
 * still asks for it (a restored database, or a confirm before RP_INSTALL_KIND changed) finishes on Docker without
 * touching any archive, with a named notice and audit reason; native behaviour is covered by the run journey.
 * Real MySQL, real HTTP stack, fake clock. SYNTHETIC data only (example.test).
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ulid } from "../../server/core/ids.js";
import { BACKUPS_DELETED, BACKUPS_DOCKER, BACKUPS_KEPT, BACKUPS_SKIPPED_DOCKER, BACKUPS_SKIPPED_REASON } from "../../server/modules/factoryReset/runner.js";
import { factoryResetRuns } from "../../server/modules/factoryReset/schema.js";
import { REASON_TEXT } from "../../server/modules/factoryReset/service.js";
import { signPreviewToken } from "../../server/modules/factoryReset/token.js";
import { createObjectStorage } from "../../server/modules/files/storage.js";
import { createFieldCrypto } from "../../server/security/fieldCrypto.js";
import { silentLogger } from "../helpers/fakes.js";
import { HOST, bootstrapAdmin, Browser, createSystem, stepUp, type ReadyAdmin, type System } from "./harness.js";

const BACKUPS = { staff: false, backups: true, configuration: false };
const NO_OPTIONS = { staff: false, backups: false, configuration: false };

let docker: System;
let native: System;
let dockerAdmin: ReadyAdmin;
let nativeAdmin: ReadyAdmin;

async function maintenanceOn(sys: System, admin: ReadyAdmin): Promise<void> {
  Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret));
  Browser.ok(await admin.browser.mutate("jobs.admin.setMaintenance", { active: true, expectedActive: false }));
  await sys.drainJobs();
  const current = Browser.ok(await admin.browser.query<{ version: number }>("jobs.admin.customerMaintenance"));
  Browser.ok(await admin.browser.mutate("jobs.admin.setCustomerMaintenance", {
    enabled: true, message: "Planned maintenance.", startsAt: null, endsAt: null, expectedVersion: current.version,
  }));
}

async function auditCount(sys: System, eventName: string): Promise<number> {
  return (await sys.audit({ eventName })).length;
}

beforeAll(async () => {
  docker = await createSystem({ installKind: "docker" });
  native = await createSystem();
  dockerAdmin = await bootstrapAdmin(docker, "zeus.greene@example.test");
  nativeAdmin = await bootstrapAdmin(native, "zeus.greene@example.test");
  await maintenanceOn(docker, dockerAdmin);
  await maintenanceOn(native, nativeAdmin);
}, 180_000);
afterAll(async () => {
  await docker?.close();
  await native?.close();
});

describe("factory reset backups option is native only (D7.2, D14)", () => {
  it("readiness names the installation kind", async () => {
    expect(Browser.ok(await dockerAdmin.browser.query<{ installationKind: string }>("factoryReset.readiness")).installationKind).toBe("docker");
    expect(Browser.ok(await nativeAdmin.browser.query<{ installationKind: string }>("factoryReset.readiness")).installationKind).toBe("native");
  });

  it("refuses a preview with the backups option on Docker, and still previews without it with the Docker backups notice (L-25au)", async () => {
    Browser.ok(await stepUp(docker, dockerAdmin.browser, dockerAdmin.password, dockerAdmin.secret));
    const refused = await dockerAdmin.browser.mutate("factoryReset.preview", { options: BACKUPS });
    expect(refused.error?.safe.reasonCode).toBe("BACKUPS_NOT_AVAILABLE");
    const refusalMessage = String(refused.res.body?.error?.json?.message ?? "");
    expect(refusalMessage).toBe(REASON_TEXT.BACKUPS_NOT_AVAILABLE);
    expect(refusalMessage).not.toContain("keeps no backups");
    expect(refusalMessage).not.toContain("no local archives");
    expect(refusalMessage).not.toContain("no local backups");
    expect(await auditCount(docker, "platform.factory_reset.previewed")).toBe(0);
    const p = Browser.ok(await dockerAdmin.browser.mutate<{ backupsNotice: string }>("factoryReset.preview", { options: NO_OPTIONS }));
    expect(p.backupsNotice).toBe(BACKUPS_DOCKER);
    expect(p.backupsNotice).not.toBe(BACKUPS_KEPT);
    expect(p.backupsNotice).not.toContain("keeps no backups");
    expect(p.backupsNotice).not.toContain("no local archives");
    expect(p.backupsNotice).not.toContain("no local backups");
    expect(p.backupsNotice).not.toContain("kept on this server");
    const previewEvents = await docker.audit({ eventName: "platform.factory_reset.previewed" });
    expect(previewEvents.length).toBeGreaterThanOrEqual(2);
    expect(new Set(previewEvents.map((e) => e.correlationId)).size).toBe(1);
  });

  it("refuses confirm on Docker for a validly signed preview token that carries the backups option", async () => {
    Browser.ok(await stepUp(docker, dockerAdmin.browser, dockerAdmin.password, dockerAdmin.secret));
    const valid = Browser.ok(await dockerAdmin.browser.mutate<{ previewToken: string }>("factoryReset.preview", { options: NO_OPTIONS }));
    const payload = JSON.parse(Buffer.from(valid.previewToken.split(".")[0]!, "base64url").toString()) as Record<string, unknown>;
    // A token the server itself would accept (same key, actor, session and expiry): only the option differs.
    const { v: _v, nonce: _nonce, ...rest } = payload;
    const previewToken = signPreviewToken(createFieldCrypto(docker.config), {
      ...(rest as Parameters<typeof signPreviewToken>[1]), options: BACKUPS,
    });
    const refused = await dockerAdmin.browser.mutate("factoryReset.confirm", {
      previewToken, confirmationHost: HOST, acknowledgements: {},
    });
    expect(refused.error?.safe.reasonCode).toBe("BACKUPS_NOT_AVAILABLE");
    expect(await docker.t.db.select().from(factoryResetRuns)).toHaveLength(0);
    expect(await auditCount(docker, "platform.factory_reset.confirmed")).toBe(0);
  });

  it("previews the backups option on a native installation with native kept/deleted notices (L-25au)", async () => {
    Browser.ok(await stepUp(native, nativeAdmin.browser, nativeAdmin.password, nativeAdmin.secret));
    const pOn = Browser.ok(await nativeAdmin.browser.mutate<{ options: typeof BACKUPS; backupsNotice: string }>(
      "factoryReset.preview", { options: BACKUPS }));
    expect(pOn.options.backups).toBe(true);
    expect(pOn.backupsNotice).toBe(BACKUPS_DELETED);
    const pOff = Browser.ok(await nativeAdmin.browser.mutate<{ options: typeof NO_OPTIONS; backupsNotice: string }>(
      "factoryReset.preview", { options: NO_OPTIONS }));
    expect(pOff.options.backups).toBe(false);
    expect(pOff.backupsNotice).toBe(BACKUPS_KEPT);
  });

  it("N-25ad: a run row that still asks to delete backups finishes on Docker and touches no archive", async () => {
    const storage = createObjectStorage({ config: { storageDir: docker.config.storageDir }, logger: silentLogger });
    const now = docker.clock.now();
    const archiveKey = storage.newKey("backups");
    await storage.put(archiveKey, Buffer.from("synthetic archive"));
    const archiveId = ulid(now.getTime() + 1);
    await docker.t.pool.query(`INSERT INTO backup_archives (public_id, state, installation_id, release_ref, storage_key, created_at, updated_at)
      VALUES (?, 'completed', 'synthetic-installation', 'synthetic', ?, ?, ?)`, [archiveId, archiveKey, now, now]);
    const archiveBefore = (await docker.t.pool.query("SELECT * FROM backup_archives WHERE public_id = ?", [archiveId]))[0];

    Browser.ok(await stepUp(docker, dockerAdmin.browser, dockerAdmin.password, dockerAdmin.secret));
    const p = Browser.ok(await dockerAdmin.browser.mutate<{ previewToken: string; requiredAcknowledgements: string[] }>(
      "factoryReset.preview", { options: NO_OPTIONS }));
    Browser.ok(await stepUp(docker, dockerAdmin.browser, dockerAdmin.password, dockerAdmin.secret));
    const acknowledgements = Object.fromEntries(p.requiredAcknowledgements.map((key) => [key, true]));
    const confirmed = Browser.ok(await dockerAdmin.browser.mutate<{ runId: string }>("factoryReset.confirm", {
      previewToken: p.previewToken, confirmationHost: HOST, acknowledgements,
    }));
    // The row as a restored database or an earlier native configuration would carry it.
    await docker.t.db.update(factoryResetRuns).set({ optionsJson: JSON.stringify(BACKUPS) })
      .where(eq(factoryResetRuns.publicId, confirmed.runId));

    docker.clock.advance(11 * 60_000);
    Browser.ok(await stepUp(docker, dockerAdmin.browser, dockerAdmin.password, dockerAdmin.secret));
    let run = Browser.ok(await dockerAdmin.browser.mutate<{ state: string }>("factoryReset.start", { runId: confirmed.runId }));
    for (let i = 0; i < 40 && run.state === "running"; i += 1) {
      run = Browser.ok(await dockerAdmin.browser.mutate<{ state: string }>("factoryReset.continue", { runId: confirmed.runId }));
    }
    expect(run.state).toBe("completed");

    await expect(storage.stat(archiveKey)).resolves.not.toBeNull();
    expect((await docker.t.pool.query("SELECT * FROM backup_archives WHERE public_id = ?", [archiveId]))[0]).toEqual(archiveBefore);
    const [row] = await docker.t.db.select().from(factoryResetRuns).where(eq(factoryResetRuns.publicId, confirmed.runId));
    const progress = JSON.parse(row!.countsJson) as { notices: string[]; removed: Record<string, number> };
    expect(progress.notices).toContain(BACKUPS_SKIPPED_DOCKER);
    expect(progress.notices).not.toContain(BACKUPS_DELETED);
    // N-25ae + L-25bh: the notice says the archives were kept, as BACKUPS_KEPT does, never "deleted nothing" or "keeps no backups".
    expect(BACKUPS_SKIPPED_DOCKER).toContain("does not manage local backup archives");
    expect(BACKUPS_SKIPPED_DOCKER).toContain("were kept");
    expect(BACKUPS_SKIPPED_DOCKER).not.toContain("deleted nothing");
    expect(BACKUPS_SKIPPED_DOCKER).not.toContain("keeps no backups");
    expect(BACKUPS_SKIPPED_DOCKER).not.toContain("no local archives");
    expect(BACKUPS_SKIPPED_DOCKER).not.toContain("no local backups");
    expect(progress.removed.backups ?? 0).toBe(0);
    const stages = await docker.audit({ eventName: "platform.factory_reset.stage_completed" });
    const backupsStage = stages.filter((e) => e.attributes.stage === "backups");
    expect(backupsStage.map((e) => e.reasonCode)).toEqual([BACKUPS_SKIPPED_REASON]);
    expect(stages.filter((e) => e.reasonCode === BACKUPS_SKIPPED_REASON)).toHaveLength(1);
    // D12: the report and the completed audit carry the effective outcome, never the stored request alone.
    Browser.ok(await stepUp(docker, dockerAdmin.browser, dockerAdmin.password, dockerAdmin.secret));
    const report = Browser.ok(await dockerAdmin.browser.query<{ options: { backups: boolean }; effectiveOptions: { backups: string } }>(
      "factoryReset.report", { runId: confirmed.runId }));
    expect(report.options.backups).toBe(true); // the stored request, kept for the record
    expect(report.effectiveOptions).toEqual({ staff: false, configuration: false, backups: "skipped_docker" });
    const [completed] = await docker.audit({ eventName: "platform.factory_reset.completed" });
    expect(completed!.attributes).toMatchObject({ option_backups: true, backups_outcome: "skipped_docker" });
  }, 180_000);

  it("L-25bc + L-25bg + L-25bh: on Docker while an archive row exists, backups=true refuses with BACKUPS_NOT_AVAILABLE and backups=false records BACKUPS_DOCKER on preview and report", async () => {
    const [archiveRows] = await docker.t.pool.query(
      "SELECT COUNT(*) AS n FROM backup_archives WHERE storage_key IS NOT NULL",
    );
    expect(Number((archiveRows as { n: number }[])[0]!.n)).toBeGreaterThan(0);

    Browser.ok(await stepUp(docker, dockerAdmin.browser, dockerAdmin.password, dockerAdmin.secret));
    const refusedWithArchive = await dockerAdmin.browser.mutate("factoryReset.preview", { options: BACKUPS });
    expect(refusedWithArchive.error?.safe.reasonCode).toBe("BACKUPS_NOT_AVAILABLE");
    const refusalMessage = String(refusedWithArchive.res.body?.error?.json?.message ?? "");
    expect(refusalMessage).toBe(REASON_TEXT.BACKUPS_NOT_AVAILABLE);
    expect(refusalMessage).toContain("does not manage local backup archives");
    expect(refusalMessage).not.toContain("keeps no backups");
    expect(refusalMessage).not.toContain("no local archives");
    expect(refusalMessage).not.toContain("no local backups");

    const p = Browser.ok(await dockerAdmin.browser.mutate<{ previewToken: string; requiredAcknowledgements: string[]; backupsNotice: string }>(
      "factoryReset.preview", { options: NO_OPTIONS }));
    expect(p.backupsNotice).toBe(BACKUPS_DOCKER);
    expect(p.backupsNotice).not.toContain("keeps no backups");
    expect(p.backupsNotice).not.toContain("no local archives");
    expect(p.backupsNotice).not.toContain("no local backups");
    Browser.ok(await stepUp(docker, dockerAdmin.browser, dockerAdmin.password, dockerAdmin.secret));
    const acknowledgements = Object.fromEntries(p.requiredAcknowledgements.map((key) => [key, true]));
    const confirmed = Browser.ok(await dockerAdmin.browser.mutate<{ runId: string }>("factoryReset.confirm", {
      previewToken: p.previewToken, confirmationHost: HOST, acknowledgements,
    }));

    docker.clock.advance(11 * 60_000);
    Browser.ok(await stepUp(docker, dockerAdmin.browser, dockerAdmin.password, dockerAdmin.secret));
    let run = Browser.ok(await dockerAdmin.browser.mutate<{ state: string }>("factoryReset.start", { runId: confirmed.runId }));
    for (let i = 0; i < 40 && run.state === "running"; i += 1) {
      run = Browser.ok(await dockerAdmin.browser.mutate<{ state: string }>("factoryReset.continue", { runId: confirmed.runId }));
    }
    expect(run.state).toBe("completed");

    const [row] = await docker.t.db.select().from(factoryResetRuns).where(eq(factoryResetRuns.publicId, confirmed.runId));
    const progress = JSON.parse(row!.countsJson) as { notices: string[] };
    expect(progress.notices).toContain(BACKUPS_DOCKER);
    expect(progress.notices).not.toContain(BACKUPS_KEPT);
    expect(progress.notices).not.toContain(BACKUPS_DELETED);

    Browser.ok(await stepUp(docker, dockerAdmin.browser, dockerAdmin.password, dockerAdmin.secret));
    const report = Browser.ok(await dockerAdmin.browser.query<{ notices: string[] }>(
      "factoryReset.report", { runId: confirmed.runId }));
    expect(report.notices).toContain(BACKUPS_DOCKER);
    expect(report.notices).not.toContain(BACKUPS_KEPT);
    expect(report.notices).not.toContain(BACKUPS_DELETED);

    const [archiveRowsAfter] = await docker.t.pool.query(
      "SELECT COUNT(*) AS n FROM backup_archives WHERE storage_key IS NOT NULL",
    );
    expect(Number((archiveRowsAfter as { n: number }[])[0]!.n)).toBeGreaterThan(0);
  }, 180_000);
});
