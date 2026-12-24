/**
 * Increment 27 — Server items 1–3:
 * 1. `assertStatusTargetOpen(bound, toStatus)` (§6.1 / §11.2, H-27a.4, D4, N-27m, L-27p) + static scan of all
 *    `orders.statusKey` writers in `server/` + runtime absence of `disabled: true` phases + R2 existing-order parity.
 * 2. `drafts.validate` / `drafts.publish` H-27a.1/2 blocking errors via `shared/workflowStages.ts`'s
 *    `validateDisabledStages` + H-27a.3 / N-27r `acknowledgedDisabledGates` (`STAGE_DISABLED_GATE_UNACKNOWLEDGED`)
 *    + `workflow.changed` audit attribute `acknowledged_disabled_gates`.
 * 3. `STAGE_KEY_RETIRED_REUSE` lineage rule on `drafts.save`, `drafts.validate`, `drafts.publish`, allowing
 *    same-workflow `restoreVersion` and `from: "copy"` new workflows.
 * All data SYNTHETIC.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { DomainError, validation } from "../../core/errors.js";
import { newRequestContext, runWithRequestContext } from "../../core/requestContext.js";
import type { Services } from "../../container.js";
import type { Logger, Tx } from "../../core/types.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { createLogger, setLogSink } from "../../observability/logger.js";
import { createTestDeps, type fakePrincipal, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { createOrdersModule, type OrdersModule } from "./index.js";
import { editorDisplayNameInTx } from "./ports.js";
import { ordersRouter } from "./router.js";
import { orders, orderWorkflows } from "./schema.js";
import { assertStatusTargetOpen, compileRuntimeDefinition, stageModelOf, STANDARD_V3_DEFINITION } from "./stageModel.js";
import { checkStageTargets } from "./stageTargets.js";
import { buildCataloguePickerOptions } from "../automations/catalogueOptions.js";
import {
  disabledGatedStageKeys,
  disabledGatedStageKeysForPublish,
  MAX_RETIRED_STAGE_KEYS,
  retiredStageKeysFromLineage,
  validateDraft,
  validateStageKeyLineage,
  type WorkflowDraftDefinition,
} from "./workflowDesign.js";
import { FakeEngagement, FakeFiles, fakeIdentity, idemKey, insertUser, ordersTestSchema, type TestUser } from "./testSupport.js";
import type { WorkflowStage } from "../../../shared/workflowStages.js";

const POLICY_ULID = "01JD0000000000000000000001";

function baseStages(): WorkflowStage[] {
  return JSON.parse(JSON.stringify(STANDARD_V3_DEFINITION.stages!)) as WorkflowStage[];
}

function makeThreePhaseDraft(opts?: {
  disableMiddle?: boolean;
  rewireBypass?: boolean;
  middlePayment?: boolean;
  middleReview?: boolean;
  middlePolicyAck?: boolean;
  defLevelGateOnMiddle?: boolean;
}): WorkflowDraftDefinition {
  const stages = baseStages().slice(0, 3);
  stages[0] = {
    ...stages[0]!,
    key: "intake",
    customerLabel: "Intake",
    staffLabel: "Intake",
    statusKeys: ["submitted"],
    actions: { uploadDocuments: false, answerQuestions: false, recordAudio: false, uploadAudio: false, teamFileReview: false },
    progression: "next",
    completesOn: "manual",
    acknowledgement: { policy: "none" },
    adminTasks: [],
    disabled: false,
  };
  stages[1] = {
    ...stages[1]!,
    key: "review_step",
    customerLabel: "Review",
    staffLabel: "Review",
    statusKeys: ["in_review"],
    actions: { uploadDocuments: false, answerQuestions: false, recordAudio: false, uploadAudio: false, teamFileReview: false },
    progression: opts?.middleReview ? "submit_lock" : "next",
    completesOn: opts?.middlePayment ? "payment" : "manual",
    acknowledgement: opts?.middlePolicyAck
      ? { policy: "required", source: "policy", policyPublicId: POLICY_ULID, signatureMode: "checkbox" }
      : { policy: "none" },
    adminTasks: opts?.middleReview ? ["review_submission"] : [],
    disabled: opts?.disableMiddle === true ? true : undefined,
  };
  stages[2] = {
    ...stages[2]!,
    key: "done_step",
    customerLabel: "Completed",
    staffLabel: "Completed",
    statusKeys: ["completed"],
    actions: { uploadDocuments: false, answerQuestions: false, recordAudio: false, uploadAudio: false, teamFileReview: false },
    progression: "next",
    completesOn: "manual",
    acknowledgement: { policy: "none" },
    adminTasks: [],
    disabled: false,
  };

  const transitions = opts?.rewireBypass
    ? [
        { from: "submitted", to: "completed", allowedBy: ["staff", "admin"] as ("staff" | "admin" | "customer")[], notifyCustomer: true, requiresNote: false },
        { from: "in_review", to: "completed", allowedBy: ["staff", "admin"] as ("staff" | "admin" | "customer")[], notifyCustomer: true, requiresNote: false },
      ]
    : [
        { from: "submitted", to: "in_review", allowedBy: ["staff", "admin", "customer"] as ("staff" | "admin" | "customer")[], notifyCustomer: true, requiresNote: false },
        { from: "in_review", to: "completed", allowedBy: ["staff", "admin"] as ("staff" | "admin" | "customer")[], notifyCustomer: true, requiresNote: false },
      ];

  return {
    states: [
      { key: "submitted", label: "Submitted", customerLabel: "Submitted", kind: "initial", tone: "info" },
      { key: "in_review", label: "In review", customerLabel: "In review", kind: "active", tone: "warning" },
      { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal", tone: "success" },
    ],
    transitions,
    ...(opts?.defLevelGateOnMiddle
      ? {
          acceptanceGates: [
            {
              key: "mid_gate",
              policyPublicId: POLICY_ULID,
              point: { stepKey: "in_review" },
              signatureMode: "checkbox" as const,
              askAgainOnNewVersion: false,
            },
          ],
        }
      : {}),
    stages,
  };
}

/**
 * Increment 27 static scan — full TypeScript AST tripwire for orders.statusKey writers (N-27as, LD-27-15, N-27bh).
 * Scope note: a guard call inside a dead branch (e.g. `if (false) assertStatusTargetOpen(...)`) stays out of scope.
 */
describe("Increment 27 static scan — AST orders.statusKey & insert(orders) writer tripwire (N-27as, LD-27-15, N-27bh)", () => {
  interface AllowlistEntry {
    file: string;
    fnName: string;
    reason: string;
  }

  const NON_LITERAL_UPDATE_ALLOWLIST: readonly AllowlistEntry[] = [
    {
      file: "modules/orders/stageRuntime.ts",
      fnName: "recalcInTx",
      reason: "builds a typed patch touching only progressPercent, attention, and attentionSince",
    },
  ];

  function isFunctionLike(node: ts.Node): node is ts.FunctionLikeDeclaration {
    return (
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node)
    );
  }

  function declaredFunctionName(node: ts.Node): string | null {
    if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name && ts.isIdentifier(node.name)) {
      return node.name.text;
    }
    if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && node.parent) {
      if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) {
        return node.parent.name.text;
      }
      if (ts.isPropertyAssignment(node.parent) && ts.isIdentifier(node.parent.name)) {
        return node.parent.name.text;
      }
    }
    return null;
  }

  /** Resolves all local identifier or namespace bindings imported for the `orders` table from a schema module. */
  function collectOrdersTableBindings(sf: ts.SourceFile): { localNames: Set<string>; namespaceNames: Set<string> } {
    const localNames = new Set<string>();
    const namespaceNames = new Set<string>();
    for (const stmt of sf.statements) {
      if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const spec = stmt.moduleSpecifier.text;
      if (!/(?:^|\/)schema(?:\.js|\.ts)?$/.test(spec)) continue;
      const clause = stmt.importClause;
      if (!clause?.namedBindings) continue;
      if (ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          const importedName = el.propertyName ? el.propertyName.text : el.name.text;
          if (importedName === "orders") {
            localNames.add(el.name.text);
          }
        }
      } else if (ts.isNamespaceImport(clause.namedBindings)) {
        namespaceNames.add(clause.namedBindings.name.text);
      }
    }
    return { localNames, namespaceNames };
  }

  function isOrdersTableExpr(expr: ts.Expression, bindings: { localNames: Set<string>; namespaceNames: Set<string> }): boolean {
    if (ts.isIdentifier(expr)) return bindings.localNames.has(expr.text);
    if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
      return bindings.namespaceNames.has(expr.expression.text) && expr.name.text === "orders";
    }
    return false;
  }

  /** Returns true iff `fnNode` contains a real CallExpression to `assertStatusTargetOpen` before `beforeOffset` (not inside nested functions). */
  function hasCallBefore(sf: ts.SourceFile, fnNode: ts.Node, calleeName: string, beforeOffset: number): boolean {
    let found = false;
    function visit(node: ts.Node) {
      if (found) return;
      if (node !== fnNode && isFunctionLike(node)) return;
      if (ts.isCallExpression(node) && node.getStart(sf) < beforeOffset) {
        const expr = node.expression;
        if (
          (ts.isIdentifier(expr) && expr.text === calleeName) ||
          (ts.isPropertyAccessExpression(expr) && expr.name.text === calleeName)
        ) {
          found = true;
          return;
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(fnNode);
    return found;
  }

  function scanOrdersUpdatesAst(
    src: string,
    rel: string,
    allowlist: readonly AllowlistEntry[] = NON_LITERAL_UPDATE_ALLOWLIST,
  ): {
    updateHits: { file: string; line: number }[];
    unguarded: { file: string; line: number }[];
    matchedAllowlist: Set<string>;
  } {
    const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const bindings = collectOrdersTableBindings(sf);
    const updateHits: { file: string; line: number }[] = [];
    const unguarded: { file: string; line: number }[] = [];
    const matchedAllowlist = new Set<string>();
    if (bindings.localNames.size === 0 && bindings.namespaceNames.size === 0) {
      return { updateHits, unguarded, matchedAllowlist };
    }

    const fnStack: ts.FunctionLikeDeclaration[] = [];

    function visit(node: ts.Node) {
      const pushed = isFunctionLike(node);
      if (pushed) fnStack.push(node);

      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "set" &&
        node.arguments.length >= 1
      ) {
        const receiver = node.expression.expression;
        if (
          ts.isCallExpression(receiver) &&
          ts.isPropertyAccessExpression(receiver.expression) &&
          receiver.expression.name.text === "update" &&
          receiver.arguments.length >= 1 &&
          isOrdersTableExpr(receiver.arguments[0]!, bindings)
        ) {
          const setArg = node.arguments[0]!;
          let isPlainNonStatusLiteral = false;
          let writesStatusKey = false;

          if (ts.isObjectLiteralExpression(setArg)) {
            let allPlainIdentifierKeys = true;
            let hasStatusKey = false;
            for (const prop of setArg.properties) {
              if (ts.isSpreadAssignment(prop)) {
                allPlainIdentifierKeys = false;
                break;
              }
              if (
                (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) &&
                ts.isIdentifier(prop.name)
              ) {
                if (prop.name.text === "statusKey") hasStatusKey = true;
              } else {
                allPlainIdentifierKeys = false;
                break;
              }
            }
            if (allPlainIdentifierKeys) {
              if (hasStatusKey) writesStatusKey = true;
              else isPlainNonStatusLiteral = true;
            }
          }

          // Fail closed: any non-plain-literal `.set(...)` argument is treated as a statusKey writer unless allowlisted.
          if (!isPlainNonStatusLiteral && !writesStatusKey) {
            let nearestDeclaredName: string | null = null;
            for (let i = fnStack.length - 1; i >= 0; i -= 1) {
              const candidate = declaredFunctionName(fnStack[i]!);
              if (candidate) {
                nearestDeclaredName = candidate;
                break;
              }
            }
            const allowEntry = allowlist.find((entry) => entry.file === rel && entry.fnName === nearestDeclaredName);
            if (allowEntry) {
              matchedAllowlist.add(`${allowEntry.file}#${allowEntry.fnName}`);
            } else {
              writesStatusKey = true;
            }
          }

          if (writesStatusKey) {
            const updateStart = receiver.getStart(sf);
            const line = sf.getLineAndCharacterOfPosition(receiver.expression.name.getStart(sf)).line + 1;
            updateHits.push({ file: rel, line });
            const innermostFn = fnStack[fnStack.length - 1];
            const guarded = innermostFn ? hasCallBefore(sf, innermostFn, "assertStatusTargetOpen", updateStart) : false;
            if (!guarded) {
              unguarded.push({ file: rel, line });
            }
          }
        }
      }

      ts.forEachChild(node, visit);
      if (pushed) fnStack.pop();
    }

    visit(sf);
    return { updateHits, unguarded, matchedAllowlist };
  }

  /** Extracts the full AST source text of a named function or method in `src`. */
  function extractNamedFunctionBody(src: string, fnName: string): string {
    const sf = ts.createSourceFile("file.ts", src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    let found = "";
    function visit(node: ts.Node) {
      if (found) return;
      if (
        (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) &&
        node.name &&
        ts.isIdentifier(node.name) &&
        node.name.text === fnName
      ) {
        found = src.slice(node.getStart(sf), node.getEnd());
        return;
      }
      ts.forEachChild(node, visit);
    }
    visit(sf);
    return found;
  }

  it("enforces fail-closed AST detection and CallExpression guard across negative and positive fixtures (LD-27-15, N-27bh)", () => {
    // 1. Sibling function after a guarded writer
    const siblingNeg = `
      import { orders } from "./schema.js";
      export function createSvc() {
        return {
          async guarded(tx: any, bound: any, toStatus: string) {
            assertStatusTargetOpen(bound, toStatus);
            await tx.update(orders).set({ statusKey: toStatus }).where(1);
          },
          async unguardedSibling(tx: any, toStatus: string) {
            await tx.update(orders).set({ statusKey: toStatus }).where(1);
          },
        };
      }
    `;
    expect(scanOrdersUpdatesAst(siblingNeg, "sibling.ts", []).unguarded).toHaveLength(1);
    const siblingPos = siblingNeg.replace("async unguardedSibling(tx: any, toStatus: string) {", "async unguardedSibling(tx: any, bound: any, toStatus: string) { assertStatusTargetOpen(bound, toStatus);");
    expect(scanOrdersUpdatesAst(siblingPos, "sibling.ts", []).updateHits).toHaveLength(2);
    expect(scanOrdersUpdatesAst(siblingPos, "sibling.ts", []).unguarded).toEqual([]);

    // 2. Patch built outside an inline db.transaction(async (tx) => ...) callback (LD-27-15)
    const patchTxNeg = `
      import { orders } from "./schema.js";
      async function updateInTx(db: any, toStatus: string) {
        const patch = { statusKey: toStatus };
        await db.transaction(async (tx: any) => {
          await tx.update(orders).set(patch).where(1);
        });
      }
    `;
    const patchTxNegRes = scanOrdersUpdatesAst(patchTxNeg, "patchTx.ts", []);
    expect(patchTxNegRes.updateHits).toHaveLength(1);
    expect(patchTxNegRes.unguarded).toHaveLength(1);
    const patchTxPos = `
      import { orders } from "./schema.js";
      async function updateInTx(db: any, bound: any, toStatus: string) {
        const patch = { statusKey: toStatus };
        await db.transaction(async (tx: any) => {
          assertStatusTargetOpen(bound, toStatus);
          await tx.update(orders).set(patch).where(1);
        });
      }
    `;
    const patchTxPosRes = scanOrdersUpdatesAst(patchTxPos, "patchTx.ts", []);
    expect(patchTxPosRes.updateHits).toHaveLength(1);
    expect(patchTxPosRes.unguarded).toEqual([]);

    // 3. Spread in .set({ ...extra })
    const spreadNeg = `
      import { orders } from "./schema.js";
      async function spreadUpdate(tx: any, extra: any) {
        await tx.update(orders).set({ ...extra }).where(1);
      }
    `;
    expect(scanOrdersUpdatesAst(spreadNeg, "spread.ts", []).unguarded).toHaveLength(1);
    const spreadPos = `
      import { orders } from "./schema.js";
      async function spreadUpdate(tx: any, bound: any, extra: any) {
        assertStatusTargetOpen(bound, extra.statusKey);
        await tx.update(orders).set({ ...extra }).where(1);
      }
    `;
    expect(scanOrdersUpdatesAst(spreadPos, "spread.ts", []).updateHits).toHaveLength(1);
    expect(scanOrdersUpdatesAst(spreadPos, "spread.ts", []).unguarded).toEqual([]);

    // 4. Function parameter .set(patchParam)
    const paramNeg = `
      import { orders } from "./schema.js";
      async function paramUpdate(tx: any, patchParam: any) {
        await tx.update(orders).set(patchParam).where(1);
      }
    `;
    expect(scanOrdersUpdatesAst(paramNeg, "param.ts", []).unguarded).toHaveLength(1);
    const paramPos = `
      import { orders } from "./schema.js";
      async function paramUpdate(tx: any, bound: any, patchParam: any) {
        assertStatusTargetOpen(bound, patchParam.statusKey);
        await tx.update(orders).set(patchParam).where(1);
      }
    `;
    expect(scanOrdersUpdatesAst(paramPos, "param.ts", []).updateHits).toHaveLength(1);
    expect(scanOrdersUpdatesAst(paramPos, "param.ts", []).unguarded).toEqual([]);

    // 5. Aliased import `import { orders as ordersTable } from "./schema.js"`
    const aliasNeg = `
      import { orders as ordersTable } from "./schema.js";
      async function aliasUpdate(tx: any, toStatus: string) {
        await tx.update(ordersTable).set({ statusKey: toStatus }).where(1);
      }
    `;
    expect(scanOrdersUpdatesAst(aliasNeg, "alias.ts", []).unguarded).toHaveLength(1);
    const aliasPos = `
      import { orders as ordersTable } from "./schema.js";
      async function aliasUpdate(tx: any, bound: any, toStatus: string) {
        assertStatusTargetOpen(bound, toStatus);
        await tx.update(ordersTable).set({ statusKey: toStatus }).where(1);
      }
    `;
    expect(scanOrdersUpdatesAst(aliasPos, "alias.ts", []).updateHits).toHaveLength(1);
    expect(scanOrdersUpdatesAst(aliasPos, "alias.ts", []).unguarded).toEqual([]);

    // 6. Comment-only guard must NOT satisfy CallExpression check
    const commentNeg = `
      import { orders } from "./schema.js";
      async function commentOnly(tx: any, toStatus: string) {
        // assertStatusTargetOpen(bound, toStatus);
        await tx.update(orders).set({ statusKey: toStatus }).where(1);
      }
    `;
    expect(scanOrdersUpdatesAst(commentNeg, "comment.ts", []).unguarded).toHaveLength(1);
    const commentPos = `
      import { orders } from "./schema.js";
      async function commentOnly(tx: any, bound: any, toStatus: string) {
        assertStatusTargetOpen(bound, toStatus);
        await tx.update(orders).set({ statusKey: toStatus }).where(1);
      }
    `;
    expect(scanOrdersUpdatesAst(commentPos, "comment.ts", []).updateHits).toHaveLength(1);
    expect(scanOrdersUpdatesAst(commentPos, "comment.ts", []).unguarded).toEqual([]);
  });

  it("verifies every .update(orders)..where( statusKey writer and every insert(orders)/insertOrderRowInTx caller is guarded (N-27as, LD-27-15, N-27bh)", () => {
    const serverRoot = path.resolve(import.meta.dirname, "../..");
    const updateHits: { file: string; line: number }[] = [];
    const directInsertHits: { file: string; line: number }[] = [];
    const helperInsertHits: { file: string; line: number }[] = [];
    const matchedAllowlist = new Set<string>();

    function lineOf(src: string, idx: number): number {
      return src.slice(0, idx).split("\n").length;
    }

    function walk(dir: string) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) continue;
        const src = fs.readFileSync(full, "utf8");
        const rel = path.relative(serverRoot, full);
        const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

        // 1. Fail-closed AST scan of `.update(orders).set(...)` calls
        const scanned = scanOrdersUpdatesAst(src, rel);
        updateHits.push(...scanned.updateHits);
        for (const k of scanned.matchedAllowlist) matchedAllowlist.add(k);
        expect(
          scanned.unguarded,
          `unguarded orders.statusKey writers found: ${scanned.unguarded.map((u) => `${u.file}:${u.line}`).join(", ")}`,
        ).toEqual([]);

        // 2. Scan `.insert(orders)` callers (only orderInsert.ts helper may insert directly)
        const insertRe = /\.insert\(\s*orders\s*\)/g;
        let m: RegExpExecArray | null;
        while ((m = insertRe.exec(src)) !== null) {
          directInsertHits.push({ file: rel, line: lineOf(src, m.index) });
        }

        // 3. Scan `insertOrderRowInTx(` callers (each must call initialState() or assertStatusTargetOpen() in its innermost enclosing function)
        const fnStack: ts.FunctionLikeDeclaration[] = [];
        function visitInsertHelpers(node: ts.Node) {
          const pushed = isFunctionLike(node);
          if (pushed) fnStack.push(node);
          if (
            rel !== "modules/orders/orderInsert.ts" &&
            ts.isCallExpression(node) &&
            ts.isIdentifier(node.expression) &&
            node.expression.text === "insertOrderRowInTx"
          ) {
            const pos = node.getStart(sf);
            const line = sf.getLineAndCharacterOfPosition(pos).line + 1;
            helperInsertHits.push({ file: rel, line });
            const enclosing = fnStack[fnStack.length - 1];
            const guardedByInitial = enclosing ? hasCallBefore(sf, enclosing, "initialState", pos) : false;
            const guardedByAssert = enclosing ? hasCallBefore(sf, enclosing, "assertStatusTargetOpen", pos) : false;
            expect(
              guardedByInitial || guardedByAssert,
              `insertOrderRowInTx caller at ${rel}:${line} must either bind initialState() or call assertStatusTargetOpen() in the same function body`,
            ).toBe(true);
          }
          ts.forEachChild(node, visitInsertHelpers);
          if (pushed) fnStack.pop();
        }
        visitInsertHelpers(sf);
      }
    }

    walk(serverRoot);
    // Every allowlist entry must be matched (fails if an allowlisted function disappears or is unused)
    expect([...matchedAllowlist].sort()).toEqual(
      NON_LITERAL_UPDATE_ALLOWLIST.map((e) => `${e.file}#${e.fnName}`).sort(),
    );
    // Exact real statusKey writers in server/
    expect(updateHits.map((h) => `${h.file}:${h.line}`)).toEqual([
      "modules/orders/orderService.ts:1396",
      "modules/orders/orderService.ts:1493",
      "modules/orders/orderService.ts:1603",
    ]);

    // Only the shared helper orderInsert.ts may call .insert(orders) directly
    expect(directInsertHits.length).toBe(1);
    expect(directInsertHits[0]!.file).toBe("modules/orders/orderInsert.ts");

    // Both orderService.ts (initialState) and portable.ts (importOrder) must be covered
    expect(helperInsertHits.some((h) => h.file === "modules/orders/portable.ts")).toBe(true);

    // Tie the portable check directly to the `importOrder` function body, not merely the file
    const portableSrc = fs.readFileSync(path.join(serverRoot, "modules/orders/portable.ts"), "utf8");
    const importOrderBody = extractNamedFunctionBody(portableSrc, "importOrder");
    expect(importOrderBody.length).toBeGreaterThan(0);
    expect(importOrderBody).toContain("assertStatusTargetOpen(");
  });
});

describe("Increment 27 pure unit checks — assertStatusTargetOpen, runtime absence, H-27a, N-27r, lineage", () => {
  it("assertStatusTargetOpen throws STAGE_DISABLED (HTTP 409) for a disabled stage on bound.definition only", () => {
    const draftWithDisabled = makeThreePhaseDraft({ disableMiddle: true, rewireBypass: true });
    const draftWithEnabled = makeThreePhaseDraft({ disableMiddle: false, rewireBypass: false });

    try {
      assertStatusTargetOpen({ definition: draftWithDisabled as unknown as typeof STANDARD_V3_DEFINITION }, "in_review");
      throw new Error("expected STAGE_DISABLED");
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).code).toBe("CONFLICT");
      expect((err as DomainError).reasonCode).toBe("STAGE_DISABLED");
    }

    // Enabled stage on the same bound version is open
    expect(() => assertStatusTargetOpen({ definition: draftWithDisabled as unknown as typeof STANDARD_V3_DEFINITION }, "completed")).not.toThrow();
    // Same status on an older bound version where the stage was NOT disabled remains open (R2)
    expect(() => assertStatusTargetOpen({ definition: draftWithEnabled as unknown as typeof STANDARD_V3_DEFINITION }, "in_review")).not.toThrow();
  });

  it("stageModelOf and compileRuntimeDefinition exclude disabled stages from runtime surfaces", () => {
    const def = makeThreePhaseDraft({ disableMiddle: true, rewireBypass: true }) as unknown as typeof STANDARD_V3_DEFINITION;
    const model = stageModelOf(def);
    expect(model.stages.map((s) => s.key)).toEqual(["intake", "done_step"]);
    expect(model.statusToStage.has("in_review")).toBe(false);

    const compiled = compileRuntimeDefinition(def);
    expect(compiled.phases?.map((p) => p.key)).toEqual(["intake", "done_step"]);
    expect(compiled.states.find((s) => s.key === "in_review")?.phase).toBeUndefined();
  });

  it("validateDraft reports H-27a.1/2 blocking errors via shared validateDisabledStages", () => {
    const unrewired = makeThreePhaseDraft({ disableMiddle: true, rewireBypass: false });
    const issues = validateDraft(unrewired);
    const errorCodes = issues.filter((i) => i.severity === "error").map((i) => i.code);
    expect(errorCodes).toContain("STAGE_TRANSITION_TO_DISABLED");
  });

  it("disabledGatedStageKeys detects payment, policy ack, review_submission, and definition-level acceptanceGates (N-27r)", () => {
    expect(disabledGatedStageKeys(makeThreePhaseDraft({ disableMiddle: true, rewireBypass: true }))).toEqual([]);
    expect(disabledGatedStageKeys(makeThreePhaseDraft({ disableMiddle: true, rewireBypass: true, middlePayment: true }))).toEqual(["review_step"]);
    expect(disabledGatedStageKeys(makeThreePhaseDraft({ disableMiddle: true, rewireBypass: true, middlePolicyAck: true }))).toEqual(["review_step"]);
    expect(disabledGatedStageKeys(makeThreePhaseDraft({ disableMiddle: true, rewireBypass: true, middleReview: true }))).toEqual(["review_step"]);
    expect(disabledGatedStageKeys(makeThreePhaseDraft({ disableMiddle: true, rewireBypass: true, defLevelGateOnMiddle: true }))).toEqual(["review_step"]);
  });

  it("validateStageKeyLineage refuses retired keys and permits base/restored/fresh keys", () => {
    const draft = makeThreePhaseDraft({ disableMiddle: false, rewireBypass: false });
    const retired = validateStageKeyLineage(draft, {
      historicalKeys: new Set(["intake", "review_step", "done_step"]),
      allowedLineageKeys: new Set(["intake", "done_step"]),
    });
    expect(retired).toHaveLength(1);
    expect(retired[0]).toMatchObject({
      severity: "error",
      code: "STAGE_KEY_RETIRED_REUSE",
      path: "stages.1.key",
    });

    const restored = validateStageKeyLineage(draft, {
      historicalKeys: new Set(["intake", "review_step", "done_step"]),
      allowedLineageKeys: new Set(["intake", "review_step", "done_step"]),
    });
    expect(restored).toEqual([]);
  });

  it("disabledGatedStageKeysForPublish fails closed on malformed stages while lenient disabledGatedStageKeys returns [] (L-27ap)", () => {
    const malformed = {
      stages: [{ key: "INVALID KEY WITH SPACES!", disabled: true }],
    } as unknown as Pick<WorkflowDraftDefinition, "stages" | "acceptanceGates">;
    expect(disabledGatedStageKeys(malformed)).toEqual([]);
    expect(() => disabledGatedStageKeysForPublish(malformed)).toThrow(DomainError);
    try {
      disabledGatedStageKeysForPublish(malformed);
    } catch (err) {
      expect(err).toMatchObject({
        code: "VALIDATION",
        reasonCode: "WORKFLOW_DRAFT_INVALID",
        safeMessage: "The workflow's phases could not be read. Fix the problems listed before publishing.",
      });
    }
  });

  it("assertStatusTargetOpen never leaks staffLabel in its STAGE_DISABLED error message (L-27aq)", () => {
    const draft = makeThreePhaseDraft({ disableMiddle: true, rewireBypass: true });
    (draft.stages![1] as WorkflowStage).staffLabel = "INTERNAL_STAFF_ONLY_REVIEW";
    try {
      assertStatusTargetOpen({ definition: { stages: draft.stages as unknown as WorkflowStage[] } }, "in_review");
      expect.unreachable("expected STAGE_DISABLED");
    } catch (err) {
      expect(err).toMatchObject({ code: "CONFLICT", reasonCode: "STAGE_DISABLED" });
      expect((err as Error).message).not.toContain("INTERNAL_STAFF_ONLY_REVIEW");
    }
  });

  it("retiredStageKeysFromLineage returns sorted retired keys capped at MAX_RETIRED_STAGE_KEYS (N-27an)", () => {
    const historicalKeys = new Set<string>();
    for (let i = 0; i < MAX_RETIRED_STAGE_KEYS + 15; i += 1) {
      historicalKeys.add(`phase_${String(i).padStart(3, "0")}`);
    }
    const allowedLineageKeys = new Set(["phase_000", "phase_005"]);
    const retired = retiredStageKeysFromLineage({ historicalKeys, allowedLineageKeys });
    expect(retired).toHaveLength(MAX_RETIRED_STAGE_KEYS);
    expect(retired).not.toContain("phase_000");
    expect(retired).not.toContain("phase_005");
    expect(retired[0]).toBe("phase_001");
    expect(retired[4]).toBe("phase_006");
  });
});

describe("Increment 27 DB integration — publish acknowledgement, lineage, and per-writer STAGE_DISABLED", () => {
  let t: TestDb;
  let h: TestHarness;
  let mod: OrdersModule;
  let admin: TestUser;
  let staff: TestUser;
  let customer: TestUser;
  let productId: string;

  const call = (principal: ReturnType<typeof fakePrincipal> | null) =>
    createCallerFactory(ordersRouter)({
      services: h.services,
      session: principal,
      request: newRequestContext("test"),
      transport: { issue() {}, clear() {} },
    });

  beforeAll(async () => {
    t = await createTestDb({ schema: ordersTestSchema });
    h = createTestDeps({ db: t.db });
    await h.settings.set("orders.workflow_rules.enabled", true);
    mod = createOrdersModule(h.deps);
    h.services.orders = mod;
    h.services.identity = fakeIdentity(h, t.db) as unknown as Services["identity"];
    h.services.files = new FakeFiles() as unknown as Services["files"];
    h.services.engagement = new FakeEngagement() as unknown as Services["engagement"];
    admin = await insertUser(h, t.db, { role: "admin", stepUp: true });
    staff = await insertUser(h, t.db, { role: "staff", stepUp: true });
    customer = await insertUser(h, t.db);
    const group = await mod.catalog.createGroup(admin.principal, { name: "Synthetic Inc27", description: "", sortOrder: 0, active: true });
    await mod.catalog.createProduct(admin.principal, {
      groupId: group.publicId,
      productKey: "synthetic-inc27-1",
      sortOrder: 0,
      active: true,
      name: "Synthetic Inc27 item",
      description: "",
      features: [],
      priceMinor: 1000,
      currency: "USD",
    });
    productId = (await mod.catalog.listAll())[0]!.products[0]!.publicId;
  });

  afterAll(() => t.cleanup());

  beforeEach(() => {
    h.audit.failRecords = false;
  });

  it("enforces STAGE_DISABLED_GATE_UNACKNOWLEDGED on publish and records acknowledged_disabled_gates in workflow.changed", async () => {
    const adminCall = call(admin.principal);
    const created = await adminCall.admin.workflows.drafts.create({
      from: "blank",
      workflowKey: "inc27_gated_wf",
      name: "Inc 27 Gated",
    });
    const gatedDraft = makeThreePhaseDraft({ disableMiddle: true, rewireBypass: true, middlePayment: true });
    const saved = await adminCall.admin.workflows.drafts.save({
      draftId: created.publicId,
      expectedVersion: created.rowVersion,
      name: "Inc 27 Gated",
      definition: gatedDraft,
    });
    expect(saved.publishable).toBe(true);

    // Without acknowledgement -> refused with STAGE_DISABLED_GATE_UNACKNOWLEDGED
    await expect(
      adminCall.admin.workflows.drafts.publish({
        draftId: created.publicId,
        expectedVersion: saved.rowVersion,
        makeDefault: false,
      }),
    ).rejects.toMatchObject({ cause: { code: "VALIDATION", reasonCode: "STAGE_DISABLED_GATE_UNACKNOWLEDGED" } });

    // N-27bi: discriminating stageKeySchema boundary on acknowledgedDisabledGates
    // 48-char valid key passes input schema and reaches service -> STAGE_DISABLED_GATE_UNACKNOWLEDGED (not the gated key)
    await expect(
      adminCall.admin.workflows.drafts.publish({
        draftId: created.publicId,
        expectedVersion: saved.rowVersion,
        makeDefault: false,
        acknowledgedDisabledGates: ["a".repeat(48)],
      }),
    ).rejects.toMatchObject({ cause: { code: "VALIDATION", reasonCode: "STAGE_DISABLED_GATE_UNACKNOWLEDGED" } });
    // 49-char key and key with out-of-pattern character are rejected at input schema -> BAD_REQUEST
    await expect(
      adminCall.admin.workflows.drafts.publish({
        draftId: created.publicId,
        expectedVersion: saved.rowVersion,
        makeDefault: false,
        acknowledgedDisabledGates: ["a".repeat(49)],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      adminCall.admin.workflows.drafts.publish({
        draftId: created.publicId,
        expectedVersion: saved.rowVersion,
        makeDefault: false,
        acknowledgedDisabledGates: ["bad-key!"],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // With acknowledgement -> succeeds and audits acknowledged_disabled_gates
    const published = await adminCall.admin.workflows.drafts.publish({
      draftId: created.publicId,
      expectedVersion: saved.rowVersion,
      makeDefault: false,
      acknowledgedDisabledGates: ["review_step"],
    });
    expect(published.versionNumber).toBe(1);

    const publishEvent = [...h.audit.events].reverse().find(
      (e) => e.eventName === "workflow.changed" && e.action === "publish" && e.resource?.publicId === published.workflowPublicId,
    );
    expect(publishEvent?.attributes?.acknowledged_disabled_gates).toBe("review_step");
  });

  it("enforces STAGE_KEY_RETIRED_REUSE across save/validate/publish while permitting restoreVersion and copy", async () => {
    const adminCall = call(admin.principal);

    // Publish v1 with [intake, review_step, done_step]
    const d1 = await adminCall.admin.workflows.drafts.create({ from: "blank", workflowKey: "inc27_lineage_wf", name: "Lineage WF" });
    const s1 = await adminCall.admin.workflows.drafts.save({
      draftId: d1.publicId,
      expectedVersion: d1.rowVersion,
      name: "Lineage WF",
      definition: makeThreePhaseDraft({ disableMiddle: false, rewireBypass: false }),
    });
    const v1 = await adminCall.admin.workflows.drafts.publish({
      draftId: d1.publicId,
      expectedVersion: s1.rowVersion,
      makeDefault: false,
    });

    // Publish v2 removing review_step (retiring its key)
    const d2 = await adminCall.admin.workflows.drafts.create({ from: "blank", workflowId: v1.workflowPublicId });
    const twoStageDef = makeThreePhaseDraft({ disableMiddle: false, rewireBypass: true });
    twoStageDef.states = [twoStageDef.states[0]!, twoStageDef.states[2]!];
    twoStageDef.transitions = [twoStageDef.transitions[0]!];
    twoStageDef.stages = [twoStageDef.stages![0]!, twoStageDef.stages![2]!];
    const s2 = await adminCall.admin.workflows.drafts.save({
      draftId: d2.publicId,
      expectedVersion: d2.rowVersion,
      name: "Lineage WF",
      definition: twoStageDef,
    });
    expect(s2.publishable).toBe(true);
    await adminCall.admin.workflows.drafts.publish({
      draftId: d2.publicId,
      expectedVersion: s2.rowVersion,
      makeDefault: false,
    });

    // Draft v3 attempting to reuse retired key "review_step" -> STAGE_KEY_RETIRED_REUSE on save, validate, publish
    const d3 = await adminCall.admin.workflows.drafts.create({ from: "blank", workflowId: v1.workflowPublicId });
    const reuseDef = makeThreePhaseDraft({ disableMiddle: false, rewireBypass: false });

    const validated = await adminCall.admin.workflows.drafts.validate({ definition: reuseDef, draftId: d3.publicId });
    expect(validated.publishable).toBe(false);
    expect(validated.issues.some((i) => i.code === "STAGE_KEY_RETIRED_REUSE" && i.path === "stages.1.key")).toBe(true);

    const s3 = await adminCall.admin.workflows.drafts.save({
      draftId: d3.publicId,
      expectedVersion: d3.rowVersion,
      name: "Lineage WF",
      definition: reuseDef,
    });
    expect(s3.publishable).toBe(false);
    expect(s3.issues.some((i) => i.code === "STAGE_KEY_RETIRED_REUSE")).toBe(true);
    // N-27an: drafts.save and drafts.get expose retiredStageKeys for client key generators
    expect(s3.retiredStageKeys).toEqual(["review_step"]);
    const got3 = await adminCall.admin.workflows.drafts.get({ draftId: d3.publicId });
    expect(got3.retiredStageKeys).toEqual(["review_step"]);
    // N-27ao: listDrafts evaluates lineage sequentially per distinct workflowId and reports the retired-key error
    const listed = await adminCall.admin.workflows.drafts.list();
    const listed3 = listed.find((d) => d.publicId === d3.publicId);
    expect(listed3).toBeDefined();
    expect(listed3!.errorCount).toBeGreaterThanOrEqual(1);

    await expect(
      adminCall.admin.workflows.drafts.publish({
        draftId: d3.publicId,
        expectedVersion: s3.rowVersion,
        makeDefault: false,
      }),
    ).rejects.toMatchObject({ cause: { code: "VALIDATION", reasonCode: "WORKFLOW_DRAFT_INVALID" } });

    // Discard d3, then restoreVersion(v1) -> allowed!
    await adminCall.admin.workflows.drafts.discard({ draftId: d3.publicId, expectedVersion: s3.rowVersion });
    const wfVersions = await adminCall.admin.workflows.versions({ workflowId: v1.workflowPublicId });
    const v1Row = wfVersions.versions.find((v) => v.versionNumber === 1)!;
    const restored = await adminCall.admin.workflows.restoreVersion({ workflowId: v1.workflowPublicId, versionId: v1Row.publicId });
    const restoredView = await adminCall.admin.workflows.drafts.get({ draftId: restored.draftId });
    expect(restoredView.issues.some((i) => i.code === "STAGE_KEY_RETIRED_REUSE")).toBe(false);
    expect(restoredView.publishable).toBe(true);

    // Copying into a brand-new workflow starts fresh lineage -> allowed!
    const copiedNew = await adminCall.admin.workflows.drafts.create({
      from: "copy",
      copyVersionId: v1Row.publicId,
      workflowKey: "inc27_lineage_copy",
      name: "Lineage Copy",
    });
    const copiedView = await adminCall.admin.workflows.drafts.get({ draftId: copiedNew.publicId });
    expect(copiedView.issues.some((i) => i.code === "STAGE_KEY_RETIRED_REUSE")).toBe(false);
    expect(copiedView.publishable).toBe(true);
  });

  it("refuses entering a disabled stage via applyStatusInTx (override), transitionAsSystem, and portable.importOrder, while keeping v1 orders unaffected (R2)", async () => {
    const adminCall = call(admin.principal);
    const staffCall = call(staff.principal);

    // Publish v1 (all 3 phases enabled) as default and create order1 bound to v1
    const d1 = await adminCall.admin.workflows.drafts.create({ from: "blank", workflowKey: "inc27_runtime_wf", name: "Runtime WF" });
    const s1 = await adminCall.admin.workflows.drafts.save({
      draftId: d1.publicId,
      expectedVersion: d1.rowVersion,
      name: "Runtime WF",
      definition: makeThreePhaseDraft({ disableMiddle: false, rewireBypass: false }),
    });
    const v1 = await adminCall.admin.workflows.drafts.publish({
      draftId: d1.publicId,
      expectedVersion: s1.rowVersion,
      makeDefault: true,
    });
    const orderV1 = await mod.orders.create(customer.principal, {
      projectName: "V1 Order",
      items: [{ productPublicId: productId, quantity: 1 }],
      idempotencyKey: idemKey(),
    });

    // Publish v2 with review_step disabled (rewired submitted -> completed) as default and create order2 bound to v2
    const d2 = await adminCall.admin.workflows.drafts.create({ from: "blank", workflowId: v1.workflowPublicId });
    const v2Def = makeThreePhaseDraft({ disableMiddle: true, rewireBypass: true });
    (v2Def.stages![1] as WorkflowStage).staffLabel = "INTERNAL_STAFF_ONLY_REVIEW";
    const s2 = await adminCall.admin.workflows.drafts.save({
      draftId: d2.publicId,
      expectedVersion: d2.rowVersion,
      name: "Runtime WF",
      definition: v2Def,
    });
    expect(s2.publishable).toBe(true);
    await adminCall.admin.workflows.drafts.publish({
      draftId: d2.publicId,
      expectedVersion: s2.rowVersion,
      makeDefault: true,
    });
    const orderV2 = await mod.orders.create(customer.principal, {
      projectName: "V2 Order",
      items: [{ productPublicId: productId, quantity: 1 }],
      idempotencyKey: idemKey(),
    });

    // R2: existing v1 order can STILL transition to in_review!
    const v1Detail = await staffCall.get({ orderId: orderV1.publicId });
    const v1Moved = await staffCall.transition({
      orderId: orderV1.publicId,
      expectedVersion: v1Detail.version,
      toStatus: "in_review",
    });
    expect(v1Moved.statusKey).toBe("in_review");

    // v2 order: applyStatusInTx (override mode) to disabled status -> STAGE_DISABLED (409)
    const [v2OrderRow] = await t.db.select({ id: orders.id, version: orders.version }).from(orders).where(eq(orders.publicId, orderV2.publicId)).limit(1);
    await expect(
      t.db.transaction((tx) =>
        mod.orders.applyStatusInTx(tx, {
          orderId: v2OrderRow!.id,
          toStatus: "in_review",
          principal: admin.principal,
          actor: "admin",
          mode: "override",
          overrideReason: "override into disabled stage",
          reasonCode: "ADMIN_OVERRIDE",
        }),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT", reasonCode: "STAGE_DISABLED" });

    // v2 order: transitionAsSystem to disabled status -> STAGE_DISABLED (409)
    await expect(
      mod.orders.transitionAsSystem({
        orderPublicId: orderV2.publicId,
        expectedVersion: v2OrderRow!.version,
        toStatus: "in_review",
        note: "system transition into disabled stage",
        correlationId: "inc27-test",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT", reasonCode: "STAGE_DISABLED" });

    // L-27aq: customer-route transition into disabled stage returns STAGE_DISABLED (409) without leaking staffLabel
    const customerCall = call(customer.principal);
    try {
      await customerCall.transition({
        orderId: orderV2.publicId,
        expectedVersion: v2OrderRow!.version,
        toStatus: "in_review",
      });
      expect.unreachable("expected customer transition to disabled stage to throw");
    } catch (err) {
      expect(err).toMatchObject({ code: "CONFLICT", cause: { code: "CONFLICT", reasonCode: "STAGE_DISABLED" } });
      expect((err as Error).message).not.toContain("INTERNAL_STAFF_ONLY_REVIEW");
    }

    // v2 order: isPortableStatusSupported returns false for disabled status
    expect(await mod.isPortableStatusSupported("in_review")).toBe(false);
    expect(await mod.isPortableStatusSupported("submitted")).toBe(true);

    // Ensure v2 order's statusKey was untouched
    const [v2Row] = await t.db.select({ statusKey: orders.statusKey }).from(orders).where(eq(orders.publicId, orderV2.publicId)).limit(1);
    expect(v2Row?.statusKey).toBe("submitted");

    // Clean up default workflow back to standard if needed
    const [wf] = await t.db.select({ id: orderWorkflows.id }).from(orderWorkflows).where(eq(orderWorkflows.publicId, v1.workflowPublicId)).limit(1);
    expect(wf).toBeDefined();
  });

  it("records acknowledged_disabled_gates count in safeCounts and sets acknowledged_disabled_gates_truncated when three 48-char keys exceed 128 chars (L-27ax)", async () => {
    const adminCall = call(admin.principal);
    const created = await adminCall.admin.workflows.drafts.create({
      from: "blank",
      workflowKey: "inc27_l27ax_trunc",
      name: "Inc 27 Trunc",
    });
    const k1 = `a_${"1".repeat(46)}`; // 48 chars
    const k2 = `b_${"2".repeat(46)}`; // 48 chars
    const k3 = `c_${"3".repeat(46)}`; // 48 chars
    expect(k1).toHaveLength(48);
    expect(k2).toHaveLength(48);
    expect(k3).toHaveLength(48);

    const base = makeThreePhaseDraft({ disableMiddle: false, rewireBypass: true });
    const s0 = base.stages![0]!;
    const sEnd = base.stages![2]!;
    const mkDisabledGated = (key: string, statusKey: string) => ({
      ...base.stages![1]!,
      key,
      customerLabel: key,
      staffLabel: key,
      statusKeys: [statusKey],
      progression: "submit_lock" as const,
      completesOn: "manual" as const,
      acknowledgement: { policy: "none" as const },
      adminTasks: ["review_submission" as const],
      disabled: true,
    });
    const truncDef: WorkflowDraftDefinition = {
      ...base,
      states: [
        base.states[0]!,
        { key: "mid_one", label: "Mid 1", customerLabel: "Mid 1", kind: "active", tone: "warning" },
        { key: "mid_two", label: "Mid 2", customerLabel: "Mid 2", kind: "active", tone: "warning" },
        { key: "mid_three", label: "Mid 3", customerLabel: "Mid 3", kind: "active", tone: "warning" },
        base.states[2]!,
      ],
      transitions: [
        { from: "submitted", to: "completed", allowedBy: ["staff", "admin"], notifyCustomer: true, requiresNote: false },
        { from: "mid_one", to: "completed", allowedBy: ["staff", "admin"], notifyCustomer: true, requiresNote: false },
        { from: "mid_two", to: "completed", allowedBy: ["staff", "admin"], notifyCustomer: true, requiresNote: false },
        { from: "mid_three", to: "completed", allowedBy: ["staff", "admin"], notifyCustomer: true, requiresNote: false },
      ],
      stages: [s0, mkDisabledGated(k1, "mid_one"), mkDisabledGated(k2, "mid_two"), mkDisabledGated(k3, "mid_three"), sEnd],
    };

    const saved = await adminCall.admin.workflows.drafts.save({
      draftId: created.publicId,
      expectedVersion: created.rowVersion,
      name: "Inc 27 Trunc",
      definition: truncDef,
    });
    expect(saved.publishable).toBe(true);

    await adminCall.admin.workflows.drafts.publish({
      draftId: created.publicId,
      expectedVersion: saved.rowVersion,
      makeDefault: false,
      acknowledgedDisabledGates: [k1, k2, k3],
    });

    const publishEvent = [...h.audit.events].reverse().find(
      (e) => e.eventName === "workflow.changed" && e.action === "publish",
    );
    expect(publishEvent?.safeCounts?.acknowledged_disabled_gates).toBe(3);
    expect(publishEvent?.attributes?.acknowledged_disabled_gates).toBeUndefined();
    expect(publishEvent?.attributes?.acknowledged_disabled_gates_truncated).toBe(true);
  });

  it("treats broken targets and unavailable policies on disabled phases as warnings while still blocking enabled phases (N-27au)", async () => {
    const adminCall = call(admin.principal);
    // 1. Disabled phase with unavailable policy + invalid webhook target -> warnings only, publish succeeds
    const disabledDraftDef = makeThreePhaseDraft({ disableMiddle: true, middlePolicyAck: true, rewireBypass: true });
    disabledDraftDef.stages![1] = {
      ...disabledDraftDef.stages![1]!,
      stageActions: { webhookTargetKey: "subscription:01JD0000000000000000000099" },
    };

    // checkStageTargets directly: warning for disabled stage, throw for enabled stage
    const disabledStages = disabledDraftDef.stages as unknown as WorkflowStage[];
    const targetWarnings = await t.db.transaction((tx) => checkStageTargets(h.services, disabledStages, tx));
    expect(targetWarnings).toHaveLength(1);
    expect(targetWarnings[0]).toMatchObject({
      severity: "warning",
      code: "STAGE_WEBHOOK_TARGET_DISABLED_WARNING",
    });
    expect(targetWarnings[0]!.message).toContain("Fix before enabling this phase.");

    const enabledDraftDef = makeThreePhaseDraft({ disableMiddle: false, middlePolicyAck: true, rewireBypass: false });
    enabledDraftDef.stages![1] = {
      ...enabledDraftDef.stages![1]!,
      stageActions: { webhookTargetKey: "subscription:01JD0000000000000000000099" },
    };
    await expect(
      t.db.transaction((tx) => checkStageTargets(h.services, enabledDraftDef.stages as unknown as WorkflowStage[], tx)),
    ).rejects.toMatchObject({ code: "VALIDATION" });

    // End-to-end draft save + get + publish with disabled broken phase -> warnings, publishable=true, publish succeeds
    const d1 = await adminCall.admin.workflows.drafts.create({
      from: "blank",
      workflowKey: "inc27_n27au_wf",
      name: "Inc 27 N27au",
    });
    const s1 = await adminCall.admin.workflows.drafts.save({
      draftId: d1.publicId,
      expectedVersion: d1.rowVersion,
      name: "Inc 27 N27au",
      definition: disabledDraftDef,
    });
    expect(s1.publishable).toBe(true);
    expect(s1.issues.some((i) => i.severity === "warning" && i.code === "STAGE_WEBHOOK_TARGET_DISABLED_WARNING")).toBe(true);
    expect(s1.issues.some((i) => i.severity === "warning" && i.code === "STAGE_ACK_POLICY_DISABLED_WARNING")).toBe(true);

    const got1 = await adminCall.admin.workflows.drafts.get({ draftId: d1.publicId });
    expect(got1.publishable).toBe(true);
    expect(got1.issues.some((i) => i.severity === "warning" && i.code === "STAGE_ACK_POLICY_DISABLED_WARNING")).toBe(true);

    const v1 = await adminCall.admin.workflows.drafts.publish({
      draftId: d1.publicId,
      expectedVersion: s1.rowVersion,
      makeDefault: false,
      acknowledgedDisabledGates: ["review_step"],
    });
    expect(v1.versionNumber).toBe(1);

    // 2. Re-enabling the phase with an unavailable policy -> blocking error, publish refuses
    const d2 = await adminCall.admin.workflows.drafts.create({ from: "blank", workflowId: v1.workflowPublicId });
    const reenabledPolicyOnly = makeThreePhaseDraft({ disableMiddle: false, middlePolicyAck: true, rewireBypass: false });
    const s2 = await adminCall.admin.workflows.drafts.save({
      draftId: d2.publicId,
      expectedVersion: d2.rowVersion,
      name: "Inc 27 N27au",
      definition: reenabledPolicyOnly,
    });
    expect(s2.publishable).toBe(false);
    expect(s2.issues.some((i) => i.severity === "error" && i.code === "STAGE_ACK_POLICY_UNAVAILABLE")).toBe(true);
    await expect(
      adminCall.admin.workflows.drafts.publish({
        draftId: d2.publicId,
        expectedVersion: s2.rowVersion,
        makeDefault: false,
      }),
    ).rejects.toMatchObject({ cause: { code: "VALIDATION", reasonCode: "WORKFLOW_DRAFT_INVALID" } });
  });

  it("filters disabled phases out of automations catalogue options (N-27at)", async () => {
    const adminCall = call(admin.principal);
    const d1 = await adminCall.admin.workflows.drafts.create({
      from: "blank",
      workflowKey: "inc27_n27at_cat",
      name: "Inc 27 Cat",
    });
    const def = makeThreePhaseDraft({ disableMiddle: true, rewireBypass: true });
    const s1 = await adminCall.admin.workflows.drafts.save({
      draftId: d1.publicId,
      expectedVersion: d1.rowVersion,
      name: "Inc 27 Cat",
      definition: def,
    });
    await adminCall.admin.workflows.drafts.publish({
      draftId: d1.publicId,
      expectedVersion: s1.rowVersion,
      makeDefault: false,
    });
    const opts = await buildCataloguePickerOptions(h.deps, admin.principal);
    const keys = opts.stages.map((s) => s.value);
    expect(keys).toContain("intake");
    expect(keys).toContain("done_step");
    expect(keys).not.toContain("review_step");
  });

  it("refuses disabled gated phases in internal workflows.create and workflows.publish without acknowledgement (N-27aw, N-27bc)", async () => {
    const gatedDef = makeThreePhaseDraft({ disableMiddle: true, middlePayment: true, rewireBypass: true });
    await expect(
      mod.workflows.create(admin.principal, {
        workflowKey: "wf_n27aw_c",
        name: "Internal Gated",
        definition: gatedDef,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION", reasonCode: "STAGE_DISABLED_GATE_UNACKNOWLEDGED" });

    // Create a clean workflow first, then attempt internal workflows.publish() with a disabled gated phase
    const cleanDef = makeThreePhaseDraft({ disableMiddle: false, middlePayment: true, rewireBypass: false });
    const created = await mod.workflows.create(admin.principal, {
      workflowKey: "wf_n27bc_p",
      name: "Internal Publish Gated",
      definition: cleanDef,
    });
    await expect(
      mod.workflows.publish(admin.principal, {
        workflowId: created.publicId,
        expectedVersion: 1,
        name: "Internal Publish Gated",
        definition: gatedDef,
        makeDefault: false,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION", reasonCode: "STAGE_DISABLED_GATE_UNACKNOWLEDGED" });
  });

  it("propagates non-validation file-sync errors on disabled phases and converts validation errors to warnings while blocking enabled phases (LD-27-4, N-27bc)", async () => {
    const brokenSyncId = "01JD0000000000000000000099";
    const disabledSyncDraft = makeThreePhaseDraft({ disableMiddle: true, rewireBypass: true });
    (disabledSyncDraft.stages![1] as WorkflowStage).fileSync = {
      originals: brokenSyncId,
      conversionStaging: null,
      intakeDelivery: null,
    };

    // 1. Plain Error (non-domain / DB / programming error) MUST propagate, never turn into a warning
    const throwingStorage = {
      storageConnections: {
        validateStageFileSyncTargets: async () => {
          throw new Error("simulated database connection failure");
        },
      },
    } as unknown as Services;
    await expect(
      checkStageTargets(throwingStorage, disabledSyncDraft.stages as unknown as WorkflowStage[], {} as Tx),
    ).rejects.toThrow("simulated database connection failure");

    // 2. Domain VALIDATION error on disabled phase -> exactly one STAGE_FILE_SYNC_DISABLED_WARNING with safeMessage and original index
    const domainErrorStorage = {
      storageConnections: {
        validateStageFileSyncTargets: async () => {
          throw validation("STORAGE_FILE_SYNC_TARGET_INVALID", "Select an approved Microsoft 365 destination or Do not transfer.");
        },
      },
    } as unknown as Services;
    const disabledWarnings = await checkStageTargets(
      domainErrorStorage,
      disabledSyncDraft.stages as unknown as WorkflowStage[],
      {} as Tx,
    );
    expect(disabledWarnings).toHaveLength(1);
    expect(disabledWarnings[0]).toMatchObject({
      severity: "warning",
      code: "STAGE_FILE_SYNC_DISABLED_WARNING",
      path: "stages.1.fileSync",
      message: "Select an approved Microsoft 365 destination or Do not transfer. Fix before enabling this phase.",
    });

    // 3. End-to-end save + publish succeeds for disabled phase with broken fileSync target, while enabled phase throws
    const prevStorage = (h.services as unknown as { storageConnections?: unknown }).storageConnections;
    (h.services as unknown as { storageConnections?: unknown }).storageConnections = domainErrorStorage.storageConnections;
    try {
      const adminCall = call(admin.principal);
      const d1 = await adminCall.admin.workflows.drafts.create({
        from: "blank",
        workflowKey: "wf_ld27_4",
        name: "LD 27-4 Sync",
      });
      const s1 = await adminCall.admin.workflows.drafts.save({
        draftId: d1.publicId,
        expectedVersion: d1.rowVersion,
        name: "LD 27-4 Sync",
        definition: disabledSyncDraft,
      });
      expect(s1.publishable).toBe(true);
      expect(s1.issues.some((i) => i.severity === "warning" && i.code === "STAGE_FILE_SYNC_DISABLED_WARNING" && i.path === "stages.1.fileSync")).toBe(true);
      const v1 = await adminCall.admin.workflows.drafts.publish({
        draftId: d1.publicId,
        expectedVersion: s1.rowVersion,
        makeDefault: false,
      });
      expect(v1.versionNumber).toBe(1);

      const enabledSyncDraft = makeThreePhaseDraft({ disableMiddle: false, rewireBypass: false });
      (enabledSyncDraft.stages![1] as WorkflowStage).fileSync = {
        originals: brokenSyncId,
        conversionStaging: null,
        intakeDelivery: null,
      };
      await expect(
        checkStageTargets(domainErrorStorage, enabledSyncDraft.stages as unknown as WorkflowStage[], {} as Tx),
      ).rejects.toMatchObject({ code: "VALIDATION", reasonCode: "STORAGE_FILE_SYNC_TARGET_INVALID" });
    } finally {
      (h.services as unknown as { storageConnections?: unknown }).storageConnections = prevStorage;
    }
  });

  it("editorDisplayNameInTx fails closed to null on missing port or decrypt failure (no warning), and logs one sanitized warning via the real logger without userId when identity throws (N-27bf, N-27bg)", async () => {
    const capturedLines: { level: string; line: string }[] = [];
    const restoreSink = setLogSink({
      write(level, line) {
        capturedLines.push({ level, line });
      },
    });
    const realLogger: Logger = createLogger({
      logLevel: "info",
      serviceName: "readypackets-test",
      releaseRef: "test",
      deploymentProfile: "development",
    });

    try {
      // 1. Missing identity port -> null, 0 warnings
      const missingPortResult = await editorDisplayNameInTx({} as Services, t.db, 42, realLogger);
      expect(missingPortResult).toBeNull();
      expect(capturedLines).toHaveLength(0);

      // 2. Decrypt failure handled inside identity.users.displayNameInTx (returns null) -> null, 0 warnings
      const decryptNullServices = {
        identity: {
          users: {
            displayNameInTx: async () => null,
          },
        },
      } as unknown as Services;
      const decryptNullResult = await editorDisplayNameInTx(decryptNullServices, t.db, 42, realLogger);
      expect(decryptNullResult).toBeNull();
      expect(capturedLines).toHaveLength(0);

      // 3. Identity port throwing -> null + 1 real-logger warning with correlation_id from requestContext and NO userId/name/email/error text
      const throwingServices = {
        identity: {
          users: {
            displayNameInTx: async () => {
              throw new Error("DB error for Zeus Greene zeus@example.test");
            },
          },
        },
      } as unknown as Services;
      const ctx = newRequestContext("test");
      ctx.correlationId = "corr-n27bg-1";
      const thrownResult = await runWithRequestContext(ctx, () =>
        editorDisplayNameInTx(throwingServices, t.db, 42, realLogger),
      );
      expect(thrownResult).toBeNull();
      expect(capturedLines).toHaveLength(1);
      expect(capturedLines[0]!.level).toBe("warn");
      const parsed = JSON.parse(capturedLines[0]!.line) as Record<string, unknown>;
      expect(parsed.code).toBe("WORKFLOW_EDITOR_NAME_UNAVAILABLE");
      expect(parsed.correlation_id).toBe("corr-n27bg-1");
      expect("userId" in parsed).toBe(false);
      expect("user_id" in parsed).toBe(false);
      expect("correlationId" in parsed).toBe(false);
      expect(capturedLines[0]!.line).not.toContain("Zeus Greene");
      expect(capturedLines[0]!.line).not.toContain("zeus@example.test");
      expect(capturedLines[0]!.line).not.toContain("DB error");
    } finally {
      restoreSink();
    }
  });
});
