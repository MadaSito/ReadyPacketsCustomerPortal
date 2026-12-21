/**
 * Increment 21 (R21 k): customers can reach no SharePoint/OneDrive link, so no external link can expose a
 * non-customer version. Every storage procedure is staff- or admin-guarded. Static guard; no database.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("R21 k: no customer-reachable external storage links", () => {
  it("the storage router uses only staff/admin procedures", () => {
    const source = readFileSync(new URL("../storage/router.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/\b(protectedProcedure|publicProcedure|customerProcedure)\b/u);
    expect(source).toMatch(/links: staffProcedure\.use\(requireCapability\("orders\.read_all"\)\)/u);
    expect(source).toMatch(/openLink: staffProcedure\.use\(requireCapability\("orders\.read_all"\)\)/u);
  });
});
