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
import { phaseName, type WorkflowStage } from "../../../shared/workflowStages.js";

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
 * Increment 27 static scan — full TypeScript AST tripwire for orders.statusKey writers, direct inserts,
 * insertOrderRowInTx callers, and raw SQL writes (N-27as, LD-27-15, N-27bh, LD-27-20, N-27bm).
 * Scope note: a guard call inside a dead branch (e.g. `if (false) assertStatusTargetOpen(...)`) stays out of scope.
 */
describe("Increment 27 static scan — AST orders.statusKey, insert & raw SQL tripwire (N-27as, LD-27-15, N-27bh, LD-27-20, N-27bm, N-27br, N-27bs, N-27bt)", () => {
  interface AllowlistEntry {
    file: string;
    fnName: string;
    reason: string;
  }

  interface NonImportAllowlistEntry extends AllowlistEntry {
    /** Exact normalized source text of the `.update(arg)` / `.insert(arg)` argument (N-27bs). */
    argText: string;
  }

  const NON_LITERAL_UPDATE_ALLOWLIST: readonly AllowlistEntry[] = [
    {
      file: "modules/orders/stageRuntime.ts",
      fnName: "recalcInTx",
      reason: "typed Partial<Pick<typeof orders.$inferInsert, 'progressPercent' | 'attention' | 'attentionSince'>> patch",
    },
  ];

  /** Non-import `.update(arg)` / `.insert(arg)` calls in server/, scripts/, portable/ (N-27bs: keyed on file#fnName#argText, exactly 1 match each). */
  const NON_IMPORT_TABLE_ALLOWLIST: readonly NonImportAllowlistEntry[] = [
    {
      file: "modules/platform/reencrypt.ts",
      fnName: "runBatch",
      argText: "target.table",
      reason: "generic key-rotation worker updating only the encrypted envelopeColumn on target.table",
    },
  ];

  const ALLOWED_RECALC_KEYS = new Set(["progressPercent", "attention", "attentionSince"]);
  const HASH_CIPHER_CTORS = new Set([
    "createHash",
    "createHmac",
    "createCipheriv",
    "createDecipheriv",
    "createSign",
    "createVerify",
    "QuickXorHash",
  ]);
  /** N-27bv: exact last-segment membership for hashing/cipher receiver names (prevents substring false negatives like shared/shard/shape/shadow). */
  const HASH_CIPHER_LAST_SEGMENTS = new Set([
    "hash",
    "hmac",
    "cipher",
    "decipher",
    "signer",
    "sha",
    "sha1",
    "sha256",
    "md5",
  ]);

  function isHashCipherIdentName(name: string): boolean {
    const parts = name
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
      .split(/[^A-Za-z0-9]+/)
      .filter(Boolean);
    if (parts.length === 0) return false;
    return HASH_CIPHER_LAST_SEGMENTS.has(parts[parts.length - 1]!.toLowerCase());
  }

  /** Collects all binding identifier names declared by a BindingName (Identifier, ObjectBindingPattern, ArrayBindingPattern). */
  function collectBindingNames(name: ts.BindingName, out: Set<string>): void {
    if (ts.isIdentifier(name)) {
      out.add(name.text);
    } else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
      for (const el of name.elements) {
        if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
      }
    }
  }

  /** N-27bw: collects all parameter, var/let/const, and nested function/class names declared directly inside `fnNode`. */
  function collectOwnFunctionDeclaredNames(fnNode: ts.FunctionLikeDeclaration): Set<string> {
    const names = new Set<string>();
    for (const param of fnNode.parameters) {
      collectBindingNames(param.name, names);
    }
    if (!fnNode.body) return names;
    function walkBody(node: ts.Node) {
      if (isFunctionLike(node)) {
        if (ts.isFunctionDeclaration(node) && node.name && ts.isIdentifier(node.name)) {
          names.add(node.name.text);
        }
        return;
      }
      if (ts.isClassDeclaration(node) && node.name && ts.isIdentifier(node.name)) {
        names.add(node.name.text);
        return;
      }
      if (ts.isVariableDeclaration(node)) {
        collectBindingNames(node.name, names);
      }
      ts.forEachChild(node, walkBody);
    }
    walkBody(fnNode.body);
    return names;
  }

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

  function nearestDeclaredFunctionName(fnStack: readonly ts.FunctionLikeDeclaration[]): string {
    for (let i = fnStack.length - 1; i >= 0; i -= 1) {
      const candidate = declaredFunctionName(fnStack[i]!);
      if (candidate) return candidate;
    }
    return "<top-level>";
  }

  /** Recursively unwraps parentheses, type assertions (`as`, `<T>`), `satisfies`, and non-null assertions (`!`). */
  function unwrapExpr(expr: ts.Expression): ts.Expression {
    let cur = expr;
    while (true) {
      if (ts.isParenthesizedExpression(cur)) cur = cur.expression;
      else if (ts.isAsExpression(cur)) cur = cur.expression;
      else if (ts.isSatisfiesExpression(cur)) cur = cur.expression;
      else if (ts.isTypeAssertionExpression(cur)) cur = cur.expression;
      else if (ts.isNonNullExpression(cur)) cur = cur.expression;
      else return cur;
    }
  }

  /** Returns the member name of `obj.name` or `obj["name"]` (or null). */
  function memberNameOf(expr: ts.Expression): string | null {
    if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
    if (
      ts.isElementAccessExpression(expr) &&
      (ts.isStringLiteral(expr.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(expr.argumentExpression))
    ) {
      return expr.argumentExpression.text;
    }
    return null;
  }

  /** Returns true if `expr` is a direct hashing/cipher constructor call (`createHash(...)`, `crypto.createHmac(...)`, `new QuickXorHash()`). */
  function isHashCipherCtorExpr(expr: ts.Expression): boolean {
    const u = unwrapExpr(expr);
    if (ts.isCallExpression(u) || ts.isNewExpression(u)) {
      const callee = unwrapExpr(u.expression);
      if (ts.isIdentifier(callee) && HASH_CIPHER_CTORS.has(callee.text)) return true;
      const member = memberNameOf(callee);
      if (member && HASH_CIPHER_CTORS.has(member)) return true;
    }
    return false;
  }

  /** Collects all direct named and namespace imports regardless of module specifier (N-27bx: default imports stay non_import / fail closed). */
  function collectImportBindings(sf: ts.SourceFile): {
    namedImports: Map<string, string>;
    namespaceImports: Set<string>;
    insertHelperAliases: Set<string>;
  } {
    const namedImports = new Map<string, string>();
    const namespaceImports = new Set<string>();
    const insertHelperAliases = new Set<string>(["insertOrderRowInTx"]);
    for (const stmt of sf.statements) {
      if (!ts.isImportDeclaration(stmt)) continue;
      const clause = stmt.importClause;
      if (!clause?.namedBindings) continue;
      if (ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          const importedName = el.propertyName ? el.propertyName.text : el.name.text;
          namedImports.set(el.name.text, importedName);
          if (importedName === "insertOrderRowInTx") {
            insertHelperAliases.add(el.name.text);
          }
        }
      } else if (ts.isNamespaceImport(clause.namedBindings)) {
        namespaceImports.add(clause.namedBindings.name.text);
      }
    }
    return { namedImports, namespaceImports, insertHelperAliases };
  }

  interface ScopeFrame {
    declaredNames: Set<string>;
    tableAliases: Map<string, "orders" | "other_import">;
    hashVars: Set<string>;
    helperAliases: Set<string>;
  }

  /**
   * Classifies a `.update(arg)`, `.insert(arg)`, or raw SQL interpolated table argument with N-27bw lexical shadowing:
   * - `"orders"`: resolves directly (or via an unshadowed `const X = <imported>` alias) to imported `orders` or `<ns>.orders`
   * - `"other_import"`: resolves directly (or via an unshadowed `const X = <imported>` alias) to a DIFFERENT named import or `<ns>.<other>`
   * - `"non_import"`: local variable, parameter, shadowed identifier, default import (N-27bx), call expression, or unknown expression (fail closed!)
   */
  function classifyTableArg(
    arg: ts.Expression,
    bindings: { namedImports: Map<string, string>; namespaceImports: Set<string> },
    scopes: readonly ScopeFrame[],
  ): "orders" | "other_import" | "non_import" {
    const unwrapped = unwrapExpr(arg);
    if (ts.isIdentifier(unwrapped)) {
      const name = unwrapped.text;
      for (let i = scopes.length - 1; i >= 0; i -= 1) {
        const frame = scopes[i]!;
        const aliased = frame.tableAliases.get(name);
        if (aliased !== undefined) return aliased;
        if (frame.declaredNames.has(name)) return "non_import";
      }
      const imported = bindings.namedImports.get(name);
      if (imported === "orders") return "orders";
      if (imported !== undefined) return "other_import";
      return "non_import";
    }
    if (ts.isPropertyAccessExpression(unwrapped) && ts.isIdentifier(unwrapped.expression)) {
      const nsName = unwrapped.expression.text;
      for (let i = scopes.length - 1; i >= 0; i -= 1) {
        if (scopes[i]!.declaredNames.has(nsName)) return "non_import";
      }
      if (bindings.namespaceImports.has(nsName)) {
        return unwrapped.name.text === "orders" ? "orders" : "other_import";
      }
    }
    return "non_import";
  }

  /** N-27bw: resolves whether identifier `name` refers to an unshadowed local hashing/cipher variable. */
  function isActiveHashVar(name: string, scopes: readonly ScopeFrame[]): boolean {
    for (let i = scopes.length - 1; i >= 0; i -= 1) {
      const frame = scopes[i]!;
      if (frame.hashVars.has(name)) return true;
      if (frame.declaredNames.has(name)) return false;
    }
    return false;
  }

  /**
   * N-27br + N-27bv + N-27bw inverted receiver rule: returns true ONLY when the receiver of `.update(...)` / `.insert(...)`
   * is a known hashing/cipher shape:
   * - a call/new to createHash/createHmac/createCipheriv/createDecipheriv/createSign/createVerify/QuickXorHash,
   * - a chained `.update(...)` on one,
   * - an identifier (or member property name) whose LAST camelCase segment is in HASH_CIPHER_LAST_SEGMENTS (N-27bv), or
   * - an unshadowed local variable whose declaration initializer is one of those constructors (N-27bw).
   */
  function isKnownHashingOrCipherReceiver(
    expr: ts.Expression,
    scopes: readonly ScopeFrame[],
  ): boolean {
    const u = unwrapExpr(expr);
    if (isHashCipherCtorExpr(u)) return true;
    if (ts.isCallExpression(u) && memberNameOf(u.expression) === "update") {
      if (ts.isPropertyAccessExpression(u.expression) || ts.isElementAccessExpression(u.expression)) {
        return isKnownHashingOrCipherReceiver(u.expression.expression, scopes);
      }
    }
    if (ts.isIdentifier(u)) {
      if (isActiveHashVar(u.text, scopes)) return true;
      if (isHashCipherIdentName(u.text)) return true;
    }
    if (ts.isPropertyAccessExpression(u) && isHashCipherIdentName(u.name.text)) {
      return true;
    }
    return false;
  }

  /**
   * LD-27-20 (c) / N-27bm / N-27bt: verifies that an allowlisted `.set(id)` argument in `fnNode` is an Identifier
   * declared in `fnNode` with annotation `Partial<Pick<typeof orders.$inferInsert, "progressPercent" | "attention" | "attentionSince">>`
   * initialized to `{}`, and that EVERY value reference to `idName` inside `fnNode` is strictly one of:
   * 1. its own VariableDeclaration name,
   * 2. `patch.<one of the three keys> = ...` as the direct LHS of a simple `=` assignment,
   * 3. `Object.keys(patch)`, or
   * 4. `.set(patch)` (the exact allowlisted `setCall`).
   * Any cast, alias, element access, spread, return, or other call fails closed.
   */
  function verifyTypedPatchInFunction(fnNode: ts.Node, idName: string, setCall: ts.CallExpression): boolean {
    let hasExactTypedDecl = false;
    let disallowedReference = false;

    function extractAllowedPickKeys(typeNode: ts.TypeNode | undefined): Set<string> | null {
      if (!typeNode || !ts.isTypeReferenceNode(typeNode)) return null;
      if (!ts.isIdentifier(typeNode.typeName) || typeNode.typeName.text !== "Partial") return null;
      const inner = typeNode.typeArguments?.[0];
      if (!inner || !ts.isTypeReferenceNode(inner) || !ts.isIdentifier(inner.typeName) || inner.typeName.text !== "Pick") {
        return null;
      }
      const keysNode = inner.typeArguments?.[1];
      if (!keysNode) return null;
      const keys = new Set<string>();
      const collect = (t: ts.TypeNode): boolean => {
        if (ts.isUnionTypeNode(t)) return t.types.every(collect);
        if (ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal)) {
          keys.add(t.literal.text);
          return true;
        }
        return false;
      };
      return collect(keysNode) ? keys : null;
    }

    function isAllowedPatchIdentifierRef(id: ts.Identifier): boolean {
      const parent = id.parent;
      if (!parent) return false;
      // Non-value positions (property names on other objects, type references, parameter/property labels)
      if (ts.isPropertyAccessExpression(parent) && parent.name === id) return true;
      if (ts.isPropertyAssignment(parent) && parent.name === id) return true;
      if (ts.isTypeReferenceNode(parent) && parent.typeName === id) return true;

      // 1. Its own declaration: `const patch: Partial<Pick<...>> = {}`
      if (ts.isVariableDeclaration(parent) && parent.name === id) {
        const keys = extractAllowedPickKeys(parent.type);
        if (
          keys &&
          keys.size === ALLOWED_RECALC_KEYS.size &&
          [...ALLOWED_RECALC_KEYS].every((k) => keys.has(k)) &&
          parent.initializer &&
          ts.isObjectLiteralExpression(parent.initializer) &&
          parent.initializer.properties.length === 0
        ) {
          hasExactTypedDecl = true;
          return true;
        }
        return false;
      }

      // 2. `patch.<allowedKey> = ...` (direct LHS of `=`, no casts/parentheses/element access)
      if (
        ts.isPropertyAccessExpression(parent) &&
        parent.expression === id &&
        ALLOWED_RECALC_KEYS.has(parent.name.text) &&
        parent.parent &&
        ts.isBinaryExpression(parent.parent) &&
        parent.parent.left === parent &&
        parent.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
      ) {
        return true;
      }

      // 3. `Object.keys(patch)`
      if (
        ts.isCallExpression(parent) &&
        parent.arguments.length === 1 &&
        parent.arguments[0] === id &&
        ts.isPropertyAccessExpression(parent.expression) &&
        ts.isIdentifier(parent.expression.expression) &&
        parent.expression.expression.text === "Object" &&
        parent.expression.name.text === "keys"
      ) {
        return true;
      }

      // 4. `.set(patch)` (exact allowlisted setCall, direct unwrapped identifier)
      if (parent === setCall && setCall.arguments.length === 1 && setCall.arguments[0] === id) {
        return true;
      }

      return false;
    }

    function visit(node: ts.Node) {
      if (disallowedReference) return;

      if (ts.isIdentifier(node) && node.text === idName) {
        if (!isAllowedPatchIdentifierRef(node)) {
          disallowedReference = true;
          return;
        }
      }

      ts.forEachChild(node, visit);
    }

    visit(fnNode);
    return hasExactTypedDecl && !disallowedReference;
  }

  /** Returns true iff `fnNode` contains a real CallExpression to `calleeName` before `beforeOffset` (not inside nested functions). */
  function hasCallBefore(sf: ts.SourceFile, fnNode: ts.Node, calleeName: string, beforeOffset: number): boolean {
    let found = false;
    function visit(node: ts.Node) {
      if (found) return;
      if (node !== fnNode && isFunctionLike(node)) return;
      if (ts.isCallExpression(node) && node.getStart(sf) < beforeOffset) {
        const expr = node.expression;
        if (
          (ts.isIdentifier(expr) && expr.text === calleeName) ||
          (memberNameOf(expr) === calleeName)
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

  /** N-27br: matches literal SQL writes to `orders` with optional schema prefix (`app.orders`, `` `app`.`orders` ``). */
  const RAW_SQL_ORDERS_WRITE_RE =
    /\b(?:UPDATE\s+(?:[`"]?[A-Za-z_][A-Za-z0-9_]*[`"]?\.)?[`"]?orders[`"]?(?:\s|$)|INSERT\s+(?:IGNORE\s+)?INTO\s+(?:[`"]?[A-Za-z_][A-Za-z0-9_]*[`"]?\.)?[`"]?orders[`"]?(?:\s|\(|$))/i;
  /** N-27br: matches static template text ending in `UPDATE ` or `INSERT [IGNORE] INTO ` immediately before a span `${expr}`. */
  const RAW_SQL_SPAN_PREFIX_RE = /\b(?:UPDATE|INSERT\s+(?:IGNORE\s+)?INTO)\s*$/i;

  function scanSourceAst(
    src: string,
    rel: string,
    opts?: {
      nonLiteralAllowlist?: readonly AllowlistEntry[];
      nonImportTableAllowlist?: readonly NonImportAllowlistEntry[];
    },
  ): {
    updateHits: { file: string; fnName: string; line: number }[];
    unguardedUpdates: { file: string; fnName: string; line: number }[];
    directInsertHits: { file: string; fnName: string; line: number }[];
    helperInsertHits: { file: string; fnName: string; line: number }[];
    unguardedHelperInserts: { file: string; fnName: string; line: number }[];
    rawSqlHits: { file: string; fnName: string; line: number }[];
    matchedNonLiteralAllowlist: Set<string>;
    matchedNonImportAllowlistCounts: Map<string, number>;
  } {
    const nonLiteralAllowlist = opts?.nonLiteralAllowlist ?? NON_LITERAL_UPDATE_ALLOWLIST;
    const nonImportTableAllowlist = opts?.nonImportTableAllowlist ?? NON_IMPORT_TABLE_ALLOWLIST;
    const scriptKind = /\.(?:m|c)?js$/i.test(rel) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true, scriptKind);
    const bindings = collectImportBindings(sf);

    const updateHits: { file: string; fnName: string; line: number }[] = [];
    const unguardedUpdates: { file: string; fnName: string; line: number }[] = [];
    const directInsertHits: { file: string; fnName: string; line: number }[] = [];
    const helperInsertHits: { file: string; fnName: string; line: number }[] = [];
    const unguardedHelperInserts: { file: string; fnName: string; line: number }[] = [];
    const rawSqlHits: { file: string; fnName: string; line: number }[] = [];
    const matchedNonLiteralAllowlist = new Set<string>();
    const matchedNonImportAllowlistCounts = new Map<string, number>();

    // Track scoped declarations/shadowing (N-27bw), const table aliases (N-27bs), local hashing vars (N-27br),
    // and local `insertOrderRowInTx` aliases (`const go = insertOrderRowInTx`).
    const fnStack: ts.FunctionLikeDeclaration[] = [];
    const scopes: ScopeFrame[] = [
      {
        declaredNames: new Set(),
        tableAliases: new Map(),
        hashVars: new Set(),
        helperAliases: new Set(bindings.insertHelperAliases),
      },
    ];

    function mergedHelperAliases(): Set<string> {
      const merged = new Set<string>();
      for (const scope of scopes) {
        for (const k of scope.helperAliases) merged.add(k);
      }
      return merged;
    }

    function recordNonImportAllowlistMatch(key: string) {
      matchedNonImportAllowlistCounts.set(key, (matchedNonImportAllowlistCounts.get(key) ?? 0) + 1);
    }

    function visit(node: ts.Node) {
      const pushed = isFunctionLike(node);
      if (pushed) {
        fnStack.push(node);
        scopes.push({
          declaredNames: collectOwnFunctionDeclaredNames(node),
          tableAliases: new Map(),
          hashVars: new Set(),
          helperAliases: new Set(),
        });
      }

      // Collect module/function-level const aliases for imported tables (N-27bs), hashing constructors (N-27br),
      // and local aliases of `insertOrderRowInTx`.
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const currentScope = scopes[scopes.length - 1]!;
        const isConst =
          ts.isVariableDeclarationList(node.parent) &&
          (node.parent.flags & ts.NodeFlags.Const) !== 0;
        const init = unwrapExpr(node.initializer);
        if (isConst) {
          const tableKind = classifyTableArg(init, bindings, scopes);
          if (tableKind === "orders" || tableKind === "other_import") {
            currentScope.tableAliases.set(node.name.text, tableKind);
          }
        }
        if (isHashCipherCtorExpr(init)) {
          currentScope.hashVars.add(node.name.text);
        }
        const currentHelperAliases = mergedHelperAliases();
        if (
          (ts.isIdentifier(init) && currentHelperAliases.has(init.text)) ||
          memberNameOf(init) === "insertOrderRowInTx"
        ) {
          currentScope.helperAliases.add(node.name.text);
        }
      }

      // 8. Raw SQL writes to `orders` in string literals, template literals, and tagged-template expressions (N-27br)
      if (ts.isNoSubstitutionTemplateLiteral(node) || ts.isStringLiteral(node)) {
        if (RAW_SQL_ORDERS_WRITE_RE.test(node.text)) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          rawSqlHits.push({ file: rel, fnName: nearestDeclaredFunctionName(fnStack), line });
        }
      } else if (ts.isTemplateExpression(node)) {
        const staticText = [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join(" ");
        let matched = RAW_SQL_ORDERS_WRITE_RE.test(staticText);
        if (!matched) {
          for (let i = 0; i < node.templateSpans.length; i += 1) {
            const beforeText = i === 0 ? node.head.text : node.templateSpans[i - 1]!.literal.text;
            if (RAW_SQL_SPAN_PREFIX_RE.test(beforeText)) {
              const spanKind = classifyTableArg(node.templateSpans[i]!.expression, bindings, scopes);
              if (spanKind === "orders" || spanKind === "non_import") {
                matched = true;
                break;
              }
            }
          }
        }
        if (matched) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          rawSqlHits.push({ file: rel, fnName: nearestDeclaredFunctionName(fnStack), line });
        }
      }

      if (ts.isCallExpression(node)) {
        const calleeMember = memberNameOf(node.expression);

        // 1–6. `.update(table)` (both dot and element-access callee) — N-27br + N-27bv + N-27bw inverted receiver rule
        if (calleeMember === "update" && node.arguments.length === 1) {
          const tableArg = node.arguments[0]!;
          const tableKind = classifyTableArg(tableArg, bindings, scopes);
          const receiverExpr =
            ts.isPropertyAccessExpression(node.expression) || ts.isElementAccessExpression(node.expression)
              ? node.expression.expression
              : null;
          const isHashOrCipher = receiverExpr ? isKnownHashingOrCipherReceiver(receiverExpr, scopes) : false;
          const relevant = tableKind === "orders" || (tableKind === "non_import" && !isHashOrCipher);
          if (relevant) {
            const fnName = nearestDeclaredFunctionName(fnStack);
            const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
            const innermostFn = fnStack[fnStack.length - 1];

            if (tableKind === "non_import") {
              const argText = tableArg.getText(sf).trim();
              const allow = nonImportTableAllowlist.find(
                (e) => e.file === rel && e.fnName === fnName && e.argText === argText,
              );
              if (allow) {
                recordNonImportAllowlistMatch(`${allow.file}#${allow.fnName}#${allow.argText}`);
              } else {
                updateHits.push({ file: rel, fnName, line });
                const guarded = innermostFn ? hasCallBefore(sf, innermostFn, "assertStatusTargetOpen", node.getStart(sf)) : false;
                if (!guarded) unguardedUpdates.push({ file: rel, fnName, line });
              }
            } else {
              // tableKind === "orders": check whether this `.update(orders)` is the direct receiver of `.set(arg)` / `["set"](arg)`
              const parent = node.parent;
              const isDirectSetReceiver =
                (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
                parent.expression === node &&
                memberNameOf(parent) === "set" &&
                ts.isCallExpression(parent.parent) &&
                parent.parent.expression === parent &&
                parent.parent.arguments.length >= 1;

              if (!isDirectSetReceiver) {
                // Detached chain (`const q = tx.update(orders); q.set(...)`) -> fail closed as a statusKey writer
                updateHits.push({ file: rel, fnName, line });
                const guarded = innermostFn ? hasCallBefore(sf, innermostFn, "assertStatusTargetOpen", node.getStart(sf)) : false;
                if (!guarded) unguardedUpdates.push({ file: rel, fnName, line });
              } else {
                const setCall = parent.parent as ts.CallExpression;
                const setArg = setCall.arguments[0]!;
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

                if (!isPlainNonStatusLiteral && !writesStatusKey) {
                  const allowEntry = nonLiteralAllowlist.find((e) => e.file === rel && e.fnName === fnName);
                  const unwrappedSetArg = unwrapExpr(setArg);
                  if (
                    allowEntry &&
                    innermostFn &&
                    ts.isIdentifier(unwrappedSetArg) &&
                    verifyTypedPatchInFunction(innermostFn, unwrappedSetArg.text, setCall)
                  ) {
                    matchedNonLiteralAllowlist.add(`${allowEntry.file}#${allowEntry.fnName}`);
                  } else {
                    writesStatusKey = true;
                  }
                }

                if (writesStatusKey) {
                  updateHits.push({ file: rel, fnName, line });
                  const guarded = innermostFn ? hasCallBefore(sf, innermostFn, "assertStatusTargetOpen", node.getStart(sf)) : false;
                  if (!guarded) unguardedUpdates.push({ file: rel, fnName, line });
                }
              }
            }
          }
        }

        // 7a. `.insert(table)` (both dot and element-access callee) — N-27br + N-27bv + N-27bw inverted receiver rule
        if (calleeMember === "insert" && node.arguments.length === 1) {
          const tableArg = node.arguments[0]!;
          const tableKind = classifyTableArg(tableArg, bindings, scopes);
          const receiverExpr =
            ts.isPropertyAccessExpression(node.expression) || ts.isElementAccessExpression(node.expression)
              ? node.expression.expression
              : null;
          const isHashOrCipher = receiverExpr ? isKnownHashingOrCipherReceiver(receiverExpr, scopes) : false;
          const relevant = tableKind === "orders" || (tableKind === "non_import" && !isHashOrCipher);
          if (relevant) {
            const fnName = nearestDeclaredFunctionName(fnStack);
            const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
            if (tableKind === "non_import") {
              const argText = tableArg.getText(sf).trim();
              const allow = nonImportTableAllowlist.find(
                (e) => e.file === rel && e.fnName === fnName && e.argText === argText,
              );
              if (allow) {
                recordNonImportAllowlistMatch(`${allow.file}#${allow.fnName}#${allow.argText}`);
              } else {
                directInsertHits.push({ file: rel, fnName, line });
              }
            } else {
              directInsertHits.push({ file: rel, fnName, line });
            }
          }
        }

        // 7b. `insertOrderRowInTx(...)` — bare identifier, aliased import, local alias, or property/element access
        if (rel !== "modules/orders/orderInsert.ts") {
          const helperAliases = mergedHelperAliases();
          const isHelperCall =
            (ts.isIdentifier(node.expression) && helperAliases.has(node.expression.text)) ||
            calleeMember === "insertOrderRowInTx";
          if (isHelperCall) {
            const fnName = nearestDeclaredFunctionName(fnStack);
            const pos = node.getStart(sf);
            const line = sf.getLineAndCharacterOfPosition(pos).line + 1;
            helperInsertHits.push({ file: rel, fnName, line });
            const enclosing = fnStack[fnStack.length - 1];
            const guardedByInitial = enclosing ? hasCallBefore(sf, enclosing, "initialState", pos) : false;
            const guardedByAssert = enclosing ? hasCallBefore(sf, enclosing, "assertStatusTargetOpen", pos) : false;
            if (!guardedByInitial && !guardedByAssert) {
              unguardedHelperInserts.push({ file: rel, fnName, line });
            }
          }
        }
      }

      ts.forEachChild(node, visit);
      if (pushed) {
        fnStack.pop();
        scopes.pop();
      }
    }

    visit(sf);
    return {
      updateHits,
      unguardedUpdates,
      directInsertHits,
      helperInsertHits,
      unguardedHelperInserts,
      rawSqlHits,
      matchedNonLiteralAllowlist,
      matchedNonImportAllowlistCounts,
    };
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

  it("enforces fail-closed AST detection across all LD-27-20 / N-27bm fixtures (items 1–8 + allowlist + guards)", () => {
    const noAllow = { nonLiteralAllowlist: [], nonImportTableAllowlist: [] };

    // 1. `orders` imported from any specifier, including barrel `../../db/schema/index.js` and `../orders/index.js`
    const barrelNeg = `
      import { orders } from "../../db/schema/index.js";
      async function f(tx: any, toStatus: string) {
        await tx.update(orders).set({ statusKey: toStatus }).where(1);
      }
    `;
    expect(scanSourceAst(barrelNeg, "barrel.ts", noAllow).unguardedUpdates).toHaveLength(1);
    const reexportNeg = `
      import { orders } from "../orders/index.js";
      async function f(tx: any, toStatus: string) {
        await tx.update(orders).set({ statusKey: toStatus }).where(1);
      }
    `;
    expect(scanSourceAst(reexportNeg, "reexport.ts", noAllow).unguardedUpdates).toHaveLength(1);
    const barrelPos = barrelNeg.replace("await tx.update", "assertStatusTargetOpen(b, toStatus); await tx.update");
    expect(scanSourceAst(barrelPos, "barrel.ts", noAllow).updateHits).toHaveLength(1);
    expect(scanSourceAst(barrelPos, "barrel.ts", noAllow).unguardedUpdates).toEqual([]);

    // 2. Detached chain: `const q = tx.update(orders); q.set({ statusKey })`
    const detachedNeg = `
      import { orders } from "./schema.js";
      async function f(tx: any, toStatus: string) {
        const q = tx.update(orders);
        await q.set({ statusKey: toStatus });
      }
    `;
    expect(scanSourceAst(detachedNeg, "detached.ts", noAllow).unguardedUpdates).toHaveLength(1);
    const detachedPos = detachedNeg.replace("const q =", "assertStatusTargetOpen(b, toStatus); const q =");
    expect(scanSourceAst(detachedPos, "detached.ts", noAllow).updateHits).toHaveLength(1);
    expect(scanSourceAst(detachedPos, "detached.ts", noAllow).unguardedUpdates).toEqual([]);

    // 3. Wrapped table: `tx.update(orders as any)` and `tx.update((orders))`
    const wrappedNeg = `
      import { orders } from "./schema.js";
      async function f1(tx: any, toStatus: string) {
        await tx.update(orders as any).set({ statusKey: toStatus });
      }
      async function f2(tx: any, toStatus: string) {
        await tx.update((orders)).set({ statusKey: toStatus });
      }
    `;
    expect(scanSourceAst(wrappedNeg, "wrapped.ts", noAllow).unguardedUpdates).toHaveLength(2);
    const wrappedPos = wrappedNeg
      .replace("await tx.update(orders as any)", "assertStatusTargetOpen(b, toStatus); await tx.update(orders as any)")
      .replace("await tx.update((orders))", "assertStatusTargetOpen(b, toStatus); await tx.update((orders))");
    expect(scanSourceAst(wrappedPos, "wrapped.ts", noAllow).updateHits).toHaveLength(2);
    expect(scanSourceAst(wrappedPos, "wrapped.ts", noAllow).unguardedUpdates).toEqual([]);

    // 4. Local alias: `const t = orders; tx.update(t)`
    const localAliasNeg = `
      import { orders } from "./schema.js";
      async function f(tx: any, toStatus: string) {
        const t = orders;
        await tx.update(t).set({ statusKey: toStatus });
      }
    `;
    expect(scanSourceAst(localAliasNeg, "localAlias.ts", noAllow).unguardedUpdates).toHaveLength(1);
    const localAliasPos = localAliasNeg.replace("await tx.update", "assertStatusTargetOpen(b, toStatus); await tx.update");
    expect(scanSourceAst(localAliasPos, "localAlias.ts", noAllow).updateHits).toHaveLength(1);
    expect(scanSourceAst(localAliasPos, "localAlias.ts", noAllow).unguardedUpdates).toEqual([]);

    // 5. Table passed as parameter: `function f(tx, table) { tx.update(table).set({ statusKey }) }`
    const paramTableNeg = `
      async function f(tx: any, table: any, toStatus: string) {
        await tx.update(table).set({ statusKey: toStatus });
      }
    `;
    expect(scanSourceAst(paramTableNeg, "paramTable.ts", noAllow).unguardedUpdates).toHaveLength(1);
    const paramTablePos = paramTableNeg.replace("await tx.update", "assertStatusTargetOpen(b, toStatus); await tx.update");
    expect(scanSourceAst(paramTablePos, "paramTable.ts", noAllow).updateHits).toHaveLength(1);
    expect(scanSourceAst(paramTablePos, "paramTable.ts", noAllow).unguardedUpdates).toEqual([]);

    // 6. Element-access callee: `tx["update"](orders)`
    const elemCalleeNeg = `
      import { orders } from "./schema.js";
      async function f(tx: any, toStatus: string) {
        await tx["update"](orders).set({ statusKey: toStatus });
      }
    `;
    expect(scanSourceAst(elemCalleeNeg, "elem.ts", noAllow).unguardedUpdates).toHaveLength(1);
    const elemCalleePos = elemCalleeNeg.replace("await tx", "assertStatusTargetOpen(b, toStatus); await tx");
    expect(scanSourceAst(elemCalleePos, "elem.ts", noAllow).updateHits).toHaveLength(1);
    expect(scanSourceAst(elemCalleePos, "elem.ts", noAllow).unguardedUpdates).toEqual([]);

    // 7. Insert shapes (all 6 shapes for `.insert(...)` + aliased / property-access `insertOrderRowInTx`)
    const insertSixNeg = `
      import { orders } from "../../db/schema/index.js";
      import { orders as o2 } from "./schema.js";
      async function ins1(tx: any) { await tx.insert(orders).values({}); }
      async function ins2(tx: any) { const q = tx.insert(orders); await q.values({}); }
      async function ins3(tx: any) { await tx.insert(o2 as any).values({}); await tx.insert((o2)).values({}); }
      async function ins4(tx: any) { const t = orders; await tx.insert(t).values({}); }
      async function ins5(tx: any, table: any) { await tx.insert(table).values({}); }
      async function ins6(tx: any) { await tx["insert"](orders).values({}); }
    `;
    expect(scanSourceAst(insertSixNeg, "ins6.ts", noAllow).directInsertHits).toHaveLength(7);

    const helperAliasNeg = `
      import { insertOrderRowInTx as insOrder } from "./orderInsert.js";
      async function viaAlias(tx: any) { await insOrder(tx, {}); }
      async function viaProp(tx: any, helpers: any) { await helpers.insertOrderRowInTx(tx, {}); }
    `;
    const helperAliasRes = scanSourceAst(helperAliasNeg, "helperAlias.ts", noAllow);
    expect(helperAliasRes.helperInsertHits).toHaveLength(2);
    expect(helperAliasRes.unguardedHelperInserts).toHaveLength(2);

    // Local alias of `insertOrderRowInTx` (`const go = insertOrderRowInTx; go(...)`)
    const helperLocalAliasNeg = `
      import { insertOrderRowInTx } from "./orderInsert.js";
      async function localAlias(tx: any, deps: any, input: any) {
        const go = insertOrderRowInTx;
        await go(tx, deps, input);
      }
    `;
    const helperLocalAliasRes = scanSourceAst(helperLocalAliasNeg, "helperLocalAlias.ts", noAllow);
    expect(helperLocalAliasRes.helperInsertHits).toHaveLength(1);
    expect(helperLocalAliasRes.unguardedHelperInserts).toHaveLength(1);

    // 8. Raw SQL template literals, interpolated tagged templates, and schema-qualified writes (N-27br)
    const rawSqlNeg = `
      import { orders } from "./schema.js";
      import { users } from "../identity/schema.js";
      async function raw1(db: any, s: string) { await db.execute(\`UPDATE orders SET status_key = \${s}\`); }
      async function raw2(db: any) { await db.execute(\`INSERT INTO orders (status_key) VALUES ('x')\`); }
      async function raw3(db: any, sql: any, s: string) { await db.execute(sql\`update \${orders} set \${orders.statusKey} = \${s}\`); }
      async function raw4(db: any, s: string) { await db.execute(\`UPDATE app.orders SET status_key = \${s}\`); }
      async function raw5(db: any) { await db.execute(\`INSERT IGNORE INTO app.orders (status_key) VALUES ('x')\`); }
      async function rawOtherTable(db: any, sql: any, n: string) { await db.execute(sql\`update \${users} set name = \${n}\`); }
    `;
    expect(scanSourceAst(rawSqlNeg, "raw.ts", noAllow).rawSqlHits).toHaveLength(5);

    // N-27br inverted receiver rule: arbitrary receiver (`runner.update(table)`) is flagged; local hash ctor var (`const h = createHash(...)`) is excluded
    const invertedReceiverNeg = `
      import { createHash } from "node:crypto";
      function f(runner: any, table: any, statusKey: string) {
        const q = runner.update(table);
        q.set({ statusKey });
      }
      function okHash(chunk: Buffer) {
        const h = createHash("sha256");
        h.update(chunk);
        return h.digest("hex");
      }
    `;
    const invertedReceiverRes = scanSourceAst(invertedReceiverNeg, "receiver.ts", noAllow);
    expect(invertedReceiverRes.updateHits).toHaveLength(1);
    expect(invertedReceiverRes.unguardedUpdates).toHaveLength(1);

    // N-27bs: const alias of another imported table needs no allowlist entry; non-import allowlist requires exact argText match
    const constAliasOtherOk = `
      import { policyEnforcementPreferences } from "./policyEnforcementSchema.js";
      const preference = policyEnforcementPreferences;
      async function setConfig(tx: any, row: any) { await tx.insert(preference).values(row); }
    `;
    expect(scanSourceAst(constAliasOtherOk, "otherAlias.ts", noAllow).directInsertHits).toEqual([]);

    // Additional N-27bh shapes: sibling, patch-outside-tx, spread, parameter, comment-only guard
    const extraShapesNeg = `
      import { orders } from "./schema.js";
      async function guarded(tx: any, b: any, s: string) {
        assertStatusTargetOpen(b, s);
        await tx.update(orders).set({ statusKey: s });
      }
      async function sibling(tx: any, s: string) { await tx.update(orders).set({ statusKey: s }); }
      async function patchTx(db: any, s: string) {
        const patch = { statusKey: s };
        await db.transaction(async (tx: any) => { await tx.update(orders).set(patch); });
      }
      async function spreadFn(tx: any, extra: any) { await tx.update(orders).set({ ...extra }); }
      async function paramSet(tx: any, patchParam: any) { await tx.update(orders).set(patchParam); }
      async function commentOnly(tx: any, s: string) {
        // assertStatusTargetOpen(b, s);
        await tx.update(orders).set({ statusKey: s });
      }
    `;
    expect(scanSourceAst(extraShapesNeg, "extra.ts", noAllow).unguardedUpdates).toHaveLength(5);

    // Allowlist verification (N-27bm / N-27bt): exact Partial<Pick<..., "progressPercent" | "attention" | "attentionSince">> allowed;
    // widened type, Object.assign, cast `(patch as any).statusKey = s`, and alias `const p2: any = patch` all fail closed
    const allowlistOk = `
      import { orders } from "./schema.js";
      async function recalcInTx(tx: any) {
        const patch: Partial<Pick<typeof orders.$inferInsert, "progressPercent" | "attention" | "attentionSince">> = {};
        patch.progressPercent = 50;
        if (Object.keys(patch).length) await tx.update(orders).set(patch);
      }
    `;
    const okRes = scanSourceAst(allowlistOk, "modules/orders/stageRuntime.ts");
    expect(okRes.unguardedUpdates).toEqual([]);
    expect(okRes.matchedNonLiteralAllowlist.has("modules/orders/stageRuntime.ts#recalcInTx")).toBe(true);

    const allowlistWidened = `
      import { orders } from "./schema.js";
      async function recalcInTx(tx: any) {
        const patch: Partial<typeof orders.$inferInsert> = {};
        patch.statusKey = "completed";
        if (Object.keys(patch).length) await tx.update(orders).set(patch);
      }
    `;
    expect(scanSourceAst(allowlistWidened, "modules/orders/stageRuntime.ts").unguardedUpdates).toHaveLength(1);

    const allowlistEscaped = `
      import { orders } from "./schema.js";
      async function recalcInTx(tx: any) {
        const patch: Partial<Pick<typeof orders.$inferInsert, "progressPercent" | "attention" | "attentionSince">> = {};
        Object.assign(patch, { statusKey: "completed" });
        await tx.update(orders).set(patch);
      }
    `;
    expect(scanSourceAst(allowlistEscaped, "modules/orders/stageRuntime.ts").unguardedUpdates).toHaveLength(1);

    const allowlistCastMutated = `
      import { orders } from "./schema.js";
      async function recalcInTx(tx: any, s: string) {
        const patch: Partial<Pick<typeof orders.$inferInsert, "progressPercent" | "attention" | "attentionSince">> = {};
        (patch as any).statusKey = s;
        await tx.update(orders).set(patch);
      }
    `;
    expect(scanSourceAst(allowlistCastMutated, "modules/orders/stageRuntime.ts").unguardedUpdates).toHaveLength(1);

    const allowlistAliased = `
      import { orders } from "./schema.js";
      async function recalcInTx(tx: any, s: string) {
        const patch: Partial<Pick<typeof orders.$inferInsert, "progressPercent" | "attention" | "attentionSince">> = {};
        const p2: any = patch;
        p2.statusKey = s;
        await tx.update(orders).set(patch);
      }
    `;
    expect(scanSourceAst(allowlistAliased, "modules/orders/stageRuntime.ts").unguardedUpdates).toHaveLength(1);

    // N-27bu: nested closures inside allowlisted recalcInTx are visited; disallowed patch mutations fail, allowed key assignment stays allowed
    const closureObjectAssign = `
      import { orders } from "./schema.js";
      async function recalcInTx(tx: any, rows: any[], derive: any) {
        const patch: Partial<Pick<typeof orders.$inferInsert, "progressPercent" | "attention" | "attentionSince">> = {};
        rows.forEach((r) => Object.assign(patch, derive(r)));
        await tx.update(orders).set(patch);
      }
    `;
    expect(scanSourceAst(closureObjectAssign, "modules/orders/stageRuntime.ts").unguardedUpdates).toHaveLength(1);

    const closureHelperPass = `
      import { orders } from "./schema.js";
      async function recalcInTx(tx: any, rows: any[], applyRow: any) {
        const patch: Partial<Pick<typeof orders.$inferInsert, "progressPercent" | "attention" | "attentionSince">> = {};
        rows.forEach((r) => applyRow(patch, r));
        await tx.update(orders).set(patch);
      }
    `;
    expect(scanSourceAst(closureHelperPass, "modules/orders/stageRuntime.ts").unguardedUpdates).toHaveLength(1);

    const closureCastMutate = `
      import { orders } from "./schema.js";
      async function recalcInTx(tx: any, s: string) {
        const patch: Partial<Pick<typeof orders.$inferInsert, "progressPercent" | "attention" | "attentionSince">> = {};
        [1].forEach(() => { (patch as any).statusKey = s; });
        await tx.update(orders).set(patch);
      }
    `;
    expect(scanSourceAst(closureCastMutate, "modules/orders/stageRuntime.ts").unguardedUpdates).toHaveLength(1);

    const closureAllowedKey = `
      import { orders } from "./schema.js";
      async function recalcInTx(tx: any, x: any) {
        const patch: Partial<Pick<typeof orders.$inferInsert, "progressPercent" | "attention" | "attentionSince">> = {};
        [1].forEach(() => { patch.attention = x; });
        if (Object.keys(patch).length) await tx.update(orders).set(patch);
      }
    `;
    expect(scanSourceAst(closureAllowedKey, "modules/orders/stageRuntime.ts").unguardedUpdates).toEqual([]);

    // N-27bv: last camelCase segment exact membership (shared/shard/shadow/shape must NOT be excluded as "sha")
    const shaSubstringReceivers = `
      function f1(sharedTx: any, table: any, statusKey: string) { sharedTx.update(table).set({ statusKey }); }
      function f2(ctx: any, table: any) { ctx.shardDb.update(table); }
      function f3(shadowRunner: any, table: any) { const q = shadowRunner.update(table); return q; }
      function f4(shapeStore: any, table: any) { shapeStore.insert(table); }
      class Svc { sharedDb: any; f5(table: any) { this.sharedDb.update(table); } }
    `;
    const shaRes = scanSourceAst(shaSubstringReceivers, "shaReceivers.ts", noAllow);
    expect(shaRes.updateHits).toHaveLength(4);
    expect(shaRes.unguardedUpdates).toHaveLength(4);
    expect(shaRes.directInsertHits).toHaveLength(1);

    // N-27bw: lexical shadowing of module aliases, imports, and hash variables
    const shadowingNeg = `
      import { createHash } from "node:crypto";
      import { users } from "../identity/schema.js";
      import { insertOrderRowInTx } from "./orderInsert.js";
      const t = users;
      const h = createHash("sha256");
      const go = insertOrderRowInTx;
      function shadowParamAlias(tx: any, t: any, statusKey: string) { tx.update(t).set({ statusKey }); }
      function shadowInnerConst(tx: any, x: any, statusKey: string) { const t = x; tx.update(t).set({ statusKey }); }
      function shadowImportedUsers(tx: any, users: any, statusKey: string) { tx.update(users).set({ statusKey }); }
      function shadowHashParam(h: any, table: any, statusKey: string) { h.update(table).set({ statusKey }); }
      function shadowHelperParam(go: any, tx: any, deps: any, input: any) { go(tx, deps, input); }
    `;
    const shadowRes = scanSourceAst(shadowingNeg, "shadow.ts", noAllow);
    expect(shadowRes.updateHits).toHaveLength(4);
    expect(shadowRes.unguardedUpdates).toHaveLength(4);
    expect(shadowRes.helperInsertHits).toHaveLength(1);
    expect(shadowRes.unguardedHelperInserts).toHaveLength(1);

    // N-27bx: default imports classify as non_import (fail closed)
    const defaultImportNeg = `
      import orders from "./ordersTable.js";
      function f(tx: any, statusKey: string) { tx.update(orders).set({ statusKey }); }
    `;
    const defaultImportRes = scanSourceAst(defaultImportNeg, "defaultImport.ts", noAllow);
    expect(defaultImportRes.updateHits).toHaveLength(1);
    expect(defaultImportRes.unguardedUpdates).toHaveLength(1);
  });

  it("verifies every orders.statusKey writer, direct insert, insertOrderRowInTx caller, and raw SQL write in server/, scripts/, and portable/ (N-27as, LD-27-15, N-27bh, LD-27-20, N-27bm, N-27br, N-27bs, N-27bt, N-27bu, N-27bv, N-27bw, N-27bx, N-27by)", () => {
    const serverRoot = path.resolve(import.meta.dirname, "../..");
    const repoRoot = path.resolve(serverRoot, "..");
    const updateHits: { file: string; fnName: string; line: number }[] = [];
    const directInsertHits: { file: string; fnName: string; line: number }[] = [];
    const helperInsertHits: { file: string; fnName: string; line: number }[] = [];
    const rawSqlHits: { file: string; fnName: string; line: number }[] = [];
    const matchedNonLiteralAllowlist = new Set<string>();
    const matchedNonImportAllowlistCounts = new Map<string, number>();
    const WALK_EXT_RE = /\.(?:ts|mts|cts|js|mjs)$/i;
    const walkedCounts = { server: 0, scripts: 0, portable: 0 };

    function walk(dir: string, relBase: string, relPrefix: string, bucket: keyof typeof walkedCounts) {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "migrations" || entry.name === "node_modules" || entry.name === "dist") continue;
          walk(full, relBase, relPrefix, bucket);
          continue;
        }
        if (!WALK_EXT_RE.test(entry.name) || entry.name.endsWith(".d.ts") || /\.test\.(?:ts|mts|cts|js|mjs)$/i.test(entry.name)) {
          continue;
        }
        walkedCounts[bucket] += 1;
        const src = fs.readFileSync(full, "utf8");
        const rel = relPrefix + path.relative(relBase, full);

        const scanned = scanSourceAst(src, rel);
        updateHits.push(...scanned.updateHits);
        directInsertHits.push(...scanned.directInsertHits);
        helperInsertHits.push(...scanned.helperInsertHits);
        rawSqlHits.push(...scanned.rawSqlHits);
        for (const k of scanned.matchedNonLiteralAllowlist) matchedNonLiteralAllowlist.add(k);
        for (const [k, count] of scanned.matchedNonImportAllowlistCounts) {
          matchedNonImportAllowlistCounts.set(k, (matchedNonImportAllowlistCounts.get(k) ?? 0) + count);
        }

        expect(
          scanned.unguardedUpdates,
          `unguarded orders.statusKey writers found: ${scanned.unguardedUpdates.map((u) => `${u.file}#${u.fnName}:${u.line}`).join(", ")}`,
        ).toEqual([]);
        expect(
          scanned.unguardedHelperInserts,
          `unguarded insertOrderRowInTx callers found: ${scanned.unguardedHelperInserts.map((u) => `${u.file}#${u.fnName}:${u.line}`).join(", ")}`,
        ).toEqual([]);
      }
    }

    walk(serverRoot, serverRoot, "", "server");
    walk(path.join(repoRoot, "scripts"), repoRoot, "", "scripts");
    walk(path.join(repoRoot, "portable"), repoRoot, "", "portable");

    expect(walkedCounts.server).toBeGreaterThan(0);
    expect(walkedCounts.scripts).toBeGreaterThan(0);
    expect(walkedCounts.portable).toBeGreaterThan(0);

    // Every allowlist entry must be matched (N-27bs: non-import entries keyed on file#fnName#argText with exact count 1)
    expect([...matchedNonLiteralAllowlist].sort()).toEqual(
      NON_LITERAL_UPDATE_ALLOWLIST.map((e) => `${e.file}#${e.fnName}`).sort(),
    );
    const expectedNonImportCounts = Object.fromEntries(
      NON_IMPORT_TABLE_ALLOWLIST.map((e) => [`${e.file}#${e.fnName}#${e.argText}`, 1]),
    );
    expect(Object.fromEntries(matchedNonImportAllowlistCounts)).toEqual(expectedNonImportCounts);

    // Zero raw SQL writes to `orders` outside migrations and tests
    expect(rawSqlHits).toEqual([]);

    // Exact pinned update writers (by file + enclosing function name)
    expect(updateHits.map((h) => `${h.file}#${h.fnName}`)).toEqual([
      "modules/orders/orderService.ts#applyStatusInTx",
      "modules/orders/orderService.ts#transition",
      "modules/orders/orderService.ts#transitionAsSystem",
    ]);

    // Exact pinned direct `.insert(orders)` site (only orderInsert.ts)
    expect(directInsertHits.map((h) => `${h.file}#${h.fnName}`)).toEqual([
      "modules/orders/orderInsert.ts#insertOrderRowInTx",
    ]);

    // Exact pinned `insertOrderRowInTx` callers (by file + enclosing function name)
    expect(helperInsertHits.map((h) => `${h.file}#${h.fnName}`).sort()).toEqual([
      "modules/orders/orderService.ts#createInTx",
      "modules/orders/portable.ts#importOrder",
    ]);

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
      // L-27az (N-27bz): the phase is named in the same voice as every other phase issue.
      message: `${phaseName(1, disabledSyncDraft.stages![1])}: Select an approved Microsoft 365 destination or Do not transfer. Fix before enabling this phase.`,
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
