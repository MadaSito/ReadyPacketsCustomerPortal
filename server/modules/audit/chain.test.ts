import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { createTestDeps, silentLogger } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { createChainService, deriveChainKeys, type ChainService } from "./chain.js";
import { createAuditEmitter, type DurableAuditEmitter } from "./emitter.js";
import * as auditSchema from "./schema.js";
import { auditChain, auditChainHead, auditCheckpoints, auditEvents } from "./schema.js";

describe("audit hash chain (real MySQL)", () => {
  let t: TestDb;
  let emitter: DurableAuditEmitter;
  let chain: ChainService;
  const h = createTestDeps();

  const emit = (n: number, prefix = "test.event") =>
    Promise.all(
      Array.from({ length: n }, (_, i) =>
        emitter.record({ category: "system", eventName: `${prefix}.e${i % 5}`, action: "test", outcome: "completed", safeCounts: { i } }),
      ),
    );

  beforeAll(async () => {
    t = await createTestDb({ schema: { ...auditSchema } });
    emitter = createAuditEmitter({ config: h.config, db: t.db, clock: h.clock, logger: silentLogger, crypto: h.deps.crypto });
    chain = createChainService({ db: t.db, clock: h.clock, logger: silentLogger, auditChainKey: h.config.auditChainKey, installationId: h.config.installationId });
  });
  afterAll(() => t.cleanup());
  beforeEach(async () => {
    for (const table of [auditEvents, auditChain, auditChainHead, auditCheckpoints]) await t.db.delete(table);
  });

  it("seals committed events with consecutive seq and verifies clean", async () => {
    await emit(12);
    expect(await chain.sealPending()).toMatchObject({ sealed: 12, headSeq: 12 });
    expect(await chain.sealPending()).toMatchObject({ sealed: 0, headSeq: 12 });
    await emit(3);
    await chain.sealPending();
    const result = await chain.verify();
    expect(result).toMatchObject({ ok: true, checked: 15, headSeq: 15, firstBreak: null, complete: true });
  });

  it("chains events that commit out of id order (late commit gets a later seq)", async () => {
    // Open a transaction that takes an auto-increment id, let a later event commit and be sealed first.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let inserted!: () => void;
    const insertedSignal = new Promise<void>((resolve) => (inserted = resolve));
    const slow = t.db.transaction(async (tx) => {
      await emitter.record({ category: "business", eventName: "slow.tx.event", action: "create", outcome: "completed" }, tx);
      inserted();
      await gate;
    });
    await insertedSignal;
    await emitter.record({ category: "business", eventName: "fast.tx.event", action: "create", outcome: "completed" });
    expect((await chain.sealPending()).sealed).toBe(1);
    release();
    await slow;
    expect((await chain.sealPending()).sealed).toBe(1);
    const rows = await t.db.select().from(auditChain).orderBy(auditChain.seq);
    const events = await t.db.select().from(auditEvents);
    const byRow = new Map(events.map((e) => [e.id, e.eventName]));
    expect(rows.map((r) => byRow.get(r.eventRowId))).toEqual(["fast.tx.event", "slow.tx.event"]);
    // The slow event has the LOWER row id but the HIGHER seq.
    expect(rows[1]!.eventRowId).toBeLessThan(rows[0]!.eventRowId);
    expect((await chain.verify()).ok).toBe(true);
  });

  it("detects modification of an event row", async () => {
    await emit(6);
    await chain.sealPending();
    const [victim] = await t.db.select().from(auditChain).where(eq(auditChain.seq, 4));
    await t.db.update(auditEvents).set({ outcome: "failed" }).where(eq(auditEvents.id, victim!.eventRowId));
    const result = await chain.verify();
    expect(result.ok).toBe(false);
    expect(result.firstBreak).toEqual({ seq: 4, eventId: victim!.eventId, reason: "DIGEST_MISMATCH" });
  });

  it("detects modification of JSON attributes and of the encrypted-address-free canonical fields", async () => {
    await emit(3);
    await chain.sealPending();
    const [victim] = await t.db.select().from(auditChain).where(eq(auditChain.seq, 2));
    await t.db.update(auditEvents).set({ safeCounts: { i: 999 } }).where(eq(auditEvents.id, victim!.eventRowId));
    expect((await chain.verify()).firstBreak?.reason).toBe("DIGEST_MISMATCH");
  });

  it("detects deletion of an event row without a retention tombstone", async () => {
    await emit(5);
    await chain.sealPending();
    const [victim] = await t.db.select().from(auditChain).where(eq(auditChain.seq, 3));
    await t.db.delete(auditEvents).where(eq(auditEvents.id, victim!.eventRowId));
    expect((await chain.verify()).firstBreak).toMatchObject({ seq: 3, reason: "EVENT_MISSING" });
  });

  it("a partial-range success never overwrites the global verifier status; any break is persisted", async () => {
    await emit(6);
    await chain.sealPending();
    const status = async () => (await t.db.select().from(auditChainHead))[0]!;
    expect((await chain.verify({ fromSeq: 4 })).ok).toBe(true);
    expect((await status()).lastVerifiedAt).toBeNull();
    expect((await chain.verify({ maxEvents: 2 })).complete).toBe(false);
    expect((await status()).lastVerifiedAt).toBeNull();
    const [victim] = await t.db.select().from(auditChain).where(eq(auditChain.seq, 5));
    await t.db.update(auditEvents).set({ outcome: "failed" }).where(eq(auditEvents.id, victim!.eventRowId));
    expect((await chain.verify({ fromSeq: 4 })).ok).toBe(false);
    expect(await status()).toMatchObject({ lastVerifyOk: false, lastVerifyBreakSeq: 5 });
    // A later PARTIAL success must not clear the recorded break.
    expect((await chain.verify({ fromSeq: 1, maxEvents: 3 })).ok).toBe(true);
    expect(await status()).toMatchObject({ lastVerifyOk: false, lastVerifyBreakSeq: 5 });
  });

  it("detects deletion of a chain link (seq gap)", async () => {
    await emit(5);
    await chain.sealPending();
    await t.db.delete(auditChain).where(eq(auditChain.seq, 2));
    expect((await chain.verify()).firstBreak).toMatchObject({ seq: 2, reason: "SEQ_GAP" });
  });

  it("detects reordering (two chain rows swapping their events)", async () => {
    await emit(5);
    await chain.sealPending();
    const [a] = await t.db.select().from(auditChain).where(eq(auditChain.seq, 2));
    const [b] = await t.db.select().from(auditChain).where(eq(auditChain.seq, 3));
    // Swap the event pointers (+ ids) of seq 2 and 3, keeping digests: link hashes still match but digests won't.
    await t.db.execute(sql`UPDATE audit_chain SET event_row_id = event_row_id + 1000000, event_id = 'XXXXXXXXXXXXXXXXXXXXXXXXX1' WHERE seq = 2`);
    await t.db.update(auditChain).set({ eventRowId: a!.eventRowId, eventId: a!.eventId }).where(eq(auditChain.seq, 3));
    await t.db.update(auditChain).set({ eventRowId: b!.eventRowId, eventId: b!.eventId }).where(eq(auditChain.seq, 2));
    const result = await chain.verify();
    expect(result.ok).toBe(false);
    expect(result.firstBreak?.seq).toBe(2);
    expect(["DIGEST_MISMATCH", "EVENT_ID_MISMATCH"]).toContain(result.firstBreak?.reason);
  });

  it("detects a forged link (attacker without the chain key recomputes a plain hash)", async () => {
    await emit(4);
    await chain.sealPending();
    await t.db.update(auditChain).set({ linkHash: "0".repeat(64) }).where(eq(auditChain.seq, 2));
    expect((await chain.verify()).firstBreak).toMatchObject({ seq: 2, reason: "LINK_MISMATCH" });
  });

  it("detects tail truncation via head and via signed checkpoints", async () => {
    await emit(6);
    await chain.sealPending();
    const cp = await chain.createCheckpoint("test");
    expect(cp.seq).toBe(6);
    expect((await chain.verify()).checkpointsVerified).toBe(1);
    await t.db.delete(auditChain).where(eq(auditChain.seq, 6));
    expect((await chain.verify()).firstBreak?.reason).toBe("HEAD_MISMATCH");
    // Attacker also rewinds the head: the signed checkpoint still catches it.
    const [five] = await t.db.select().from(auditChain).where(eq(auditChain.seq, 5));
    await t.db.update(auditChainHead).set({ headSeq: 5, headHash: five!.linkHash });
    expect((await chain.verify()).firstBreak).toMatchObject({ seq: 6, reason: "CHECKPOINT_MISMATCH" });
  });

  it("rejects a checkpoint whose signature was tampered", async () => {
    await emit(2);
    await chain.sealPending();
    await chain.createCheckpoint("test");
    await t.db.update(auditCheckpoints).set({ headHash: "f".repeat(64) });
    expect((await chain.verify()).firstBreak?.reason).toBe("CHECKPOINT_SIGNATURE_INVALID");
  });

  it("derives distinct keys per installation and never exposes the secret", () => {
    const a = deriveChainKeys(h.config.auditChainKey, "install-a");
    const b = deriveChainKeys(h.config.auditChainKey, "install-b");
    expect(a.genesis).not.toBe(b.genesis);
    expect(a.publicKeyB64).not.toBe(b.publicKeyB64);
    expect(a.publicKeyB64).not.toContain(h.config.auditChainKey);
  });

  it("N-25cb: sealPending({ lockWaitTimeoutSec }) fails within the bound under a row lock and restores session timeout", async () => {
    await emit(2);
    await chain.sealPending();
    await emit(1);
    const [[beforeRow]] = (await t.pool.query("SELECT @@SESSION.innodb_lock_wait_timeout AS v")) as unknown as [[{ v: number }]];
    const defaultTimeout = Number(beforeRow!.v);

    const blocker = await t.pool.getConnection();
    try {
      await blocker.beginTransaction();
      await blocker.query("SELECT * FROM audit_chain_head WHERE id = 1 FOR UPDATE");
      const t0 = Date.now();
      // Mutation caught: ignoring lockWaitTimeoutSec would block for the host default (~50s) instead of ~1s.
      await expect(chain.sealPending({ lockWaitTimeoutSec: 1 })).rejects.toThrow();
      const elapsedMs = Date.now() - t0;
      expect(elapsedMs).toBeLessThan(8_000);
    } finally {
      await blocker.rollback().catch(() => {});
      blocker.release();
    }

    // Session timeout on pool connections is restored and sealing succeeds once the lock is released.
    const [[afterRow]] = (await t.pool.query("SELECT @@SESSION.innodb_lock_wait_timeout AS v")) as unknown as [[{ v: number }]];
    expect(Number(afterRow!.v)).toBe(defaultTimeout);
    expect((await chain.sealPending({ lockWaitTimeoutSec: 5 })).sealed).toBe(1);
  });

  it("N-25cp: rejects non-finite lockWaitTimeoutSec, issues no SET SESSION on default job path, and logs safe warn if restore fails", async () => {
    // 1. Non-finite or <1 lockWaitTimeoutSec is rejected before building SQL.
    // Mutation caught: passing NaN / Infinity into SET SESSION innodb_lock_wait_timeout.
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -3]) {
      await expect(chain.sealPending({ lockWaitTimeoutSec: bad })).rejects.toThrow(RangeError);
    }

    // 2. Default scheduled audit.chain.seal job path (no lockWaitTimeoutSec) issues zero SET SESSION statements.
    // Mutation caught: issuing SET SESSION unconditionally on every scheduled seal job tick.
    const executedRaw: string[] = [];
    const spyingDb = Object.create(t.db) as typeof t.db;
    spyingDb.transaction = (async <R>(fn: (tx: Parameters<Parameters<typeof t.db.transaction>[0]>[0]) => Promise<R>) => t.db.transaction(async (tx) => {
      const origExecute = tx.execute.bind(tx);
      const proxiedTx = new Proxy(tx, {
        get(target, prop, receiver) {
          if (prop === "execute") {
            return (query: Parameters<typeof tx.execute>[0]) => {
              executedRaw.push(JSON.stringify(query));
              return origExecute(query);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      return fn(proxiedTx);
    })) as typeof t.db.transaction;
    const jobChain = createChainService({
      db: spyingDb, clock: h.clock, logger: silentLogger, auditChainKey: h.config.auditChainKey, installationId: h.config.installationId,
    });
    await emit(1);
    const res = await jobChain.sealPending();
    expect(res.sealed).toBe(1);
    expect(executedRaw.some((q) => /SET\s+SESSION/iu.test(q))).toBe(false);

    // 3. Failure to restore innodb_lock_wait_timeout in finally logs a safe warn (no silent swallow, no SQL/message leak).
    // Mutation caught: swallowing restore failure silently with .catch(() => {}).
    const warns: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
    const childLogger: typeof silentLogger = {
      ...silentLogger,
      warn: (msg: string, fields?: Record<string, unknown>) => { warns.push({ msg, fields }); },
      child: () => childLogger,
    };
    let setCalls = 0;
    const failingRestoreDb = Object.create(t.db) as typeof t.db;
    failingRestoreDb.transaction = (async <R>(fn: (tx: Parameters<Parameters<typeof t.db.transaction>[0]>[0]) => Promise<R>) => t.db.transaction(async (tx) => {
      const origExecute = tx.execute.bind(tx);
      const proxiedTx = new Proxy(tx, {
        get(target, prop, receiver) {
          if (prop === "execute") {
            return (query: Parameters<typeof tx.execute>[0]) => {
              const s = JSON.stringify(query);
              if (/SET\s+SESSION/iu.test(s)) {
                setCalls += 1;
                if (setCalls === 2) {
                  // Restore call fails after the real connection is still restored underneath so the pool stays clean.
                  return origExecute(query).then(() => {
                    const err = Object.assign(new Error("SENSITIVE SQL TEXT DO NOT LOG"), { errno: 2013, name: "ConnectionLostError" });
                    throw err;
                  });
                }
              }
              return origExecute(query);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      return fn(proxiedTx);
    })) as typeof t.db.transaction;
    const warnChain = createChainService({
      db: failingRestoreDb, clock: h.clock, logger: childLogger, auditChainKey: h.config.auditChainKey, installationId: h.config.installationId,
    });
    await emit(1);
    expect((await warnChain.sealPending({ lockWaitTimeoutSec: 5 })).sealed).toBe(1);
    expect(warns).toHaveLength(1);
    expect(warns[0]!.fields).toEqual({
      reason_code: "AUDIT_CHAIN_LOCK_TIMEOUT_RESTORE_FAILED",
      errno: 2013,
      errorName: "ConnectionLostError",
    });
    expect(JSON.stringify(warns)).not.toContain("SENSITIVE SQL TEXT");
  });

  it("N-25cu: bounded seal resets innodb_lock_wait_timeout to @@GLOBAL default and heals a pre-shortened session", async () => {
    // (a) After a bounded seal, session timeout equals @@GLOBAL.innodb_lock_wait_timeout.
    // (b) A connection pre-set to a short session value (2s) is healed back to @@GLOBAL after one bounded seal.
    // Mutation caught: reading previous @@SESSION value and restoring to it would leave the connection stuck at 2s.
    let sessionAfter = -1;
    let globalVal = -1;
    const healingDb = Object.create(t.db) as typeof t.db;
    healingDb.transaction = (async <R>(fn: (tx: Parameters<Parameters<typeof t.db.transaction>[0]>[0]) => Promise<R>) => t.db.transaction(async (tx) => {
      await tx.execute(sql`SET SESSION innodb_lock_wait_timeout = 2`);
      const out = await fn(tx);
      const [rows] = (await tx.execute(sql`SELECT @@SESSION.innodb_lock_wait_timeout AS s, @@GLOBAL.innodb_lock_wait_timeout AS g`)) as unknown as [{ s: unknown; g: unknown }[]];
      sessionAfter = Number(rows?.[0]?.s);
      globalVal = Number(rows?.[0]?.g);
      return out;
    })) as typeof t.db.transaction;
    const healChain = createChainService({
      db: healingDb, clock: h.clock, logger: silentLogger, auditChainKey: h.config.auditChainKey, installationId: h.config.installationId,
    });
    await emit(1);
    expect((await healChain.sealPending({ lockWaitTimeoutSec: 5 })).sealed).toBe(1);
    expect(globalVal).toBeGreaterThan(2);
    expect(sessionAfter).toBe(globalVal);
  });

  it("N-25cz: clamps lockWaitTimeoutSec above 300 to 300 s", async () => {
    // Mutation caught: dropping or raising Math.min(300, ...) would pass 1000 instead of 300 to SET SESSION.
    let observedDuringSeal = -1;
    let observedSetQuery = "";
    const cappedDb = Object.create(t.db) as typeof t.db;
    cappedDb.transaction = (async <R>(fn: (tx: Parameters<Parameters<typeof t.db.transaction>[0]>[0]) => Promise<R>) => t.db.transaction(async (tx) => {
      const origExecute = tx.execute.bind(tx);
      const proxiedTx = new Proxy(tx, {
        get(target, prop, receiver) {
          if (prop === "execute") {
            return async (query: Parameters<typeof tx.execute>[0]) => {
              const serialized = JSON.stringify(query);
              const res = await origExecute(query);
              if (/SET\s+SESSION\s+innodb_lock_wait_timeout\s*=/iu.test(serialized) && !/DEFAULT/iu.test(serialized)) {
                observedSetQuery = serialized;
                const [rows] = (await origExecute(sql`SELECT @@SESSION.innodb_lock_wait_timeout AS v`)) as unknown as [{ v: unknown }[]];
                observedDuringSeal = Number(rows?.[0]?.v);
              }
              return res;
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      return fn(proxiedTx);
    })) as typeof t.db.transaction;
    const cappedChain = createChainService({
      db: cappedDb, clock: h.clock, logger: silentLogger, auditChainKey: h.config.auditChainKey, installationId: h.config.installationId,
    });
    await emit(1);
    expect((await cappedChain.sealPending({ lockWaitTimeoutSec: 1000 })).sealed).toBe(1);
    expect(observedDuringSeal).toBe(300);
    expect(observedSetQuery).toContain("300");
    expect(observedSetQuery).not.toContain("1000");
  });
});
