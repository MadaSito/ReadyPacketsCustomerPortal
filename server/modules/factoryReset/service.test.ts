/** Increment 25 (N-i): duplicate-entry errors are mapped by errno/code and index name, never by wording alone. */
import { describe, expect, it } from "vitest";
import { duplicateKey } from "./service.js";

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
