/**
 * Increment 03 — order workflow designer (drafts, validation, publish as a new version, install standard) and the
 * order change hook / sync view for package H. All data SYNTHETIC.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { DomainError } from "../../core/errors.js";
import { getRequestContext, newRequestContext, runWithRequestContext } from "../../core/requestContext.js";
import { ulid } from "../../core/ids.js";
import type { AuditEventInput, RequestContext } from "../../core/types.js";
import { buildEnvelope } from "../audit/envelope.js";
import type { Services } from "../../container.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { createTestDeps, type fakePrincipal, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { createOrdersModule, type OrderChangeEvent, type OrdersModule } from "./index.js";
import { ordersRouter } from "./router.js";
import { users } from "../identity/schema.js";
import { createIdentityModule } from "../identity/index.js";
import { cloneWorkflowStage, stripStageDefaults, workflowStageSchema, type WorkflowStage } from "../../../shared/workflowStages.js";
import { orders, orderWorkflowDrafts, orderWorkflows, orderWorkflowVersions } from "./schema.js";
import { BLANK_DRAFT, toDraft, validateDraft, type WorkflowDraftDefinition } from "./workflowDesign.js";
import { DEFAULT_WORKFLOW } from "./workflowTypes.js";
import { resolveOrderContext } from "./automationTriggers.js";
import { FakeEngagement, FakeFiles, fakeIdentity, idemKey, insertUser, ordersTestSchema, type TestUser } from "./testSupport.js";

let t: TestDb;
let h: TestHarness;
let mod: OrdersModule;
let admin: TestUser;
let adminNoStepUp: TestUser;
let staff: TestUser;
let alice: TestUser;
let productId: string;
const changes: OrderChangeEvent[] = [];
let failListener = false;

const code = (error: unknown) => (error instanceof DomainError ? `${error.code}:${error.reasonCode}` : String(error));
async function expectError(promise: Promise<unknown>, expected: string): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    expect(code(error)).toBe(expected);
    return error as DomainError;
  }
  throw new Error(`expected ${expected}`);
}
const call = (principal: ReturnType<typeof fakePrincipal> | null) =>
  createCallerFactory(ordersRouter)({ services: h.services, session: principal, request: newRequestContext("test"), transport: { issue() {}, clear() {} } });
const codes = (definition: WorkflowDraftDefinition) => validateDraft(definition).map((issue) => `${issue.severity}:${issue.code}@${issue.path}`);
const newOrder = () => mod.orders.create(alice.principal, { projectName: "Synthetic", items: [{ productPublicId: productId, quantity: 1 }], idempotencyKey: idemKey() });
const boundVersion = async (publicId: string) => (await t.db.select({ v: orders.workflowVersionId }).from(orders).where(eq(orders.publicId, publicId)))[0]!.v;

beforeAll(async () => {
  t = await createTestDb({ schema: ordersTestSchema });
  h = createTestDeps({ db: t.db });
  mod = createOrdersModule(h.deps);
  h.services.orders = mod;
  h.services.identity = fakeIdentity(h, t.db) as unknown as Services["identity"];
  h.services.files = new FakeFiles() as unknown as Services["files"];
  h.services.engagement = new FakeEngagement() as unknown as Services["engagement"];
  admin = await insertUser(h, t.db, { role: "admin", stepUp: true });
  adminNoStepUp = await insertUser(h, t.db, { role: "admin" });
  staff = await insertUser(h, t.db, { role: "staff", stepUp: true });
  alice = await insertUser(h, t.db);
  const group = await mod.catalog.createGroup(admin.principal, { name: "Synthetic group", description: "", sortOrder: 0, active: true });
  await mod.catalog.createProduct(admin.principal, {
    groupId: group.publicId,
    productKey: "synthetic-wf-1",
    sortOrder: 0,
    active: true,
    name: "Synthetic item",
    description: "",
    features: [],
    priceMinor: 1000,
    currency: "USD",
  });
  productId = (await mod.catalog.listAll())[0]!.products[0]!.publicId;
  mod.registerChangeListener(async (event, tx) => {
    expect(tx).toBeDefined();
    if (failListener) throw new Error("listener refused");
    changes.push(event);
  });
});
afterAll(() => t.cleanup());
beforeEach(() => {
  h.audit.failRecords = false;
  failListener = false;
});

describe("validateDraft (pure)", () => {
  it("accepts the standard workflow with no errors and no warnings", () => {
    expect(codes(toDraft(DEFAULT_WORKFLOW))).toEqual([]);
  });

  it("explains what a blank draft still needs", () => {
    expect(codes(BLANK_DRAFT)).toEqual(["error:TRANSITIONS_REQUIRED@transitions", "error:STATE_DEAD_END@states.0"]);
    const [, deadEnd] = validateDraft(BLANK_DRAFT);
    expect(deadEnd!.message).toBe("Status 1 (“Submitted”) has no way out. Add a transition from it, or mark it as final.");
  });

  it("reports every problem with a field path and a plain message", () => {
    const draft: WorkflowDraftDefinition = {
      states: [
        { key: "start", label: "Start", customerLabel: "Start", kind: "initial", tone: "info" },
        { key: "Bad Key", label: "Bad", customerLabel: "", kind: "active", tone: "info" },
        { key: "start", label: "Again", customerLabel: "Again", kind: "initial", tone: "info" },
        { key: "done", label: "Done", customerLabel: "Done", kind: "terminal", tone: "success" },
        { key: "island", label: "Island", customerLabel: "Island", kind: "terminal", tone: "neutral" },
      ],
      transitions: [
        { from: "start", to: "done", allowedBy: ["staff"], notifyCustomer: false, requiresNote: false },
        { from: "start", to: "nowhere", allowedBy: [], notifyCustomer: false, requiresNote: false },
        { from: "done", to: "start", allowedBy: ["admin"], notifyCustomer: false, requiresNote: false },
        { from: "start", to: "start", allowedBy: ["staff", "staff"], notifyCustomer: false, requiresNote: false, actionLabel: " " },
        { from: "start", to: "done", allowedBy: ["admin"], notifyCustomer: false, requiresNote: false },
      ],
    };
    const issues = validateDraft(draft);
    expect(issues.map((issue) => `${issue.severity}:${issue.code}@${issue.path}`)).toEqual([
      "error:STATE_KEY_FORMAT@states.1.key",
      "error:STATE_CUSTOMER_LABEL_REQUIRED@states.1.customerLabel",
      "error:STATE_KEY_DUPLICATE@states.2.key",
      "error:INITIAL_MULTIPLE@states",
      "error:TRANSITION_TO_UNKNOWN@transitions.1.to",
      "error:TRANSITION_NOBODY@transitions.1.allowedBy",
      "error:TRANSITION_FROM_TERMINAL@transitions.2.from",
      "error:TRANSITION_SELF@transitions.3.to",
      "error:TRANSITION_ACTOR_DUPLICATE@transitions.3.allowedBy",
      "error:TRANSITION_ACTION_LABEL_EMPTY@transitions.3.actionLabel",
      "error:TRANSITION_DUPLICATE@transitions.4",
    ]);
    expect(issues.find((issue) => issue.code === "STATE_KEY_DUPLICATE")!.message).toBe("Status 3 (“Again”): the key “start” is already used by status 1.");
    expect(issues.find((issue) => issue.code === "TRANSITION_FROM_TERMINAL")!.message).toContain("“Done” is a final status");
  });

  it("flags unreachable statuses and missing customer notices as warnings, and no path to a final status as an error", () => {
    const draft: WorkflowDraftDefinition = {
      states: [
        { key: "aa", label: "Alpha", customerLabel: "Alpha", kind: "initial", tone: "info" },
        { key: "bb", label: "Beta", customerLabel: "Beta", kind: "active", tone: "info" },
        { key: "cc", label: "Gamma", customerLabel: "Gamma", kind: "terminal", tone: "success" },
      ],
      transitions: [
        { from: "aa", to: "bb", allowedBy: ["staff"], notifyCustomer: false, requiresNote: false },
        { from: "bb", to: "aa", allowedBy: ["staff"], notifyCustomer: false, requiresNote: false },
      ],
    };
    expect(codes(draft)).toEqual(["warning:STATE_UNREACHABLE@states.2", "error:NO_PATH_TO_FINISH@transitions", "warning:NO_CUSTOMER_NOTICE@transitions"]);
  });
});

describe("acceptance gates and storage folders (part B, pure validation)", () => {
  const POLICY = "01JD0000000000000000000P01";
  const base = () => toDraft(DEFAULT_WORKFLOW);
  const gate = (over: Record<string, unknown> = {}) => ({ key: "terms", policyPublicId: POLICY, point: "order_start" as const, signatureMode: "checkbox" as const, askAgainOnNewVersion: true, ...over });

  it("accepts a valid gate at order start and at an active step", () => {
    expect(codes({ ...base(), acceptanceGates: [gate(), gate({ key: "review_terms", point: { stepKey: "in_review" } })] })).toEqual([]);
  });

  it("reports key format/duplicates, missing policy, and missing/unknown/final step", () => {
    const draft = {
      ...base(),
      acceptanceGates: [
        gate({ key: "Bad Key" }),
        gate(),
        gate({ key: "terms" }),
        gate({ key: "no_policy", policyPublicId: "" }),
        gate({ key: "no_step", point: { stepKey: "" } }),
        gate({ key: "ghost", point: { stepKey: "nowhere" } }),
        gate({ key: "final", point: { stepKey: "completed" } }),
      ],
    } as WorkflowDraftDefinition;
    expect(codes(draft)).toEqual([
      "error:GATE_KEY_FORMAT@acceptanceGates.0.key",
      "error:GATE_KEY_DUPLICATE@acceptanceGates.2.key",
      "error:GATE_POLICY_REQUIRED@acceptanceGates.3.policyPublicId",
      "error:GATE_STEP_REQUIRED@acceptanceGates.4.point",
      "error:GATE_STEP_UNKNOWN@acceptanceGates.5.point",
      "error:GATE_STEP_TERMINAL@acceptanceGates.6.point",
    ]);
  });

  it("validates workflow and slot storage folders: tokens ok; traversal, absolute, backslash, unknown tokens and control characters refused", () => {
    const withSlot = (storageFolder: string) => {
      const draft = base();
      draft.states[0] = { ...draft.states[0]!, requirements: { uploads: [{ key: "contract", label: "Contract", kind: "document", minCount: 1, maxCount: 1, allowedTypes: ["pdf"], uploadedBy: ["customer"], storageFolder }], acknowledgements: [] } };
      return draft;
    };
    expect(codes({ ...base(), storageFolder: "customers/{customer_ref}/orders/{order_ref}/{phase}" })).toEqual([]);
    // Increment 11: no {order_ref} ⇒ orders share folders, a warning only (never blocks publishing).
    expect(codes(withSlot("uploads/{slot}/{yyyy}-{mm}")).filter((c) => c.includes("FOLDER"))).toEqual(["warning:WORKFLOW_FOLDER_SHARED@states.0.requirements.uploads.0.storageFolder"]);
    expect(codes(withSlot("uploads/{order_ref}/{slot}")).filter((c) => c.includes("FOLDER"))).toEqual([]);
    for (const bad of ["../secrets", "a/../../b", "/etc/passwd", "a\\b", "orders/{unknown}", "a//b", "tab\there", "x:y", "con"]) {
      expect(codes({ ...base(), storageFolder: bad }), bad).toContain("error:WORKFLOW_FOLDER_INVALID@storageFolder");
      expect(codes(withSlot(bad)).some((c) => c.startsWith("error:UPLOAD_FOLDER_INVALID@states.0.requirements.uploads.0.storageFolder")), bad).toBe(true);
    }
  });

});

describe("designer service", () => {
  let standardId: string;
  let v1OrderId: string;

  it("installs the standard workflow explicitly (step-up, audited, idempotent)", async () => {
    await expectError(mod.workflows.installStandard(adminNoStepUp.principal), "STEP_UP_REQUIRED:STEP_UP_REQUIRED");
    h.audit.clear();
    const first = await mod.workflows.installStandard(admin.principal);
    expect(first).toMatchObject({ installed: true, versionNumber: 1 });
    expect(h.audit.named("workflow.changed")).toEqual([expect.objectContaining({ action: "create", reasonCode: "STANDARD_INSTALLED", actor: { userId: admin.id, role: "admin" } })]);
    expect(await mod.workflows.installStandard(admin.principal)).toEqual({ installed: false, workflowPublicId: first.workflowPublicId, versionNumber: 1 });
    standardId = first.workflowPublicId;
    v1OrderId = (await newOrder()).publicId;
  });

  it("customers and staff cannot reach the designer; only admins with workflows.manage", async () => {
    await expect(call(alice.principal).admin.workflows.drafts.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(call(staff.principal).admin.workflows.drafts.create({ from: "blank", workflowKey: "nope", name: "Nope" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(call(null).admin.workflows.installStandard()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("drafts an edit, saves invalid work in progress, refuses to publish it, then publishes a NEW version; existing orders keep theirs", async () => {
    const draft = await call(admin.principal).admin.workflows.drafts.create({ from: "copy", copyVersionId: (await mod.workflows.listVersions(standardId)).versions[0]!.publicId, workflowId: standardId });
    await expectError(mod.workflows.createDraft(admin.principal, { from: "standard", workflowId: standardId }), "CONFLICT:WORKFLOW_DRAFT_EXISTS");
    expect((await mod.workflows.list()).find((workflow) => workflow.publicId === standardId)!.draftPublicId).toBe(draft.publicId);
    const loaded = await mod.workflows.getDraft(draft.publicId);
    expect(loaded).toMatchObject({ workflowPublicId: standardId, baseVersionNumber: 1, source: "copy", publishable: true, rowVersion: 1 });

    const broken = structuredClone(loaded.definition);
    broken.states.push({ key: "", label: "Quality check", customerLabel: "Checking", kind: "active", tone: "info" });
    const saved = await mod.workflows.saveDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 1, name: "Standard", definition: broken, layout: { nodes: [{ key: "submitted", x: 10, y: 20 }, { key: "ghost", x: 0, y: 0 }] } });
    expect(saved.publishable).toBe(false);
    expect(saved.issues.map((issue) => issue.code)).toContain("STATE_KEY_REQUIRED");
    await expectError(mod.workflows.saveDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 1, name: "Standard", definition: broken }), "CONFLICT:STALE_VERSION");
    const refused = await expectError(mod.workflows.publishDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 2, makeDefault: false }), "VALIDATION:WORKFLOW_DRAFT_INVALID");
    expect(refused.details).toMatchObject({ issueCodes: ["STATE_KEY_REQUIRED"], issuePaths: expect.arrayContaining(["states.7.key"]) });

    const fixed = structuredClone(broken);
    fixed.states[7] = { key: "quality_check", label: "Quality check", customerLabel: "Checking", kind: "active", tone: "info" };
    fixed.transitions = fixed.transitions.filter((transition) => !(transition.from === "in_progress" && transition.to === "delivered"));
    fixed.transitions.push(
      { from: "in_progress", to: "quality_check", allowedBy: ["staff", "admin"], notifyCustomer: false, requiresNote: false },
      { from: "quality_check", to: "delivered", allowedBy: ["admin"], notifyCustomer: true, requiresNote: true, actionLabel: "Approve delivery" },
    );
    const savedAgain = await mod.workflows.saveDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 2, name: "Standard (QC)", definition: fixed });
    expect(savedAgain).toMatchObject({ rowVersion: 3, publishable: true });
    await expectError(mod.workflows.publishDraft(adminNoStepUp.principal, { draftId: draft.publicId, expectedVersion: 3, makeDefault: false }), "STEP_UP_REQUIRED:STEP_UP_REQUIRED");

    h.audit.clear();
    const published = await call(admin.principal).admin.workflows.drafts.publish({ draftId: draft.publicId, expectedVersion: 3, makeDefault: false, changeNote: "Adds a quality check" });
    expect(published).toEqual({ workflowPublicId: standardId, versionNumber: 2, isDefault: true });
    expect(h.audit.named("workflow.changed")[0]).toMatchObject({ action: "publish", attributes: expect.objectContaining({ version_number: 2, source: "copy", draft_id: draft.publicId }) });
    expect(h.audit.recordedInTx.every(Boolean)).toBe(true);
    expect(await t.db.select().from(orderWorkflowDrafts).where(eq(orderWorkflowDrafts.publicId, draft.publicId))).toEqual([]);

    const v2OrderId = (await newOrder()).publicId;
    expect(await boundVersion(v1OrderId)).not.toBe(await boundVersion(v2OrderId));
    // The v1 order still follows v1: in_progress → delivered directly; the v2 order must pass the quality check.
    for (const [orderId, path] of [
      [v1OrderId, ["in_review", "in_progress", "delivered"]],
      [v2OrderId, ["in_review", "in_progress", "quality_check"]],
    ] as const) {
      for (const toStatus of path) {
        const view = await mod.orders.get(admin.principal, orderId, "console");
        await mod.orders.transition(admin.principal, { orderId, expectedVersion: view.version, toStatus });
      }
    }
    const v2View = await mod.orders.get(admin.principal, v2OrderId, "console");
    await expectError(mod.orders.transition(admin.principal, { orderId: v2OrderId, expectedVersion: v2View.version, toStatus: "delivered" }), "VALIDATION:NOTE_REQUIRED");

    const versions = await mod.workflows.listVersions(standardId);
    expect(versions.versions.map((version) => [version.versionNumber, version.isCurrent, version.orderCount, version.changeNote])).toEqual([
      [2, true, 1, "Adds a quality check"],
      [1, false, 1, null],
    ]);
    const readOnly = await call(admin.principal).admin.workflows.version({ versionId: versions.versions[0]!.publicId });
    expect(readOnly.layout).toEqual({ nodes: [{ key: "submitted", x: 10, y: 20 }] });
    expect(readOnly.definition.states.map((state) => state.key)).toContain("quality_check");
  });

  it("refuses to publish a draft whose workflow was published again after it started", async () => {
    const draft = await mod.workflows.createDraft(admin.principal, { from: "standard", workflowId: standardId });
    const [workflow] = await t.db.select().from(orderWorkflows).where(eq(orderWorkflows.publicId, standardId));
    await mod.workflows.publish(admin.principal, { workflowId: standardId, expectedVersion: workflow!.version, name: "Standard", definition: DEFAULT_WORKFLOW, makeDefault: false });
    await expectError(mod.workflows.publishDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 1, makeDefault: false }), "CONFLICT:WORKFLOW_CHANGED_SINCE_DRAFT");
    await expectError(mod.workflows.discardDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 9 }), "CONFLICT:STALE_VERSION");
    expect(await mod.workflows.discardDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 1 })).toEqual({ discarded: true });
    await expectError(mod.workflows.getDraft(draft.publicId), "NOT_FOUND:WORKFLOW_DRAFT_NOT_FOUND");
  });

  it("legacy direct create/publish are not mounted; internal callers need step-up and pass designer validation", async () => {
    const legacy = call(admin.principal).admin.workflows as unknown as Record<string, (input: unknown) => Promise<unknown>>;
    const [workflow] = await t.db.select().from(orderWorkflows).where(eq(orderWorkflows.publicId, standardId));
    const body = { workflowId: standardId, expectedVersion: workflow!.version, name: "Standard", definition: DEFAULT_WORKFLOW, makeDefault: false };
    await expect(legacy.publish!(body)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(legacy.create!({ workflowKey: "legacy_wf", name: "Legacy", definition: DEFAULT_WORKFLOW })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(Object.keys(ordersRouter._def.procedures).filter((path) => /^admin\.workflows\.(create|publish)$/.test(path))).toEqual([]);
    await expectError(mod.workflows.publish(adminNoStepUp.principal, body), "STEP_UP_REQUIRED:STEP_UP_REQUIRED");
    await expectError(mod.workflows.create(adminNoStepUp.principal, { workflowKey: "legacy_wf", name: "Legacy", definition: DEFAULT_WORKFLOW }), "STEP_UP_REQUIRED:STEP_UP_REQUIRED");
    await expectError(mod.workflows.publish(staff.principal, body), "FORBIDDEN:ACTOR_NOT_AUTHORIZED");
    const deadEnd = {
      states: [
        { key: "submitted", label: "Submitted", customerLabel: "Submitted", kind: "initial", tone: "info" },
        { key: "in_review", label: "In review", customerLabel: "In review", kind: "active", tone: "info" },
        { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal", tone: "success" },
      ],
      transitions: [
        { from: "submitted", to: "in_review", allowedBy: ["staff"], notifyCustomer: true, requiresNote: false },
        { from: "submitted", to: "completed", allowedBy: ["staff"], notifyCustomer: true, requiresNote: false },
      ],
    };
    await expectError(mod.workflows.publish(admin.principal, { ...body, definition: deadEnd }), "VALIDATION:WORKFLOW_DRAFT_INVALID");
    const [after] = await t.db.select().from(orderWorkflows).where(eq(orderWorkflows.publicId, standardId));
    expect(after!.version).toBe(workflow!.version);
  });

  it("creates a new workflow from a blank draft; it is not the default unless asked", async () => {
    await expectError(mod.workflows.createDraft(admin.principal, { from: "blank", workflowKey: "standard", name: "Clash" }), "CONFLICT:WORKFLOW_KEY_TAKEN");
    const draft = await mod.workflows.createDraft(admin.principal, { from: "blank", workflowKey: "rush", name: "Rush" });
    await expectError(mod.workflows.createDraft(admin.principal, { from: "blank", workflowKey: "rush", name: "Rush again" }), "CONFLICT:WORKFLOW_KEY_TAKEN");
    const definition = structuredClone(BLANK_DRAFT);
    definition.transitions.push({ from: "submitted", to: "completed", allowedBy: ["staff", "admin"], notifyCustomer: true, requiresNote: false });
    await mod.workflows.saveDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 1, name: "Rush", definition });
    expect((await mod.workflows.listDrafts()).find((entry) => entry.publicId === draft.publicId)).toMatchObject({ errorCount: 0, warningCount: 0, workflowPublicId: null });
    const published = await mod.workflows.publishDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 2, makeDefault: false });
    expect(published).toMatchObject({ versionNumber: 1, isDefault: false });
    expect((await mod.workflows.list()).find((workflow) => workflow.workflowKey === "rush")).toMatchObject({ isDefault: false, versionNumber: 1, draftPublicId: null, currentVersionPublicId: expect.any(String) });
    expect((await mod.workflows.currentDefault(t.db))!.workflowKey).toBe("standard");
  });

  it("S27-24: a publish refused by validation writes exactly one workflow.publish.denied event outside the transaction (codes only, nothing dropped); the versions are unchanged; a successful publish is unchanged", async () => {
    const versionCount = async () => (await t.db.select({ id: orderWorkflowVersions.id }).from(orderWorkflowVersions)).length;
    const seen: { event: AuditEventInput; requestId: string | undefined; inTx: boolean }[] = [];
    const original = h.audit.record.bind(h.audit);
    h.audit.record = async (event, tx) => {
      seen.push({ event, requestId: getRequestContext()?.requestId, inTx: tx !== undefined });
      return original(event, tx);
    };
    const envelopeOf = (event: AuditEventInput, request: RequestContext) => buildEnvelope(event, {
      config: { serviceName: "readypackets", installationId: "inst_test", releaseRef: "test", deploymentProfile: "self_hosted" },
      crypto: h.deps.crypto, request, eventId: ulid(), observedAt: h.clock.now(), durability: "durable",
    });
    try {
      // A new workflow (no workflow row yet): the blank draft is not publishable.
      const fresh = await mod.workflows.createDraft(admin.principal, { from: "blank", workflowKey: "s27_24_new", name: "Synthetic refused" });
      const expectedCodes = [...new Set(validateDraft(BLANK_DRAFT).filter((i) => i.severity === "error").map((i) => i.code))].sort();
      const before = await versionCount();
      h.audit.clear();
      seen.length = 0;
      const request: RequestContext = {
        ...newRequestContext("test"),
        correlationId: ulid(),
        actor: { userId: admin.principal.userId, role: admin.principal.role, sessionId: admin.principal.sessionId },
      };
      const asAdmin = <T>(fn: () => Promise<T>) => runWithRequestContext(request, fn);
      const refused = await asAdmin(() =>
        expectError(mod.workflows.publishDraft(admin.principal, { draftId: fresh.publicId, expectedVersion: 1, makeDefault: false }), "VALIDATION:WORKFLOW_DRAFT_INVALID"));
      const denied = h.audit.named("workflow.publish.denied");
      expect(denied).toHaveLength(1);
      expect(denied[0]).toMatchObject({
        category: "admin", action: "publish", outcome: "denied", severity: "WARN", reasonCode: "WORKFLOW_DRAFT_INVALID",
        actor: { userId: admin.principal.userId, role: "admin" },
        resource: { type: "order_workflow_draft", publicId: fresh.publicId },
        attributes: { workflow_public_id: "none", issue_codes: expectedCodes.join(",") },
        safeCounts: { issues: (refused.details!.issueCodes as readonly string[]).length },
      });
      // Codes only: never the messages, paths, labels or the draft's name.
      const text = JSON.stringify(denied[0]);
      for (const message of refused.details!.issues as readonly string[]) expect(text).not.toContain(message);
      expect(text).not.toContain("Synthetic refused");
      expect(text).not.toContain("issue_paths");
      const record = seen.find((entry) => entry.event.eventName === "workflow.publish.denied")!;
      expect(record.inTx).toBe(false);
      expect(record.requestId).toBe(request.requestId);
      const envelope = envelopeOf(denied[0]!, request);
      expect(envelope.dropped_attributes).toBe(0);
      expect(envelope.correlation_id).toBe(request.correlationId);
      expect(envelope.request_id).toBe(request.requestId);
      expect(h.audit.named("workflow.changed")).toHaveLength(0);
      expect(await versionCount()).toBe(before);
      expect((await mod.workflows.list()).find((w) => w.workflowKey === "s27_24_new")).toBeUndefined();
      await mod.workflows.discardDraft(admin.principal, { draftId: fresh.publicId, expectedVersion: 1 });

      // An existing workflow: the resource is the draft; the workflow's public id is a local attribute.
      const rush = (await mod.workflows.list()).find((w) => w.workflowKey === "rush")!;
      const draft = await mod.workflows.createDraft(admin.principal, { from: "standard", workflowId: rush.publicId });
      await mod.workflows.saveDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 1, name: "Rush", definition: BLANK_DRAFT });
      h.audit.clear();
      // Without the authenticated session in the request context nothing is written (LD-27-29).
      await expectError(mod.workflows.publishDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 2, makeDefault: false }), "VALIDATION:WORKFLOW_DRAFT_INVALID");
      expect(h.audit.named("workflow.publish.denied")).toHaveLength(0);
      await asAdmin(() => expectError(mod.workflows.publishDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 2, makeDefault: false }), "VALIDATION:WORKFLOW_DRAFT_INVALID"));
      expect(h.audit.named("workflow.publish.denied")).toHaveLength(1);
      expect(h.audit.named("workflow.publish.denied")[0]).toMatchObject({ resource: { publicId: draft.publicId }, attributes: { workflow_public_id: rush.publicId } });
      expect(envelopeOf(h.audit.named("workflow.publish.denied")[0]!, request).dropped_attributes).toBe(0);
      expect(await versionCount()).toBe(before);

      // A stale draft is routine and not audited by this event (LD-27-29).
      h.audit.clear();
      await asAdmin(() => expectError(mod.workflows.publishDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 1, makeDefault: false }), "CONFLICT:STALE_VERSION"));
      expect(h.audit.named("workflow.publish.denied")).toHaveLength(0);

      // A successful publish is unchanged: one workflow.changed in the transaction, no denied event.
      const definition = structuredClone(BLANK_DRAFT);
      definition.transitions.push({ from: "submitted", to: "completed", allowedBy: ["staff", "admin"], notifyCustomer: true, requiresNote: false });
      await mod.workflows.saveDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 2, name: "Rush", definition });
      h.audit.clear();
      seen.length = 0;
      const published = await asAdmin(() => mod.workflows.publishDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 3, makeDefault: false }));
      expect(published).toMatchObject({ workflowPublicId: rush.publicId, versionNumber: 2 });
      expect(h.audit.named("workflow.publish.denied")).toHaveLength(0);
      expect(h.audit.named("workflow.changed")).toHaveLength(1);
      expect(seen.find((entry) => entry.event.eventName === "workflow.changed")!.inTx).toBe(true);
      expect(await versionCount()).toBe(before + 1);
    } finally {
      h.audit.record = original;
    }
  });

  it("S27-24: when the audit write fails, the publish is still refused with WORKFLOW_DRAFT_INVALID", async () => {
    const draft = await mod.workflows.createDraft(admin.principal, { from: "blank", workflowKey: "s27_24_audit_down", name: "Synthetic audit down" });
    const request: RequestContext = {
      ...newRequestContext("test"),
      actor: { userId: admin.principal.userId, role: admin.principal.role, sessionId: admin.principal.sessionId },
    };
    h.audit.failRecords = true;
    try {
      await runWithRequestContext(request, () =>
        expectError(mod.workflows.publishDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 1, makeDefault: false }), "VALIDATION:WORKFLOW_DRAFT_INVALID"));
    } finally {
      h.audit.failRecords = false;
    }
    await mod.workflows.discardDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 1 });
  });

  it("refuses malformed drafts at the API boundary and validates unsaved bodies without writing", async () => {
    const draft = await mod.workflows.createDraft(admin.principal, { from: "standard", workflowId: standardId });
    const tooMany = { states: Array.from({ length: 31 }, (_, i) => ({ key: `s${i}x`, label: "S", customerLabel: "S", kind: "active", tone: "info" })), transitions: [] };
    await expectError(mod.workflows.saveDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 1, name: "X", definition: tooMany }), "VALIDATION:INVALID_WORKFLOW_DRAFT");
    await expectError(mod.workflows.saveDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 1, name: "X", definition: BLANK_DRAFT, layout: { nodes: [{ key: "a", x: 1e9, y: 0 }] } }), "VALIDATION:INVALID_WORKFLOW_LAYOUT");
    const checked = await call(admin.principal).admin.workflows.drafts.validate({ definition: BLANK_DRAFT });
    expect(checked.publishable).toBe(false);
    expect((await call(admin.principal).admin.workflows.drafts.validate({ definition: { states: "x" } })).issues[0]!.code).toBe("DRAFT_SHAPE");
    await mod.workflows.discardDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 1 });
  });
});

describe("order change hook and sync view (package H port)", () => {
  it("calls listeners inside the transaction; a throwing listener aborts the write", async () => {
    changes.length = 0;
    const order = await newOrder();
    const view = await mod.orders.get(admin.principal, order.publicId, "console");
    await mod.orders.transition(admin.principal, { orderId: order.publicId, expectedVersion: view.version, toStatus: "in_review" });
    expect(changes.filter((change) => change.orderPublicId === order.publicId).map((change) => change.kind)).toEqual(["created", "status_changed"]);
    failListener = true;
    await expect(newOrder()).rejects.toThrow("listener refused");
    const after = await mod.orders.get(admin.principal, order.publicId, "console");
    await expect(mod.orders.transition(admin.principal, { orderId: order.publicId, expectedVersion: after.version, toStatus: "in_progress" })).rejects.toThrow("listener refused");
    expect((await mod.orders.get(admin.principal, order.publicId, "console")).version).toBe(after.version);
  });

  it("getOrderSyncView returns the list-item fields, and null for unknown ids", async () => {
    const order = await newOrder();
    const view = await mod.getOrderSyncView(order.publicId);
    expect(view).toMatchObject({ publicId: order.publicId, reference: order.reference, status: { key: "submitted", label: "Submitted", kind: "initial" }, ownerUserId: alice.id, currency: "USD", subtotalMinor: 1000, discountMinor: 0, totalMinor: 1000, closedAt: null });
    expect(view!.items).toEqual([{ packetNumber: null, tier: null, name: "Synthetic item" }]);
    expect(await mod.getOrderSyncView("01ARZ3NDEKTSV4RRFFQ69G5FAV")).toBeNull();
    expect(await mod.getOrderSyncView("not-an-id")).toBeNull();
    expect(await mod.getOrderRefByPublicId(order.publicId)).toMatchObject({ publicId: order.publicId, reference: order.reference, ownerUserId: alice.id });
    expect(await mod.getOrderRefByPublicId("not-an-id")).toBeNull();
    await expectError(mod.getOrderRefByPublicId(order.publicId, undefined, { forUpdate: true }), "VALIDATION:TX_REQUIRED");
  });

  it("listOrderPublicIdsForSync pages every order by ascending publicId (ids only)", async () => {
    await newOrder();
    await newOrder();
    const all = (await t.db.select({ publicId: orders.publicId }).from(orders)).map((row) => row.publicId).sort();
    const seen: string[] = [];
    let after: string | null = null;
    for (let guard = 0; guard < 50; guard += 1) {
      const page: { publicIds: string[]; nextAfter: string | null } = await mod.listOrderPublicIdsForSync({ afterPublicId: after, limit: 2 });
      expect(page.publicIds.length).toBeLessThanOrEqual(2);
      seen.push(...page.publicIds);
      if (!page.nextAfter) break;
      after = page.nextAfter;
    }
    expect(seen).toEqual(all);
    expect((await mod.listOrderPublicIdsForSync({ limit: 5000 })).publicIds.length).toBe(Math.min(all.length, 500));
    expect(await mod.listOrderPublicIdsForSync({ afterPublicId: all.at(-1)!, limit: 10 })).toEqual({ publicIds: [], nextAfter: null });
    await expectError(mod.listOrderPublicIdsForSync({ afterPublicId: "nope", limit: 10 }), "VALIDATION:INVALID_CURSOR");
  });
});

describe("automation trigger context (order triggers)", () => {
  const tapEvent = (eventName: string, publicId: string | null, attributes: Record<string, string> = {}) => ({
    eventId: "e1", eventName, category: "business" as const, action: "transition", outcome: "completed" as const, reasonCode: null,
    occurredAt: new Date().toISOString(), actor: { role: "admin" as const, userId: admin.id }, resource: publicId ? { type: "order", publicId } : null,
    correlationId: null, jobId: null, attributes, safeCounts: {},
  });
  const resolve = (event: ReturnType<typeof tapEvent>) =>
    resolveOrderContext({ triggerKey: "order.status_changed", event: event as never, db: t.db, services: h.services, signal: new AbortController().signal });

  it("labels the status from the event's to_status in the order's bound version, and addresses the owner by id only", async () => {
    const order = await newOrder();
    const context = await resolve(tapEvent("order.status.changed", order.publicId, { to_status: "in_review" }));
    expect(context).toEqual({
      orderPublicId: order.publicId,
      fields: { order_reference: order.reference, order_status_label: "Being reviewed", order_link: new URL(`/orders/${order.publicId}`, h.services.config.canonicalOrigin).href },
      recipients: { order_owner: [alice.id], order_assignee: [] },
    });
    expect((await resolve(tapEvent("order.created", order.publicId))).fields).toMatchObject({ order_status_label: "Submitted" });
  });

  it("returns nothing for missing, malformed or unknown order ids", async () => {
    expect(await resolve(tapEvent("order.created", null))).toEqual({});
    expect(await resolve(tapEvent("order.created", "x"))).toEqual({});
    expect(await resolve(tapEvent("order.created", "01ARZ3NDEKTSV4RRFFQ69G5FAV"))).toEqual({});
  });
});

describe("acceptance gates publish guard (part B)", () => {
  it("publishing gates needs workflow rules switched on (fail closed)", async () => {
    const POLICY = "01JD0000000000000000000P01";
    const draft = await mod.workflows.createDraft(admin.principal, { from: "blank", workflowKey: "gated", name: "Gated" });
    const definition = structuredClone(BLANK_DRAFT);
    definition.transitions.push({ from: "submitted", to: "completed", allowedBy: ["staff", "admin"], notifyCustomer: true, requiresNote: false });
    definition.acceptanceGates = [{ key: "terms", policyPublicId: POLICY, point: "order_start", signatureMode: "checkbox", askAgainOnNewVersion: true }];
    const saved = await mod.workflows.saveDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 1, name: "Gated", definition });
    expect(saved.publishable).toBe(true);
    await expectError(mod.workflows.publishDraft(admin.principal, { draftId: draft.publicId, expectedVersion: saved.rowVersion, makeDefault: false }), "VALIDATION:WORKFLOW_RULES_DISABLED");
  });
});

describe("Increment 27 (C8 / N-27g): updatedByDisplayName on drafts.get and drafts.save", () => {
  const setName = async (user: TestUser, name: string) =>
    t.db.update(users).set({ nameEnc: h.deps.crypto.encrypt(name, `users.name:${user.publicId}`) }).where(eq(users.id, user.id));
  // LD-27-1 / N-27ba: the name comes through identity's own port only (users.displayNameInTx). The fake identity has
  // no such port, so this block installs the REAL one from the identity module (its single erased definition).
  type DisplayNamePort = (tx: unknown, userId: number) => Promise<string | null>;
  type IdentityWithUsers = { users?: { displayNameInTx?: DisplayNamePort } };
  let savedUsers: IdentityWithUsers["users"];
  beforeAll(() => {
    const identity = h.services.identity as unknown as IdentityWithUsers;
    savedUsers = identity.users;
    const real = createIdentityModule(h.deps).users.displayNameInTx as DisplayNamePort;
    identity.users = { ...savedUsers, displayNameInTx: real };
  });
  afterAll(() => {
    (h.services.identity as unknown as IdentityWithUsers).users = savedUsers;
  });

  it("returns the last editor's trimmed full name, null when absent or erased, and never an e-mail address", async () => {
    const editor = await insertUser(h, t.db, { role: "admin", stepUp: true });
    const other = await insertUser(h, t.db, { role: "admin", stepUp: true });
    await setName(editor, "  Zeus Greene  ");
    await setName(other, "Hera Example");
    const draft = await mod.workflows.createDraft(editor.principal, { from: "blank", workflowKey: "inc27_editor", name: "Editor" });
    const get = () => call(editor.principal).admin.workflows.drafts.get({ draftId: draft.publicId });
    expect((await get()).updatedByDisplayName).toBe("Zeus Greene");

    const saved = await call(other.principal).admin.workflows.drafts.save({ draftId: draft.publicId, expectedVersion: 1, name: "Editor", definition: BLANK_DRAFT });
    expect(saved.updatedByDisplayName).toBe("Hera Example");
    expect((await get()).updatedByDisplayName).toBe("Hera Example");
    // §6.5: a stale expectedVersion is refused and changes nothing.
    await expectError(mod.workflows.saveDraft(editor.principal, { draftId: draft.publicId, expectedVersion: 1, name: "Stale", definition: BLANK_DRAFT }), "CONFLICT:STALE_VERSION");
    expect((await get()).updatedByDisplayName).toBe("Hera Example");

    await setName(other, "   ");
    expect((await get()).updatedByDisplayName).toBeNull(); // empty name: null, no fallback
    await setName(other, "Hera Example");
    await t.db.update(users).set({ trashedAt: h.clock.now() }).where(eq(users.id, other.id));
    expect((await get()).updatedByDisplayName).toBeNull();
    await t.db.update(users).set({ trashedAt: null, purgedAt: h.clock.now() }).where(eq(users.id, other.id));
    expect((await get()).updatedByDisplayName).toBeNull();
    // N-27ba, LD-25-12: permanent deletion started (purge_started_at) is erased too.
    await t.db.update(users).set({ purgedAt: null, purgeStartedAt: h.clock.now() }).where(eq(users.id, other.id));
    expect((await get()).updatedByDisplayName).toBeNull();
    // LD-25-12 (L-25i): a live row labelled PURGED by hand, with no purge timestamps, is live and keeps its name.
    await t.db.update(users).set({ purgeStartedAt: null, statusReasonCode: "PURGED" }).where(eq(users.id, other.id));
    expect((await get()).updatedByDisplayName).toBe("Hera Example");
    // A PURGED row with purge_started_at shows none.
    await t.db.update(users).set({ purgeStartedAt: h.clock.now() }).where(eq(users.id, other.id));
    expect((await get()).updatedByDisplayName).toBeNull();
    await t.db.update(users).set({ purgeStartedAt: null }).where(eq(users.id, other.id));
    await t.db.update(users).set({ statusReasonCode: null, nameEnc: "rpenc:v1:unreadable" }).where(eq(users.id, other.id));
    expect((await get()).updatedByDisplayName).toBeNull(); // unreadable name: null, never an error
    await setName(other, "Hera Example");
    expect((await get()).updatedByDisplayName).toBe("Hera Example");
    // N-27ba: deactivated but not trashed keeps its name (intended).
    await t.db.update(users).set({ status: "deactivated" }).where(eq(users.id, other.id));
    expect((await get()).updatedByDisplayName).toBe("Hera Example");
    // Fail closed: without identity's display-name port there is no name (the neutral label), never a guess.
    const identity = h.services.identity as unknown as IdentityWithUsers;
    const gate = identity.users;
    identity.users = {};
    try {
      expect((await get()).updatedByDisplayName).toBeNull();
    } finally {
      identity.users = gate;
    }
    await t.db.update(orderWorkflowDrafts).set({ updatedByUserId: null }).where(eq(orderWorkflowDrafts.publicId, draft.publicId));
    expect((await get()).updatedByDisplayName).toBeNull();

    const wire = JSON.stringify([await get(), saved]);
    for (const user of [editor, other]) expect(wire).not.toContain(user.email);
    expect(wire).not.toMatch(/@example\.test/);
  });
});

describe("Increment 27 (§6.3 / §6.5): a cloned phase persists through drafts.save, never publishes, and honours expectedVersion", () => {
  it("saves the clone exactly as the shared helper produced it and reloads it unchanged", async () => {
    const draft = await call(admin.principal).admin.workflows.drafts.create({ from: "phases", workflowKey: "inc27_clone", name: "Clone source" });
    const loaded = await mod.workflows.getDraft(draft.publicId);
    const stages = (loaded.definition.stages ?? []).map((stage) => workflowStageSchema.parse(stage));
    expect(stages.length).toBeGreaterThan(0);
    const source: WorkflowStage = {
      ...stages[0]!,
      customerLabel: "A".repeat(60),
      questions: [{ key: "q_site_access", prompt: "How do we reach the site?", required: false }],
      stageActions: { dashboardAlert: { severity: "warning", text: "Synthetic alert" } },
      folders: { ...stages[0]!.folders, createDocuments: true, createAudio: true },
    };
    stages[0] = source;
    const versionsBefore = (await t.db.select().from(orderWorkflowVersions)).length;
    const first = await call(admin.principal).admin.workflows.drafts.save({
      draftId: draft.publicId, expectedVersion: 1, name: "Clone source", definition: { ...loaded.definition, stages },
    });

    const { stage: clone, clearedBindings } = cloneWorkflowStage(source, stages);
    expect(clearedBindings.length).toBeGreaterThan(0);
    const withClone = [...stages, clone];
    const saved = await call(admin.principal).admin.workflows.drafts.save({
      draftId: draft.publicId, expectedVersion: first.rowVersion, name: "Clone source", definition: { ...loaded.definition, stages: withClone },
    });
    expect(saved.rowVersion).toBe(first.rowVersion + 1);

    const reloaded = await call(admin.principal).admin.workflows.drafts.get({ draftId: draft.publicId });
    const persisted = (reloaded.definition.stages ?? []) as Record<string, unknown>[];
    expect(persisted).toHaveLength(withClone.length);
    const copy = persisted.at(-1)!;
    expect(copy).toEqual(stripStageDefaults(clone));
    expect(copy.key).toBe(`${source.key}_copy`);
    expect(copy.customerLabel).toBe(`${"A".repeat(53)} (copy)`);
    expect(copy.statusKeys).toEqual([]);
    expect(copy.completesOn ?? "manual").toBe("manual");
    expect(copy.stageActions).toBeUndefined();
    expect((copy.acknowledgement as { policy?: string } | undefined)?.policy ?? "none").toBe("none");
    expect((copy.questions as { key: string }[]).map((q) => q.key)).not.toContain("q_site_access");
    expect(persisted[0]!.key).toBe(source.key); // the source phase is untouched
    // A clone with no statuses cannot be published as is, and nothing was published.
    expect(saved.publishable).toBe(false);
    expect((await t.db.select().from(orderWorkflowVersions)).length).toBe(versionsBefore);
    expect(reloaded.workflowPublicId).toBeNull();
  });

  it("48-character stage and question keys clone into schema-valid keys of at most 48 characters", async () => {
    const draft = await call(admin.principal).admin.workflows.drafts.create({ from: "phases", workflowKey: "inc27_long_keys", name: "Long keys" });
    const loaded = await mod.workflows.getDraft(draft.publicId);
    const stages = (loaded.definition.stages ?? []).map((stage) => workflowStageSchema.parse(stage));
    const longStageKey = `p${"a".repeat(47)}`;
    const longQuestionKey = `q${"b".repeat(47)}`;
    expect([longStageKey.length, longQuestionKey.length]).toEqual([48, 48]);
    const source: WorkflowStage = workflowStageSchema.parse({
      ...stages[0]!, key: longStageKey, questions: [{ key: longQuestionKey, prompt: "Synthetic long-key question", required: false }],
    });
    stages[0] = source;
    const once = cloneWorkflowStage(source, stages).stage;
    const twice = cloneWorkflowStage(source, [...stages, once]).stage;
    for (const clone of [once, twice]) {
      expect(clone.key.length).toBeLessThanOrEqual(48);
      for (const q of clone.questions ?? []) {
        expect(q.key.length).toBeLessThanOrEqual(48);
        expect(q.key).not.toBe(longQuestionKey);
      }
    }
    expect(once.key).toBe(`${"p" + "a".repeat(42)}_copy`);
    expect(twice.key).toBe(`${"p" + "a".repeat(40)}_copy_2`);
    expect(new Set([source.key, once.key, twice.key]).size).toBe(3);
    // Schema-valid apart from the statuses the administrator must assign before publishing.
    for (const clone of [once, twice]) {
      expect(workflowStageSchema.safeParse({ ...clone, statusKeys: ["synthetic_status"] }).success).toBe(true);
    }
    const saved = await call(admin.principal).admin.workflows.drafts.save({
      draftId: draft.publicId, expectedVersion: loaded.rowVersion, name: "Long keys", definition: { ...loaded.definition, stages: [...stages, once, twice] },
    });
    const persisted = (await mod.workflows.getDraft(draft.publicId)).definition.stages as Record<string, unknown>[];
    expect(persisted.slice(-2)).toEqual([stripStageDefaults(once), stripStageDefaults(twice)]);
    expect(saved.issues.filter((issue) => /^stages\.\d+\.(key|questions\.\d+\.key)$/.test(issue.path))).toEqual([]);
  });

  it("a second administrator's stale save is refused with CONFLICT and does not overwrite the first", async () => {
    const other = await insertUser(h, t.db, { role: "admin", stepUp: true });
    const draft = await call(admin.principal).admin.workflows.drafts.create({ from: "phases", workflowKey: "inc27_race", name: "Race" });
    const base = await mod.workflows.getDraft(draft.publicId);
    await call(admin.principal).admin.workflows.drafts.save({ draftId: draft.publicId, expectedVersion: base.rowVersion, name: "First editor", definition: base.definition });
    await expect(call(other.principal).admin.workflows.drafts.save({ draftId: draft.publicId, expectedVersion: base.rowVersion, name: "Second editor", definition: base.definition }))
      .rejects.toMatchObject({ code: "CONFLICT" });
    const after = await mod.workflows.getDraft(draft.publicId);
    expect(after.name).toBe("First editor");
    expect(after.rowVersion).toBe(base.rowVersion + 1);
  });
});

describe("Increment 27 (§6.6, C10, L-27d, N-27t): admin.workflows.compareVersions", () => {
  /** Publishes a phases workflow twice (v2 changes the first phase) and leaves an open draft (changes it again). */
  async function threeSnapshots(workflowKey: string) {
    const api = call(admin.principal).admin.workflows;
    const d1 = await api.drafts.create({ from: "phases", workflowKey, name: `Compare ${workflowKey}` });
    const p1 = await api.drafts.publish({ draftId: d1.publicId, expectedVersion: d1.rowVersion, makeDefault: false });
    const listed1 = await mod.workflows.listVersions(p1.workflowPublicId);
    const v1 = listed1.versions[0]!.publicId;
    const editStage0 = async (patch: Record<string, unknown>) => {
      const created = await api.drafts.create({ from: "copy", copyVersionId: v1, workflowId: p1.workflowPublicId });
      const loaded = await mod.workflows.getDraft(created.publicId);
      const stages = structuredClone(loaded.definition.stages ?? []) as Record<string, unknown>[];
      stages[0] = { ...stages[0], ...patch };
      const saved = await api.drafts.save({ draftId: created.publicId, expectedVersion: loaded.rowVersion, name: loaded.name, definition: { ...loaded.definition, stages } });
      return { draftId: created.publicId, rowVersion: saved.rowVersion };
    };
    const second = await editStage0({ customerLabel: "Renamed phase", content: { markdown: "x".repeat(2000) } });
    await api.drafts.publish({ draftId: second.draftId, expectedVersion: second.rowVersion, makeDefault: false });
    const v2 = (await mod.workflows.listVersions(p1.workflowPublicId)).versions.find((v) => v.versionNumber === 2)!.publicId;
    const open = await editStage0({ customerLabel: "Draft label", disabled: true });
    return { workflowId: p1.workflowPublicId, v1, v2, draftId: open.draftId };
  }

  it("compares two versions and a version with the open draft, capped, with public IDs only", async () => {
    const w = await threeSnapshots("inc27_cmp_a");
    const api = call(admin.principal).admin.workflows;
    const versions = await api.compareVersions({ workflowId: w.workflowId, fromVersionId: w.v1, toVersionId: w.v2 });
    expect(versions).toMatchObject({ workflowId: w.workflowId, fromVersionId: w.v1, fromVersionNumber: 1, toVersionId: w.v2, toVersionNumber: 2, toDraftId: null, truncated: false });
    const changed = versions.stages.find((stage) => stage.kind === "changed")!;
    const label = changed.changes.find((c) => c.field === "customerLabel")!;
    expect(label.after).toBe("Renamed phase");
    const markdown = changed.changes.find((c) => c.field === "content.markdown")!;
    expect(Array.from(markdown.after!).length).toBeLessThanOrEqual(500);
    expect(versions.summary.changed).toBe(1);

    const draft = await api.compareVersions({ workflowId: w.workflowId, fromVersionId: w.v1, toDraftId: w.draftId });
    expect(draft).toMatchObject({ toDraftId: w.draftId, toVersionId: null, toVersionNumber: null, omittedDraftStages: 0 });
    expect(draft.summary.disabledChanged).toBe(1);

    for (const result of [versions, draft]) {
      const wire = JSON.stringify(result);
      expect(new TextEncoder().encode(wire).length).toBeLessThanOrEqual(128 * 1024);
      expect(wire).not.toMatch(/@/);
      expect(wire).not.toMatch(/"(id|workflowRowId|versionRowId|userId|updatedByUserId)":/);
    }
  });

  it("L-27u: a change beyond character 500 is still reported as changed, with both truncation flags passed through", async () => {
    const w = await threeSnapshots("inc27_cmp_tail");
    const api = call(admin.principal).admin.workflows;
    const created = { publicId: w.draftId }; // the workflow's one open draft
    const loaded = await mod.workflows.getDraft(created.publicId);
    const stages = structuredClone(loaded.definition.stages ?? []) as Record<string, unknown>[];
    // Same first 1,999 characters as v2; only the last one differs, far past the 500-character display cap.
    stages[0] = { ...stages[0], customerLabel: "Renamed phase", content: { markdown: `${"x".repeat(1999)}y` } };
    delete stages[0]!.disabled;
    await api.drafts.save({ draftId: created.publicId, expectedVersion: loaded.rowVersion, name: loaded.name, definition: { ...loaded.definition, stages } });
    const result = await api.compareVersions({ workflowId: w.workflowId, fromVersionId: w.v2, toDraftId: created.publicId });
    const changed = result.stages.find((stage) => stage.kind === "changed")!;
    expect(changed).toBeDefined();
    const markdown = changed.changes.find((c) => c.field === "content.markdown")!;
    expect(markdown).toMatchObject({ beforeTruncated: true, afterTruncated: true });
    expect(Array.from(markdown.before!).length).toBeLessThanOrEqual(500);
    expect(Array.from(markdown.after!).length).toBeLessThanOrEqual(500);
    expect(markdown.before).toBe(markdown.after); // the visible prefixes are equal, yet the field is reported as changed
    expect(result.summary.changed).toBe(1);
  });

  it("a draft phase without statuses (a fresh clone) still compares; nothing that fails to parse is echoed", async () => {
    const w = await threeSnapshots("inc27_cmp_b");
    const loaded = await mod.workflows.getDraft(w.draftId);
    const stages = [...(loaded.definition.stages ?? [])] as Record<string, unknown>[];
    stages.push({ ...stages[0], key: "fresh_clone", statusKeys: [] }, { key: "broken_phase", customerLabel: "Synthetic secret-looking text" });
    await call(admin.principal).admin.workflows.drafts.save({ draftId: w.draftId, expectedVersion: loaded.rowVersion, name: loaded.name, definition: { ...loaded.definition, stages } });
    const result = await call(admin.principal).admin.workflows.compareVersions({ workflowId: w.workflowId, fromVersionId: w.v1, toDraftId: w.draftId });
    expect(result.stages.find((stage) => stage.stageKey === "fresh_clone")?.kind).toBe("added");
    expect(result.omittedDraftStages).toBe(1);
    expect(JSON.stringify(result)).not.toContain("Synthetic secret-looking text");
  });

  it("N-27az: a draft whose phases ALL fail to parse is compared with no phases, never a list derived from its statuses", async () => {
    const w = await threeSnapshots("inc27_cmp_nz");
    const loaded = await mod.workflows.getDraft(w.draftId);
    const brokenKey = (n: string) => `broken_${n}`;
    const broken = [{ key: brokenKey("one"), customerLabel: "Unparseable one" }, { key: brokenKey("two"), customerLabel: "Unparseable two" }];
    await call(admin.principal).admin.workflows.drafts.save({ draftId: w.draftId, expectedVersion: loaded.rowVersion, name: loaded.name, definition: { ...loaded.definition, stages: broken } });
    const result = await call(admin.principal).admin.workflows.compareVersions({ workflowId: w.workflowId, fromVersionId: w.v1, toDraftId: w.draftId });
    expect(result.omittedDraftStages).toBe(2);
    // Every v1 phase is reported removed; nothing is added, kept or derived on the draft side.
    expect(result.stages.length).toBeGreaterThan(0);
    expect(result.stages.every((stage) => stage.kind === "removed")).toBe(true);
    expect(result.summary).toMatchObject({ added: 0, changed: 0, unchanged: 0, reordered: 0 });
    expect(JSON.stringify(result)).not.toContain("Unparseable");
  });

  it("N-27al: a phase that does not fit the 128 KiB diff budget is passed through with changesTruncated and truncated", async () => {
    const w = await threeSnapshots("inc27_cmp_big");
    const loaded = await mod.workflows.getDraft(w.draftId);
    const template = (loaded.definition.stages ?? [])[0] as Record<string, unknown>;
    const wide = "\u{1F4E6}".repeat(900); // 4 UTF-8 bytes per character; capped at 500 characters per field
    const stages = Array.from({ length: 20 }, (_, i) => ({
      ...template,
      key: `big_${i}`,
      customerLabel: `Big ${i}`,
      staffLabel: `Big staff ${i}`,
      content: { markdown: wide },
      decisionMessage: wide.slice(0, 900),
    }));
    await call(admin.principal).admin.workflows.drafts.save({ draftId: w.draftId, expectedVersion: loaded.rowVersion, name: loaded.name, definition: { ...loaded.definition, stages } });
    const result = await call(admin.principal).admin.workflows.compareVersions({ workflowId: w.workflowId, fromVersionId: w.v1, toDraftId: w.draftId });
    expect(result.omittedDraftStages).toBe(0);
    expect(result.truncated).toBe(true);
    const cut = result.stages.find((stage) => stage.changesTruncated === true);
    expect(cut).toBeDefined();
    const body = { stages: result.stages, summary: result.summary, truncated: result.truncated };
    expect(new TextEncoder().encode(JSON.stringify(body)).length).toBeLessThanOrEqual(128 * 1024);
  });

  it("refuses targets of another workflow, unknown IDs and new-workflow drafts with NOT_FOUND, before reading payloads", async () => {
    const a = await threeSnapshots("inc27_cmp_c");
    const b = await threeSnapshots("inc27_cmp_d");
    const api = call(admin.principal).admin.workflows;
    const unknown = "01JZZZZZZZZZZZZZZZZZZZZZZZ";
    const newWorkflowDraft = await api.drafts.create({ from: "blank", workflowKey: "inc27_cmp_new", name: "New" });
    const refusals = [
      { workflowId: unknown, fromVersionId: a.v1, toVersionId: a.v2 },
      { workflowId: a.workflowId, fromVersionId: b.v1, toVersionId: a.v2 },
      { workflowId: a.workflowId, fromVersionId: a.v1, toVersionId: b.v2 },
      { workflowId: a.workflowId, fromVersionId: a.v1, toDraftId: b.draftId },
      { workflowId: a.workflowId, fromVersionId: a.v1, toDraftId: newWorkflowDraft.publicId },
      { workflowId: a.workflowId, fromVersionId: unknown, toVersionId: a.v2 },
    ];
    for (const input of refusals) {
      await expect(api.compareVersions(input)).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
  });

  it("is full-administrator only with workflows.manage, takes exactly one target, and its input is strict", async () => {
    const w = await threeSnapshots("inc27_cmp_e");
    await expect(call(staff.principal).admin.workflows.compareVersions({ workflowId: w.workflowId, fromVersionId: w.v1, toVersionId: w.v2 }))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(call(null).admin.workflows.compareVersions({ workflowId: w.workflowId, fromVersionId: w.v1, toVersionId: w.v2 }))
      .rejects.toMatchObject({ code: "UNAUTHORIZED" });
    const api = call(admin.principal).admin.workflows;
    await expect(api.compareVersions({ workflowId: w.workflowId, fromVersionId: w.v1 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(api.compareVersions({ workflowId: w.workflowId, fromVersionId: w.v1, toVersionId: w.v2, toDraftId: w.draftId })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(api.compareVersions({ workflowId: w.workflowId, fromVersionId: w.v1, toVersionId: w.v2, extra: 1 } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // N-27t: its own "expensive" budget; a refused budget stops it before any work.
    h.rateLimiter.calls.length = 0;
    await api.compareVersions({ workflowId: w.workflowId, fromVersionId: w.v1, toVersionId: w.v2 });
    expect(h.rateLimiter.calls.map((c) => c.category)).toContain("expensive");
    h.rateLimiter.blocked.add("expensive");
    try {
      await expect(api.compareVersions({ workflowId: w.workflowId, fromVersionId: w.v1, toVersionId: w.v2 })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    } finally {
      h.rateLimiter.blocked.delete("expensive");
    }
  });
});

describe("STAGE_PRODUCTION_INTAKE_MISSING publish warning (L-P1)", () => {
  const noIntakeDraft = (): WorkflowDraftDefinition => ({
    states: [
      { key: "awaiting_payment", label: "Awaiting payment", customerLabel: "Awaiting payment", kind: "initial", tone: "info" },
      { key: "processing", label: "Processing", customerLabel: "Processing", kind: "active", tone: "info" },
      { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal", tone: "success" },
    ],
    transitions: [
      { from: "awaiting_payment", to: "processing", allowedBy: ["staff", "admin"], notifyCustomer: true, requiresNote: false },
      { from: "processing", to: "completed", allowedBy: ["staff", "admin"], notifyCustomer: true, requiresNote: false },
    ],
    stages: [
      {
        key: "payment",
        staffLabel: "Payment",
        customerLabel: "Payment",
        statusKeys: ["awaiting_payment"],
        progression: "next",
        completesOn: "payment",
        actions: {},
        adminTasks: [],
        folders: { documents: "Payment", audio: "Payment/Audio" },
      },
      {
        key: "fulfillment",
        staffLabel: "Fulfillment",
        customerLabel: "Fulfillment",
        statusKeys: ["processing", "completed"],
        progression: "next",
        completesOn: "manual",
        actions: {},
        adminTasks: [],
        folders: { documents: "Fulfillment", audio: "Fulfillment/Audio" },
      },
    ],
  });

  it("emits a non-blocking warning when production webhooks are enabled and no intake phase exists", () => {
    const issues = validateDraft(noIntakeDraft(), { productionEnabled: true });
    expect(issues.filter((i) => i.severity === "error")).toEqual([]);
    const warn = issues.find((i) => i.code === "STAGE_PRODUCTION_INTAKE_MISSING");
    expect(warn).toMatchObject({
      severity: "warning",
      code: "STAGE_PRODUCTION_INTAKE_MISSING",
      path: "stages",
    });
    expect(warn?.message).toMatch(/automatic Phase II \(P201\).*will not queue/i);
    expect(warn?.message).toMatch(/manual Phase II \(P201\).*skip/i);
  });

  it("omits the warning when production webhooks are disabled or a submit_lock intake phase exists", () => {
    expect(validateDraft(noIntakeDraft(), { productionEnabled: false }).some((i) => i.code === "STAGE_PRODUCTION_INTAKE_MISSING")).toBe(false);
    expect(validateDraft(noIntakeDraft()).some((i) => i.code === "STAGE_PRODUCTION_INTAKE_MISSING")).toBe(false);

    const withSubmitLock = noIntakeDraft();
    withSubmitLock.stages![1] = {
      ...withSubmitLock.stages![1]!,
      key: "custom_intake",
      statusKeys: ["processing"],
      progression: "submit_lock",
      completesOn: "customer",
      actions: { uploadDocuments: true },
    };
    withSubmitLock.stages!.push({
      key: "done",
      staffLabel: "Done",
      customerLabel: "Done",
      statusKeys: ["completed"],
      progression: "next",
      completesOn: "manual",
      actions: {},
      adminTasks: [],
      folders: { documents: "Done", audio: "Done/Audio" },
    });
    expect(validateDraft(withSubmitLock, { productionEnabled: true }).some((i) => i.code === "STAGE_PRODUCTION_INTAKE_MISSING")).toBe(false);
  });

  it("emits STAGE_PRODUCTION_INTAKE_MISSING when the only intake phase is disabled (Increment 27)", () => {
    const disabledIntake = noIntakeDraft();
    disabledIntake.stages![1] = {
      ...disabledIntake.stages![1]!,
      progression: "submit_lock",
      disabled: true,
    };
    const issues = validateDraft(disabledIntake, { productionEnabled: true });
    expect(issues.some((i) => i.severity === "warning" && i.code === "STAGE_PRODUCTION_INTAKE_MISSING")).toBe(true);
  });
});
