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
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { DomainError } from "../../core/errors.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { Services } from "../../container.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { createTestDeps, type fakePrincipal, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { createOrdersModule, type OrdersModule } from "./index.js";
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

describe("Increment 27 static scan — structural orders.statusKey & insert(orders) writer tripwire (N-27as)", () => {
  /** Returns the enclosing function/method body text from its opening `{` to the given character offset. */
  function enclosingFunctionPrefix(src: string, offset: number): { fnStart: number; prefix: string } {
    // Walk backwards tracking brace depth to locate the enclosing function/method body.
    // Whenever we exit a nested block, check if the preceding header looks like a function/method declaration.
    let depth = 0;
    let candidateStart = 0;
    for (let i = offset - 1; i >= 0; i -= 1) {
      const ch = src[i];
      if (ch === "}") depth += 1;
      else if (ch === "{") {
        if (depth === 0) {
          const header = src.slice(Math.max(0, i - 160), i);
          if (/(?:async\s+)?(?:function\s+\w+|(?:export\s+)?(?:async\s+)?\w+)\s*\([^)]*\)\s*(?::[^{=]+)?\s*$/.test(header)) {
            candidateStart = i;
            break;
          }
          // Skip arrow callbacks like `db.transaction(async (tx) => {` and keep walking to enclosing named function
          candidateStart = i;
        } else {
          depth -= 1;
        }
      }
    }
    return { fnStart: candidateStart, prefix: src.slice(candidateStart, offset) };
  }

  /** Extracts the full brace-balanced body of a named function in `src`. */
  function extractNamedFunctionBody(src: string, fnName: string): string {
    const re = new RegExp(`(?:async\\s+)?(?:function\\s+)?\\b${fnName}\\s*\\(`);
    const match = re.exec(src);
    if (!match) return "";
    const openBrace = src.indexOf("{", match.index);
    if (openBrace < 0) return "";
    let depth = 0;
    for (let i = openBrace; i < src.length; i += 1) {
      if (src[i] === "{") depth += 1;
      else if (src[i] === "}") {
        depth -= 1;
        if (depth === 0) return src.slice(openBrace, i + 1);
      }
    }
    return src.slice(openBrace);
  }

  it("verifies every .update(orders)..where( statusKey writer and every insert(orders)/insertOrderRowInTx caller is guarded (N-27as)", () => {
    const serverRoot = path.resolve(import.meta.dirname, "../..");
    const updateHits: { file: string; line: number }[] = [];
    const directInsertHits: { file: string; line: number }[] = [];
    const helperInsertHits: { file: string; line: number }[] = [];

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

        // 1. Structural scan from every `.update(orders)` to its `.where(` across lines
        const updateRe = /\.update\(\s*orders\s*\)/g;
        let m: RegExpExecArray | null;
        while ((m = updateRe.exec(src)) !== null) {
          const whereIdx = src.indexOf(".where(", m.index);
          const span = src.slice(m.index, whereIdx > m.index ? whereIdx : m.index + 600);
          const setMatch = /\.set\(\s*([\s\S]*?)\)\s*(?:\.where|$)/.exec(span) ?? /\.set\(\s*([^)]+)\)/.exec(span);
          if (!setMatch) continue;
          const setArg = setMatch[1]!.trim();
          const { prefix } = enclosingFunctionPrefix(src, m.index);
          let writesStatusKey = false;
          if (setArg.startsWith("{")) {
            writesStatusKey = /\bstatusKey\b/.test(setArg);
          } else {
            const varMatch = /^([A-Za-z_$][\w$]*)/.exec(setArg);
            if (varMatch) {
              const varName = varMatch[1]!;
              const patchRe = new RegExp(`\\b${varName}\\b[\\s\\S]{0,400}\\bstatusKey\\b|\\b${varName}\\.statusKey\\b`);
              writesStatusKey = patchRe.test(prefix);
            }
          }
          if (writesStatusKey) {
            const line = lineOf(src, m.index);
            updateHits.push({ file: rel, line });
            expect(
              prefix,
              `orders.statusKey writer at ${rel}:${line} must call assertStatusTargetOpen in the same function body before .update(orders)`,
            ).toContain("assertStatusTargetOpen(");
          }
        }

        // 2. Scan `.insert(orders)` callers (only orderInsert.ts helper may insert directly)
        const insertRe = /\.insert\(\s*orders\s*\)/g;
        while ((m = insertRe.exec(src)) !== null) {
          directInsertHits.push({ file: rel, line: lineOf(src, m.index) });
        }

        // 3. Scan `insertOrderRowInTx(` callers (each must either use initialState() or call assertStatusTargetOpen() in the same function body)
        const helperRe = /\binsertOrderRowInTx\s*\(/g;
        while ((m = helperRe.exec(src)) !== null) {
          if (rel === "modules/orders/orderInsert.ts") continue;
          const line = lineOf(src, m.index);
          helperInsertHits.push({ file: rel, line });
          const { prefix } = enclosingFunctionPrefix(src, m.index);
          const guardedByInitial = prefix.includes("initialState(");
          const guardedByAssert = prefix.includes("assertStatusTargetOpen(");
          expect(
            guardedByInitial || guardedByAssert,
            `insertOrderRowInTx caller at ${rel}:${line} must either bind initialState() or call assertStatusTargetOpen() in the same function body`,
          ).toBe(true);
        }
      }
    }

    walk(serverRoot);
    // All three orderService.ts writers must be discovered by the structural scan
    expect(updateHits.length).toBeGreaterThanOrEqual(3);
    expect(updateHits.every((h) => h.file === "modules/orders/orderService.ts")).toBe(true);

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
      expect(err).toMatchObject({ code: "VALIDATION", reasonCode: "INVALID_WORKFLOW_DRAFT" });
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

    // N-27ar: acknowledgedDisabledGates enforces stageKeySchema (max 48 chars)
    await expect(
      adminCall.admin.workflows.drafts.publish({
        draftId: created.publicId,
        expectedVersion: saved.rowVersion,
        makeDefault: false,
        acknowledgedDisabledGates: ["a".repeat(49)],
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

  it("refuses disabled gated phases in internal workflows.create without acknowledgement (N-27aw)", async () => {
    const gatedDef = makeThreePhaseDraft({ disableMiddle: true, middlePayment: true, rewireBypass: true });
    await expect(
      mod.workflows.create(admin.principal, {
        workflowKey: "inc27_n27aw_internal",
        name: "Internal Gated",
        definition: gatedDef,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION", reasonCode: "STAGE_DISABLED_GATE_UNACKNOWLEDGED" });
  });
});
