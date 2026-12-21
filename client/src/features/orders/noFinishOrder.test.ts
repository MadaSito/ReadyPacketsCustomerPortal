import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Increment 21 (T8, R1): "Finish order" must not appear in any shipped customer-facing client source file.
 * The only permitted mentions in non-test client source are the Q2 admin warning regex and admin editor/publish
 * warning copy that explicitly tells admins to avoid the phrase.
 */
const ALLOWED_ADMIN_WARNING_FILES = new Set([
  "features/orders/stages/wizardModel.ts",
  "features/orders/pages/workflows/fields.tsx",
  "features/orders/pages/workflows/PublishDraftDialog.tsx",
  "features/orders/pages/workflows/WorkflowDesignerPage.tsx",
]);

function walk(dir: string, root: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walk(full, root, out);
    } else if (/\.(ts|tsx)$/u.test(entry) && !/\.test\.(ts|tsx)$/u.test(entry)) {
      out.push(path.relative(root, full).replace(/\\/gu, "/"));
    }
  }
  return out;
}

describe("Increment 21 T8: no shipped 'Finish order' copy in customer UI", () => {
  it("finds no 'Finish order' string literal in shipped client source outside admin Q2 warnings", () => {
    const clientSrc = path.resolve(__dirname, "../..");
    const offenders: string[] = [];

    for (const rel of walk(clientSrc, clientSrc)) {
      if (ALLOWED_ADMIN_WARNING_FILES.has(rel)) continue;
      const content = readFileSync(path.join(clientSrc, rel), "utf8");
      // Strip block and line comments so docstrings explaining the ban do not false-positive.
      const codeOnly = content
        .replace(/\/\*[\s\S]*?\*\//gu, "")
        .replace(/\/\/.*$/gmu, "");
      if (/\bfinish order\b/iu.test(codeOnly)) {
        offenders.push(rel);
      }
    }

    expect(offenders).toEqual([]);
  });
});
