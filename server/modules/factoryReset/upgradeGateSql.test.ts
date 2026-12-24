/**
 * Increment 25 (N-25u): `deploy/upgrade.sh` cannot call the gate port, so it carries the held-run rule as SQL. This
 * test fails when that SQL drifts from `HELD_SQL_DB_CLOCK`, the twin that `gate.test.ts` proves against `rowHoldsGate`
 * on real MySQL. No database; it reads the script text only.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { HELD_SQL_DB_CLOCK } from "./gate.js";

const script = readFileSync(resolve(import.meta.dirname, "../../../deploy/upgrade.sh"), "utf8");

/** The double-quoted `mysql_schema -e "..."` arguments that read factory_reset_runs rows, with shell escapes removed. */
function heldQueries(): string[] {
  const found: string[] = [];
  for (const match of script.matchAll(/mysql_schema -e "((?:[^"\\]|\\.)*)"/g)) {
    const sql = (match[1] ?? "").replace(/\\(.)/g, "$1");
    if (/FROM `?factory_reset_runs`?/.test(sql)) found.push(sql);
  }
  return found;
}

describe("upgrade.sh factory reset check (N-25u)", () => {
  it("reads factory_reset_runs with exactly HELD_SQL_DB_CLOCK, once", () => {
    expect(heldQueries()).toEqual([HELD_SQL_DB_CLOCK]);
  });

  it("calls the check before the build, after the build, and after the services stop", () => {
    const calls = [...script.matchAll(/^factory_reset_gate(?: (\S+))?$/gm)].map((m) => m[1] ?? "");
    expect(calls).toEqual(["", "", "after_stop"]);
  });
});
