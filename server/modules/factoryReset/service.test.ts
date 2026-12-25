/** Increment 25 (N-i, L-25aq, L-25au, N-25av, L-25aw): unit tests for service helpers, wording constants and timer. */
import { describe, expect, it, vi } from "vitest";
import { getRequestContext } from "../../core/requestContext.js";
import type { Logger, Tx } from "../../core/types.js";
import { MAX_SAFE_COUNTS, buildEnvelope } from "../audit/envelope.js";
import { CATEGORIES, recordChunkedCountAudit, splitSafeCounts } from "./categories.js";
import { createExpirySweepTimer } from "./index.js";
import {
  BACKUPS_DELETED, BACKUPS_DOCKER, BACKUPS_KEPT, BACKUPS_KEPT_NOTHING_ERASED, BACKUPS_NOT_DELETED,
  BACKUPS_NOT_DELETED_NOTHING_ERASED, BACKUPS_PENDING_DELETE, BACKUPS_PENDING_DELETE_NOTHING_ERASED,
  BACKUPS_SKIPPED_DOCKER, LEASE_MS, MAIL_SETTINGS_RESET, MAIL_SETTINGS_RESET_PREVIEW, NOTICES_QUEUED,
  NOTICES_QUEUED_MAIL_READY, SEAL_ATTEMPTS, SEAL_RETRY_BUDGET_MS, SIEM_SPOOL_INCOMPLETE_TEXT,
  backupsNotice, backupsOutcomeNotice, backupsPartlyDeletedInProgressNotice, backupsPartlyDeletedNotice, safeErrorMeta,
} from "./runner.js";
import { REASON_TEXT, duplicateKey, sumFiniteNonSessionRemoved } from "./service.js";

const dup = (key: string) => ({ code: "ER_DUP_ENTRY", errno: 1062, sqlMessage: `Duplicate entry '1' for key '${key}'` });

describe("duplicateKey", () => {
  it("names the unique index from the error or a wrapped cause", () => {
    expect(duplicateKey(dup("factory_reset_runs.factory_reset_runs_active_slot_uq"))).toBe("factory_reset_runs_active_slot_uq");
    expect(duplicateKey(dup("factory_reset_runs_token_uq"))).toBe("factory_reset_runs_token_uq");
    expect(duplicateKey(Object.assign(new Error("Failed query"), { cause: dup("factory_reset_runs.factory_reset_runs_token_uq") })))
      .toBe("factory_reset_runs_token_uq");
  });

  it("returns null for anything that is not a duplicate-entry error, whatever its message says", () => {
    expect(duplicateKey(new Error("Duplicate entry '1' for key 'factory_reset_runs_active_slot_uq'"))).toBeNull();
    expect(duplicateKey({ code: "ER_LOCK_DEADLOCK", errno: 1213, sqlMessage: "Deadlock found" })).toBeNull();
    expect(duplicateKey(null)).toBeNull();
  });
});

describe("LD-25-7 wording constants (L-25aw, N-25av, L-25au)", () => {
  it("L-25aw: REASON_TEXT.SIEM_SPOOL_INCOMPLETE shares one two-sentence source with the runner error", () => {
    expect(REASON_TEXT.SIEM_SPOOL_INCOMPLETE).toBe(SIEM_SPOOL_INCOMPLETE_TEXT);
    expect(SIEM_SPOOL_INCOMPLETE_TEXT).toBe(
      "The audit log could not be queued for every enabled SIEM destination, so the next stage did not start. "
      + "Fix the destination or disable it, then continue.",
    );
  });

  it("N-25av: preview mail-settings notice is preview tense while report notice stays past tense", () => {
    expect(MAIL_SETTINGS_RESET_PREVIEW).toBe(
      "This reset will also clear the mail settings, so completion notices cannot be sent until mail is set up again.",
    );
    expect(MAIL_SETTINGS_RESET).toBe(
      "This reset also cleared the mail settings, so completion notices cannot be sent until mail is set up again.",
    );
  });

  it("L-25au + L-25bg + L-25bh: Docker backup strings describe portal behaviour without claiming no archives exist", () => {
    expect(backupsNotice(false, "native")).toBe(BACKUPS_KEPT);
    expect(backupsNotice(true, "native")).toBe(BACKUPS_DELETED);
    expect(backupsNotice(false, "docker")).toBe(BACKUPS_DOCKER);
    for (const copy of [BACKUPS_DOCKER, BACKUPS_SKIPPED_DOCKER, REASON_TEXT.BACKUPS_NOT_AVAILABLE]) {
      expect(copy).toContain("does not manage local backup archives");
      expect(copy).not.toContain("keeps no backups");
      expect(copy).not.toContain("no local archives");
      expect(copy).not.toContain("no local backups");
      expect(copy).not.toContain("kept on this server");
    }
    expect(BACKUPS_DOCKER).toContain("deletes no backup archives");
  });
});

describe("L-25aq: createExpirySweepTimer", () => {
  it("is single-flight, stops cleanly on shutdown, and logs errors with request-context correlation without throwing", async () => {
    const warnings: { msg: string; meta: Record<string, unknown> | undefined; correlationId: string | undefined }[] = [];
    const logger: Logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: (msg, meta) => { warnings.push({ msg, meta, correlationId: getRequestContext()?.correlationId }); },
      error: vi.fn(),
      child: () => logger,
    };
    const clock = { now: () => new Date("2026-12-24T12:00:00.000Z") };

    let releaseFirst!: () => void;
    let calls = 0;
    const sweep = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
        throw new Error("synthetic sweep failure");
      }
      return 0;
    });

    const handle = createExpirySweepTimer({ clock, logger }, sweep, 10);
    try {
      await vi.waitFor(() => expect(sweep).toHaveBeenCalledTimes(1));
      // Several intervals elapse while the first tick is still in flight: single-flight prevents overlap.
      await new Promise((r) => setTimeout(r, 45));
      expect(sweep).toHaveBeenCalledTimes(1);

      releaseFirst();
      await vi.waitFor(() => expect(warnings).toHaveLength(1));
      expect(warnings[0]!.msg).toBe("factory reset expiry sweep failed");
      expect(warnings[0]!.meta).toEqual({
        component: "factory_reset.expiry_sweep",
        reasonCode: "EXPIRY_SWEEP_FAILED",
        error: "Error",
      });
      expect(warnings[0]!.correlationId).toMatch(/^factory-reset-sweep:[0-9A-Z]{26}$/u);
    } finally {
      await handle.stop();
    }

    const callsAfterStop = sweep.mock.calls.length;
    await new Promise((r) => setTimeout(r, 35));
    expect(sweep.mock.calls.length).toBe(callsAfterStop);
  });
});

describe("Q25-3, Q25-6 (LD-25-13), Q25-8, Q25-10 (LD-25-14) invariants", () => {
  it("Q25-3: LEASE_HELD and EVIDENCE_PENDING have plain-language REASON_TEXT entries", () => {
    expect(REASON_TEXT.LEASE_HELD).toBeDefined();
    expect(REASON_TEXT.LEASE_HELD).not.toBe("The request was refused.");
    expect(REASON_TEXT.LEASE_HELD).toContain("session");
    expect(REASON_TEXT.LEASE_HELD).toContain("refresh");

    expect(REASON_TEXT.EVIDENCE_PENDING).toBeDefined();
    expect(REASON_TEXT.EVIDENCE_PENDING).not.toBe("The request was refused.");
    expect(REASON_TEXT.EVIDENCE_PENDING).toContain("notices");
    expect(REASON_TEXT.EVIDENCE_PENDING).toContain("refresh");
  });

  it("Q25-6 (LD-25-13): SEAL_RETRY_BUDGET_MS is positive and strictly below LEASE_MS", () => {
    expect(SEAL_ATTEMPTS).toBeGreaterThanOrEqual(2);
    expect(SEAL_RETRY_BUDGET_MS).toBeGreaterThan(0);
    expect(SEAL_RETRY_BUDGET_MS).toBeLessThan(LEASE_MS);
  });

  it("Q25-8 / N-25bz: mail-ready completion notice states when notices are sent and the 72-hour expiry without a delivery promise", () => {
    expect(NOTICES_QUEUED).toContain("Set up mail first");
    expect(NOTICES_QUEUED_MAIL_READY).not.toContain("Set up mail first");
    expect(NOTICES_QUEUED_MAIL_READY).not.toContain("will be sent automatically");
    expect(NOTICES_QUEUED_MAIL_READY).toContain("queued");
    expect(NOTICES_QUEUED_MAIL_READY).toContain("worker maintenance is turned off");
    expect(NOTICES_QUEUED_MAIL_READY).toContain("within 72 hours");
    expect(NOTICES_QUEUED_MAIL_READY).toContain("expire and must be resent from the mail log");
  });

  it("Q25-11 + L-25bw: backupsOutcomeNotice derives honest wording for every recorded outcome and erasure state", () => {
    expect(backupsOutcomeNotice("deleted", "native", { requestedDelete: true, removedBackups: 4, dataErased: true })).toBe(BACKUPS_DELETED);
    expect(backupsOutcomeNotice("skipped_docker", "docker", { requestedDelete: true, removedBackups: 0, dataErased: true })).toBe(BACKUPS_SKIPPED_DOCKER);
    expect(backupsOutcomeNotice("kept", "native", { requestedDelete: false, removedBackups: 0, dataErased: true })).toBe(BACKUPS_KEPT);
    expect(backupsOutcomeNotice("kept", "native", { requestedDelete: false, removedBackups: 0, dataErased: false })).toBe(BACKUPS_KEPT_NOTHING_ERASED);
    expect(BACKUPS_KEPT_NOTHING_ERASED).not.toContain("still contain the erased");
    expect(backupsOutcomeNotice("kept", "docker", { requestedDelete: false, removedBackups: 0, dataErased: true })).toBe(BACKUPS_DOCKER);

    // Requested delete, data erased, stopped before deleting any archive -> BACKUPS_NOT_DELETED.
    const notDeleted = backupsOutcomeNotice("kept", "native", { requestedDelete: true, removedBackups: 0, dataErased: true });
    expect(notDeleted).toBe(BACKUPS_NOT_DELETED);
    expect(notDeleted).not.toContain("are deleted");
    expect(notDeleted).toContain("No backup archives");

    // L-25bw: requested delete, stopped before any deleting stage ran -> nothing was erased.
    const notDeletedNothingErased = backupsOutcomeNotice("kept", "native", { requestedDelete: true, removedBackups: 0, dataErased: false });
    expect(notDeletedNothingErased).toBe(BACKUPS_NOT_DELETED_NOTHING_ERASED);
    expect(notDeletedNothingErased).not.toContain("still contain the erased");
    expect(notDeletedNothingErased).toContain("no customer or order data was erased");

    // Partly deleted (singular and plural counts).
    const partlyOne = backupsOutcomeNotice("partly_deleted", "native", { requestedDelete: true, removedBackups: 1, dataErased: true });
    expect(partlyOne).toBe(backupsPartlyDeletedNotice(1));
    expect(partlyOne).toContain("1 archive removed");
    expect(partlyOne).not.toContain("are deleted");

    const partlyThree = backupsOutcomeNotice("partly_deleted", "native", { requestedDelete: true, removedBackups: 3, dataErased: true });
    expect(partlyThree).toBe(backupsPartlyDeletedNotice(3));
    expect(partlyThree).toContain("3 archives removed");
    expect(partlyThree).toContain("remaining backup archives on this server were kept");
    expect(partlyThree).not.toContain("are deleted");

    // Still open / paused (to_delete) with 0 (dataErased true/false) and >0 removed so far.
    const pendingZeroErased = backupsOutcomeNotice("to_delete", "native", { requestedDelete: true, removedBackups: 0, dataErased: true });
    expect(pendingZeroErased).toBe(BACKUPS_PENDING_DELETE);
    expect(pendingZeroErased).not.toContain("are deleted");

    const pendingZeroNothingErased = backupsOutcomeNotice("to_delete", "native", { requestedDelete: true, removedBackups: 0, dataErased: false });
    expect(pendingZeroNothingErased).toBe(BACKUPS_PENDING_DELETE_NOTHING_ERASED);
    expect(pendingZeroNothingErased).not.toContain("still contain the erased");
    expect(pendingZeroNothingErased).toContain("no customer or order data has been erased");

    const pendingTwo = backupsOutcomeNotice("to_delete", "native", { requestedDelete: true, removedBackups: 2, dataErased: true });
    expect(pendingTwo).toBe(backupsPartlyDeletedInProgressNotice(2));
    expect(pendingTwo).toContain("2 backup archives have been deleted");
    expect(pendingTwo).not.toContain("are deleted");
  });

  it("Q25-10 (LD-25-14): splitSafeCounts chunks deterministically within MAX_SAFE_COUNTS and buildEnvelope accepts part_index, part_total and inventory_sha256 with 0 dropped", async () => {
    const counts: Record<string, number> = {};
    for (let i = 0; i < CATEGORIES.length; i += 1) counts[`removed_${CATEGORIES[i]!}`] = i + 1;
    counts.config_configuration = 7;

    const parts = splitSafeCounts(counts);
    expect(parts.length).toBeGreaterThan(1);
    const reassembled: Record<string, number> = {};
    for (const part of parts) {
      expect(Object.keys(part).length).toBeLessThanOrEqual(MAX_SAFE_COUNTS);
      Object.assign(reassembled, part);
    }
    expect(reassembled).toEqual(counts);

    // Prove attribute validation accepts part_index, part_total, and inventory_sha256 with 0 dropped.
    const crypto = { pseudonym: (v: string) => Buffer.from(v).toString("hex").padEnd(32, "0").slice(0, 32) };
    const digest = "a".repeat(64);
    for (let i = 0; i < parts.length; i += 1) {
      const env = buildEnvelope({
        category: "admin",
        eventName: "platform.factory_reset.previewed",
        action: "read",
        outcome: "completed",
        actor: { userId: 1, role: "admin" },
        correlationId: "factory-reset:preview:01TESTCORRELATION0000000000",
        attributes: {
          option_staff: true, option_backups: true, option_configuration: true,
          part_index: i + 1, part_total: parts.length, inventory_sha256: digest,
        },
        safeCounts: parts[i]!,
      }, {
        config: { serviceName: "test", installationId: "inst-1", releaseRef: "test", deploymentProfile: "development" },
        crypto, request: undefined, eventId: `01TESTEVENT00000000000000${i}`, observedAt: new Date("2026-12-24T12:00:00.000Z"), durability: "durable",
      });
      expect(env.dropped_attributes).toBe(0);
      expect(env.attributes.part_index).toBe(i + 1);
      expect(env.attributes.part_total).toBe(parts.length);
      expect(env.attributes.inventory_sha256).toBe(digest);
      expect(env.safe_counts).toEqual(parts[i]);
    }

    // All-or-nothing: a failure on part 2 propagates so the enclosing tx rolls back.
    let calls = 0;
    const fakeTx = {} as Tx;
    await expect(recordChunkedCountAudit(async () => {
      calls += 1;
      if (calls === 2) throw new Error("audit write failed");
    }, {
      category: "admin", eventName: "platform.factory_reset.previewed", action: "read", outcome: "completed",
      actor: { userId: 1, role: "admin" },
    }, counts, fakeTx)).rejects.toThrow("audit write failed");
  });

  it("N-25ci: safeErrorMeta enforces strict code/name regexes and finite errno; sumFiniteNonSessionRemoved sums only finite positive numbers", () => {
    // Valid codes and names pass (mutation: tightening or breaking regex rejects valid codes/names).
    expect(safeErrorMeta(Object.assign(new Error("lock timeout"), { errno: 1205 }))).toEqual({ errno: 1205, errorName: "Error" });
    expect(safeErrorMeta({ code: "ER_LOCK_WAIT_TIMEOUT", name: "DatabaseError" })).toEqual({ errno: "ER_LOCK_WAIT_TIMEOUT", errorName: "DatabaseError" });
    expect(safeErrorMeta({ cause: { code: "ECONNRESET" }, name: "CustomErr2" })).toEqual({ errno: "ECONNRESET", errorName: "CustomErr2" });

    // Invalid codes, non-finite errno, and unsafe names are rejected (mutation: removing regex or Number.isFinite leaks raw strings/SQL/NaN).
    expect(safeErrorMeta({ errno: Number.NaN, code: "SELECT * FROM users", name: "Error: secret sql" })).toEqual({ errno: null, errorName: "unknown" });
    expect(safeErrorMeta({ errno: Number.POSITIVE_INFINITY, code: "lower_case", name: "1StartsWithDigit" })).toEqual({ errno: null, errorName: "unknown" });
    expect(safeErrorMeta({ code: "A".repeat(65), name: "B".repeat(65) })).toEqual({ errno: null, errorName: "unknown" });
    expect(safeErrorMeta({ code: "A".repeat(64), name: "B".repeat(64) })).toEqual({ errno: "A".repeat(64), errorName: "B".repeat(64) });
    // Falls through invalid errno to valid cause code.
    expect(safeErrorMeta({ errno: Number.NaN, cause: { code: "ER_DEADLOCK" }, name: "QueryError" })).toEqual({ errno: "ER_DEADLOCK", errorName: "QueryError" });

    // dataErased helper: NaN / Infinity / strings / sessions never poison or falsely flip the sum
    // (mutation: removing Number.isFinite turns { removed_orders: 3, removed_invoices: NaN } into NaN -> false, or Infinity -> true).
    expect(sumFiniteNonSessionRemoved({ removed_sessions: 10, removed_orders: 0 })).toBe(0);
    expect(sumFiniteNonSessionRemoved({ removed_orders: 3, removed_invoices: Number.NaN })).toBe(3);
    expect(sumFiniteNonSessionRemoved({ removed_orders: Number.POSITIVE_INFINITY })).toBe(0);
    expect(sumFiniteNonSessionRemoved({ removed_orders: Number.NEGATIVE_INFINITY, removed_files: -5 })).toBe(0);
    expect(sumFiniteNonSessionRemoved({ removed_orders: "5", removed_files: null })).toBe(0);
    expect(sumFiniteNonSessionRemoved({ removed_orders: 2, removed_files: 4, removed_sessions: 99 })).toBe(6);
  });
});
