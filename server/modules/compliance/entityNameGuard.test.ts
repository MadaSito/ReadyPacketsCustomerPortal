/**
 * Increment 21 (R30): no shipped code or doc names the provider with the retired group wording. The stamp's provider
 * line comes from `compliance.invoices.issuer_name` ("Ready Packets Consulting LLC" by default). Static guard; scoped
 * to shipped code and docs, not database content. The increment contract and session logs quote the rule itself.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { INVOICE_ISSUER_NAME } from "./settings.js";

const ROOT = new URL("../../../", import.meta.url).pathname;
// Built from parts so this guard does not match itself.
const RETIRED = ["The", "Ready", "Packets", "group"];
const PATTERN = new RegExp(`${RETIRED[0]}\\s+${RETIRED[1]}\\s?${RETIRED[2]}\\s+${RETIRED[3]}`, "iu");
const SCAN = ["client", "server", "shared", "portable", "deploy", "scripts", "migrations", "docs", "README.md", "SECURITY.md", "CHANGELOG.md"];
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "coverage", ".git", "session-logs"]);
const SKIP_FILE = /^docs\/engineering\/INCREMENT_\d+_CONTRACT\.md$/u;
const TEXT = /\.(ts|tsx|js|mjs|cjs|json|md|html|css|sql|yml|yaml|sh|txt)$/u;

function walk(path: string, out: string[]) {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isDirectory()) {
    for (const entry of readdirSync(path)) if (!SKIP_DIRS.has(entry)) walk(join(path, entry), out);
  } else if (TEXT.test(path) && stat.size < 2_000_000) {
    out.push(path);
  }
}

describe("R30 provider name guard", () => {
  it("no shipped code or doc uses the retired group name", () => {
    const files: string[] = [];
    for (const entry of SCAN) walk(join(ROOT, entry), files);
    expect(files.length).toBeGreaterThan(100);
    const hits = files
      .map((file) => relative(ROOT, file))
      .filter((file) => !SKIP_FILE.test(file))
      .filter((file) => PATTERN.test(readFileSync(join(ROOT, file), "utf8")));
    expect(hits).toEqual([]);
  });

  it("the stamp's provider line defaults to the company legal name", () => {
    expect(INVOICE_ISSUER_NAME.default).toBe("Ready Packets Consulting LLC");
  });
});
