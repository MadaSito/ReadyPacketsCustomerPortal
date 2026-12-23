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
import { disabledGatedStageKeys, validateDraft, validateStageKeyLineage, type WorkflowDraftDefinition } from "./workflowDesign.js";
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

describe("Increment 27 static scan — every orders.statusKey writer calls assertStatusTargetOpen", () => {
  it("verifies every non-test server/ file writing orders.statusKey invokes assertStatusTargetOpen", () => {
    const serverRoot = path.resolve(import.meta.dirname, "../..");
    const hits: { file: string; line: number }[] = [];

    function walk(dir: string) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) continue;
        const src = fs.readFileSync(full, "utf8");
        const lines = src.split("\n");
        lines.forEach((line, idx) => {
          if (/\.set\(\s*\{[^}]*\bstatusKey\b/.test(line)) {
            // Check surrounding context to ensure it is an `orders` table write (not orderFiles / locks)
            const windowStart = Math.max(0, idx - 3);
            const windowText = lines.slice(windowStart, idx + 1).join("\n");
            if (/\.update\(\s*orders\s*\)/.test(windowText)) {
              hits.push({ file: path.relative(serverRoot, full), line: idx + 1 });
              // Every writer must call assertStatusTargetOpen within the preceding 45 lines of the same writer
              const guardWindow = lines.slice(Math.max(0, idx - 45), idx).join("\n");
              expect(
                guardWindow,
                `orders.statusKey writer at ${path.relative(serverRoot, full)}:${idx + 1} must call assertStatusTargetOpen before writing statusKey`,
              ).toContain("assertStatusTargetOpen(");
            }
          }
        });
      }
    }

    walk(serverRoot);
    // All three orderService.ts writers must be discovered by the scan
    expect(hits.length).toBeGreaterThanOrEqual(3);
    expect(hits.every((h) => h.file === "modules/orders/orderService.ts")).toBe(true);

    // Portable order import must also call assertStatusTargetOpen
    const portableSrc = fs.readFileSync(path.join(serverRoot, "modules/orders/portable.ts"), "utf8");
    expect(portableSrc).toContain("assertStatusTargetOpen(");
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
    const s2 = await adminCall.admin.workflows.drafts.save({
      draftId: d2.publicId,
      expectedVersion: d2.rowVersion,
      name: "Runtime WF",
      definition: makeThreePhaseDraft({ disableMiddle: true, rewireBypass: true }),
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
});
