/**
 * Increment 25 (option ii, lead's merge item 3a): backup.factoryReset.deleteLocalArchives called directly.
 * Archives are removed only for the run that holds the gate, at stage `backups`, with a live fence. It refuses a
 * wrong run id, a wrong stage, a stale fence, a run that is not running, and an archive under a legal hold
 * (BACKUP_HELD). It touches nothing outside the local backups namespace, and off-site copy records stay as they were.
 * The run row is written directly (the run journey drives the same call through the runner, with option ii).
 */
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ulid } from "../../server/core/ids.js";
import { createObjectStorage, type LocalObjectStorage } from "../../server/modules/files/storage.js";
import type { Tx } from "../../server/core/types.js";
import { sql } from "drizzle-orm";
import { silentLogger } from "../helpers/fakes.js";
import { createSystem, type System } from "./harness.js";

let sys: System;
let storage: LocalObjectStorage;
const RUN = "01JZZZZZZZZZZZZZZZZZZZRUN1";
const TOKEN = 7;
const OWNER = "worker-synthetic:1";

async function rows<T>(query: string, params: unknown[] = []): Promise<T[]> {
  const [result] = await sys.t.pool.query(query, params);
  return result as T[];
}

/** The runner's fence, reduced: same run row, same token and owner, read with a locking read. */
const fence = (token: number) => async (tx: Tx) => {
  const [run] = (await tx.execute(sql`SELECT state, fencing_token AS token, lease_owner AS owner FROM factory_reset_runs
    WHERE public_id = ${RUN} FOR UPDATE`) as unknown as [{ state: string; token: number; owner: string }[]])[0];
  if (!run || run.state !== "running" || Number(run.token) !== token || run.owner !== OWNER) throw new Error("LEASE_LOST");
};

const del = (over: Partial<{ runPublicId: string; stage: string; token: number }> = {}) =>
  sys.container.services.backup.factoryReset.deleteLocalArchives({
    runPublicId: over.runPublicId ?? RUN, stage: (over.stage ?? "backups") as "backups", assertFence: fence(over.token ?? TOKEN),
  });

const setRun = (state: string, stage: string) =>
  sys.t.pool.query("UPDATE factory_reset_runs SET state = ?, stage = ? WHERE public_id = ?", [state, stage, RUN]);

const archiveKeys: string[] = [];
const otherKeys: string[] = [];

beforeAll(async () => {
  sys = await createSystem();
  storage = createObjectStorage({ config: { storageDir: sys.config.storageDir }, logger: silentLogger });
  const now = sys.clock.now();
  for (let i = 0; i < 3; i += 1) {
    const key = storage.newKey("backups");
    await storage.put(key, Buffer.from(`synthetic archive ${i}`));
    archiveKeys.push(key);
    await sys.t.pool.query(`INSERT INTO backup_archives (public_id, state, installation_id, release_ref, storage_key, created_at, updated_at)
      VALUES (?, 'completed', 'synthetic-installation', 'synthetic', ?, ?, ?)`, [ulid(now.getTime() + i), key, now, now]);
  }
  const [[first]] = (await sys.t.pool.query("SELECT id FROM backup_archives ORDER BY id LIMIT 1")) as unknown as [[{ id: number }]];
  await sys.t.pool.query(`INSERT INTO backup_remote_copies (public_id, backup_id, connection_public_id, provider_kind, connection_name, object_name, archive_sha256)
    VALUES (?, ?, 'conn-synthetic', 'sftp', 'Off-site (synthetic)', 'rp-backup-synthetic.tar', ?)`, [ulid(now.getTime() + 9), first!.id, "a".repeat(64)]);
  // Objects that are not archives: another namespace and a file at the storage root.
  for (const ns of ["files", "exports"] as const) {
    const key = storage.newKey(ns);
    await storage.put(key, Buffer.from(`synthetic ${ns}`));
    otherKeys.push(key);
  }
  await writeFile(join(sys.config.storageDir, "root-sentinel.txt"), "keep");
  await sys.t.pool.query(`INSERT INTO factory_reset_runs (public_id, state, stage, options_json, fingerprint, preview_token_hash, actor_user_id,
      actor_session_id, acknowledgements_json, confirmed_at, window_ends_at, start_deadline, counts_json, not_removed_json, evidence_state,
      evidence_json, manifest_version, lease_owner, fencing_token, active_slot)
    VALUES (?, 'running', 'backups', '{"staff":false,"backups":true,"configuration":false}', ?, ?, 1, ?, '[]', ?, ?, ?, '{}', '{}', 'pending', '{}',
      'synthetic', ?, ?, 1)`, [RUN, "0".repeat(64), "0".repeat(64), "01JZZZZZZZZZZZZZZZZZZZSESS", now, now, new Date(now.getTime() + 3_600_000), OWNER, TOKEN]);
}, 120_000);

afterAll(async () => { await sys?.close(); });

const stillThere = async () => {
  const out: boolean[] = [];
  for (const key of archiveKeys) out.push((await storage.stat(key)) !== null);
  return out;
};

describe("backup.factoryReset.deleteLocalArchives (option ii, item 3a)", () => {
  it("refuses a wrong run id, a wrong stage, a stale fence, a run that is not running, and BACKUP_HELD, deleting nothing", async () => {
    await expect(del({ runPublicId: "01JZZZZZZZZZZZZZZZZZZZRUN2" })).rejects.toMatchObject({ reasonCode: "INVALID_STATE" });
    await expect(del({ stage: "configuration" })).rejects.toMatchObject({ reasonCode: "INVALID_STATE" });
    await expect(del({ token: TOKEN - 1 })).rejects.toThrow("LEASE_LOST");
    await setRun("running", "orders");
    await expect(del()).rejects.toMatchObject({ reasonCode: "INVALID_STATE" });
    for (const state of ["paused", "failed", "scheduled"]) {
      await setRun(state, "backups");
      await expect(del()).rejects.toMatchObject({ reasonCode: "INVALID_STATE" });
    }
    await setRun("running", "backups");
    const [[first]] = (await sys.t.pool.query("SELECT id FROM backup_archives ORDER BY id LIMIT 1")) as unknown as [[{ id: number }]];
    await sys.t.pool.query(`INSERT INTO backup_legal_holds (public_id, backup_id, reason_code, note_enc) VALUES (?, ?, 'SYNTHETIC', 'synthetic')`,
      [ulid(sys.clock.now().getTime() + 20), first!.id]);
    await expect(del()).rejects.toMatchObject({ reasonCode: "BACKUP_HELD" });
    await sys.t.pool.query("UPDATE backup_legal_holds SET released_at = ? WHERE released_at IS NULL", [sys.clock.now()]);

    expect(await stillThere()).toEqual([true, true, true]);
    const keyed = await rows<{ n: number }>("SELECT COUNT(*) AS n FROM backup_archives WHERE storage_key IS NOT NULL");
    expect(Number(keyed[0]!.n)).toBe(3);
  });

  it("N-25p: the fence is checked again before the unlinks; a fence lost after the intent phase deletes nothing", async () => {
    let calls = 0;
    const flaky = async (tx: Tx) => {
      calls += 1;
      if (calls >= 2) throw new Error("LEASE_LOST"); // phase 1 passes; the re-check before the first unlink fails
      await fence(TOKEN)(tx);
    };
    await expect(sys.container.services.backup.factoryReset.deleteLocalArchives({ runPublicId: RUN, stage: "backups", assertFence: flaky }))
      .rejects.toThrow("LEASE_LOST");
    expect(calls).toBe(2);
    expect(await stillThere()).toEqual([true, true, true]);
    const keyed = await rows<{ n: number }>("SELECT COUNT(*) AS n FROM backup_archives WHERE storage_key IS NOT NULL");
    expect(Number(keyed[0]!.n)).toBe(3);
  });

  it("with the live fence removes only the local archive objects; other namespaces, the root and off-site records stay", async () => {
    // N-25p: an archive object already missing on disk (ENOENT) counts as deleted, not as a partial failure.
    await rm(join(sys.config.storageDir, archiveKeys[1]!));
    const remoteBefore = await rows<Record<string, unknown>>("SELECT * FROM backup_remote_copies ORDER BY id");
    const rootBefore = (await readdir(sys.config.storageDir)).sort();
    const result = await del();
    expect(result).toEqual({ removed: 3, failed: 0, done: true });
    expect(await stillThere()).toEqual([false, false, false]);
    const archives = await rows<{ key: string | null; reason: string; purged: Date | null }>(
      "SELECT storage_key AS `key`, reason_code AS reason, purged_at AS purged FROM backup_archives ORDER BY id");
    expect(archives.every((a) => a.key === null && a.reason === "FACTORY_RESET_PURGED" && a.purged !== null)).toBe(true);
    for (const key of otherKeys) expect(await storage.stat(key)).not.toBeNull();
    expect(await readFile(join(sys.config.storageDir, "root-sentinel.txt"), "utf8")).toBe("keep");
    expect((await readdir(sys.config.storageDir)).sort()).toEqual(rootBefore);
    expect(await rows("SELECT * FROM backup_remote_copies ORDER BY id")).toEqual(remoteBefore);
    // Idempotent: nothing left to remove.
    expect(await del()).toEqual({ removed: 0, failed: 0, done: true });
  });
});
