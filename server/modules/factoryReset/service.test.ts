/** Increment 25 (N-i, L-25aq, L-25au, N-25av, L-25aw): unit tests for service helpers, wording constants and timer. */
import { describe, expect, it, vi } from "vitest";
import { getRequestContext } from "../../core/requestContext.js";
import type { Logger } from "../../core/types.js";
import { createExpirySweepTimer } from "./index.js";
import {
  BACKUPS_DELETED, BACKUPS_DOCKER, BACKUPS_KEPT, BACKUPS_SKIPPED_DOCKER, MAIL_SETTINGS_RESET, MAIL_SETTINGS_RESET_PREVIEW,
  SIEM_SPOOL_INCOMPLETE_TEXT, backupsNotice,
} from "./runner.js";
import { REASON_TEXT, duplicateKey } from "./service.js";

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
