/**
 * Increment 11 (D1/D2): orders.getOrderFolderPlanSource and the extended getOrderFileFolderRouting against real
 * MySQL (pinned version only), plus the WORKFLOW_FOLDER_INVALID route A depth rule.
 * All data SYNTHETIC (Zeus Greene, RPCUS-A1B2CJJG5, project "Ice Queen"). Not verified against a real tenant.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { resolveOrderFolderPlan, phaseFolderFor } from "../../../shared/orderFolderPlan.js";
import { createTestDeps, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { ulid } from "../../core/ids.js";
import { createOrdersModule, type OrdersModule } from "./index.js";
import { orders, orderWorkflows, orderWorkflowVersions } from "./schema.js";
import { STANDARD_V3_DEFINITION } from "./stageModel.js";
import { fakeIdentity, insertUser, ordersTestSchema, type TestUser } from "./testSupport.js";
import { toDraft, validateDraft } from "./workflowDesign.js";
import { workflowDefinitionSchema, type WorkflowDefinition } from "./workflowTypes.js";

const CONN_A = "01JAAAAAAAAAAAAAAAAAAAAAAA";
const CONN_B = "01JBBBBBBBBBBBBBBBBBBBBBBB";
const values = { customer_ref: "RPCUS-A1B2CJJG5", order_ref: "RP-ICE-0001", order_name: "Ice Queen", customer_folder: "Zeus Greene", order_number: "RP-ICE-0001" };

let t: TestDb;
let h: TestHarness;
let mod: OrdersModule;
let admin: TestUser;
let customer: TestUser;

const v3 = (): WorkflowDefinition =>
  workflowDefinitionSchema.parse({
    ...STANDARD_V3_DEFINITION,
    stages: STANDARD_V3_DEFINITION.stages!.map((stage) =>
      stage.key === "phase_1_intake"
        ? { ...stage, folders: { documents: "Intake/{order_number}/Docs", audio: "Intake/Audio/{yyyy}" }, fileSync: { originals: CONN_A, conversionStaging: CONN_B, intakeDelivery: CONN_A } }
        : stage),
  });
const v2 = (): WorkflowDefinition => {
  const { stages: _stages, ...rest } = STANDARD_V3_DEFINITION;
  return workflowDefinitionSchema.parse({
    ...rest,
    phases: [{ key: "prep", label: "Preparation" }],
    states: rest.states.map((state) => (state.key === "intake_open" || state.key === "in_review" ? { ...state, phase: "prep" } : state)),
  });
};

async function pinned(definition: WorkflowDefinition, statusKey = "intake_open") {
  const [workflow] = await t.db.insert(orderWorkflows).values({ publicId: ulid(), workflowKey: `wf_${ulid().toLowerCase().slice(-10)}`, name: "Ice Queen folders" }).$returningId();
  const [version] = await t.db.insert(orderWorkflowVersions).values({ publicId: ulid(), workflowId: workflow!.id, versionNumber: 1, createdByUserId: admin.id, definition }).$returningId();
  const orderId = ulid();
  await t.db.insert(orders).values({
    publicId: orderId, reference: orderId, projectName: "Ice Queen", ownerUserId: customer.id, workflowVersionId: version!.id,
    statusKey, subtotalMinor: 1000, totalMinor: 1000, currency: "USD", paymentState: "unpaid",
  });
  return { orderId, versionId: version!.id, workflowId: workflow!.id };
}

beforeAll(async () => {
  t = await createTestDb({ schema: ordersTestSchema });
  h = createTestDeps({ db: t.db });
  mod = createOrdersModule(h.deps);
  Object.assign(h.services, { orders: mod, identity: fakeIdentity(h, t.db) });
  admin = await insertUser(h, t.db, { role: "admin", stepUp: true });
  customer = await insertUser(h, t.db);
}, 120_000);

afterAll(async () => {
  await t?.cleanup();
});

describe("orders.getOrderFolderPlanSource", () => {
  it("returns null for an unknown order", async () => {
    expect(await mod.getOrderFolderPlanSource({ orderPublicId: ulid() }, t.db)).toBeNull();
  });

  it("format 3: reads the PINNED version (later versions ignored), stage folders and selected destinations", async () => {
    const { orderId, workflowId } = await pinned(v3());
    // A newer version of the same workflow must not leak into the order's plan.
    await t.db.insert(orderWorkflowVersions).values({ publicId: ulid(), workflowId, versionNumber: 2, createdByUserId: admin.id, definition: workflowDefinitionSchema.parse({ ...v3(), storageFolder: "Other/{phase}" }) });
    const source = (await t.db.transaction((tx) => mod.getOrderFolderPlanSource({ orderPublicId: orderId }, tx)))!;
    expect(source.format).toBe(3);
    expect(source.template).toBe("customers/{customer_ref}/orders/{order_ref}/{phase}");
    const intake = source.phases.find((phase) => phase.key === "phase_1_intake")!;
    expect(intake).toMatchObject({ literal: false, folders: { documents: "Intake/{order_number}/Docs", audio: "Intake/Audio/{yyyy}" } });
    expect(intake.fileSync).toEqual([CONN_A, CONN_B]);
    const plan = resolveOrderFolderPlan(source, values);
    expect(plan.orderFiles).toContainEqual(["customers", "RPCUS-A1B2CJJG5", "orders", "RP-ICE-0001", "Intake", "RP-ICE-0001", "Docs"]);
    expect(plan.orderFiles).toContainEqual(["customers", "RPCUS-A1B2CJJG5", "orders", "RP-ICE-0001", "Intake", "Audio"]);
    expect(plan.orderFiles).toContainEqual(["customers", "RPCUS-A1B2CJJG5", "orders", "RP-ICE-0001", "phase_2_synthesis", "Docs"]);
    expect(plan.managed).toEqual([
      { connectionPublicId: CONN_A, paths: [["Intake", "RP-ICE-0001", "Docs"], ["Intake", "Audio"]], skippedInvalid: 0 },
      { connectionPublicId: CONN_B, paths: [["Intake", "RP-ICE-0001", "Docs"], ["Intake", "Audio"]], skippedInvalid: 0 },
    ]);
  });

  it("format 2: legacy phase labels as literal segments, loose statuses as their own phase", async () => {
    const { orderId } = await pinned(v2());
    const source = (await mod.getOrderFolderPlanSource({ orderPublicId: orderId }, t.db))!;
    expect(source.format).toBe(2);
    expect(source.phases.map((phase) => phase.label)).toContain("Preparation");
    expect(source.phases.every((phase) => phase.literal && phase.fileSync.length === 0)).toBe(true);
    expect(resolveOrderFolderPlan(source, values).managed).toEqual([]);
    expect(phaseFolderFor(source, { statusKey: "in_review", kind: "audio" }, values)).toEqual(["Preparation"]);
  });
});

describe("getOrderFileFolderRouting (D2)", () => {
  it("returns the phase folder of the file's stageKey, else the phase owning its status, per kind", async () => {
    const { orderId } = await pinned(v3());
    const route = (input: { statusKey: string; stageKey?: string | null; kind?: "documents" | "audio" }) =>
      t.db.transaction((tx) => mod.getOrderFileFolderRouting({ orderPublicId: orderId, slotKey: null, ...input }, tx));
    const byStatus = (await route({ statusKey: "intake_open", kind: "audio" }))!;
    expect(byStatus).toMatchObject({ phaseKey: "phase_1_intake", phaseFolder: ["Intake", "Audio", "{yyyy}"], workflowTemplate: null, slotTemplate: null });
    expect(byStatus.phaseLabel).toBeTruthy();
    expect(phaseFolderFor(byStatus.source, { statusKey: "intake_open", kind: "audio" }, { ...values, yyyy: "2026" })).toEqual(["Intake", "Audio", "2026"]);
    expect(await route({ statusKey: "intake_open", stageKey: "phase_2_synthesis" })).toMatchObject({ phaseKey: "phase_2_synthesis", phaseFolder: ["{phase_key}", "Docs"] });
    // Canceled sits outside every phase: no phase folder, the worker keeps "unphased".
    expect(await route({ statusKey: "canceled" })).toMatchObject({ phaseKey: null, phaseFolder: null });
    expect(await mod.getOrderFileFolderRouting({ orderPublicId: ulid(), statusKey: "x", slotKey: null }, t.db as never)).toBeNull();
  });

  it("formats 1/2: the phase folder is the phase label; derived phases also fill phaseLabel", async () => {
    const { orderId } = await pinned(v2(), "in_progress");
    const loose = (await t.db.transaction((tx) => mod.getOrderFileFolderRouting({ orderPublicId: orderId, statusKey: "in_progress", slotKey: null }, tx)))!;
    expect(loose).toMatchObject({ phaseKey: "in_progress", phaseFolder: ["Synthesis"], phaseLabel: "Synthesis" });
    const legacy = (await t.db.transaction((tx) => mod.getOrderFileFolderRouting({ orderPublicId: orderId, statusKey: "intake_open", slotKey: null }, tx)))!;
    expect(legacy).toMatchObject({ phaseKey: "prep", phaseFolder: ["Preparation"], phaseLabel: "Preparation" });
    const row = (await t.db.select({ statusKey: orders.statusKey }).from(orders).where(eq(orders.publicId, orderId)))[0];
    expect(row?.statusKey).toBe("in_progress");
  });
});

describe("WORKFLOW_FOLDER_INVALID route A depth (D1)", () => {
  const issues = (definition: WorkflowDefinition) => validateDraft(toDraft(definition)).filter((issue) => issue.code === "WORKFLOW_FOLDER_INVALID");

  it("flags a format-3 default folder that exceeds 8 parts with the longest phase folder", () => {
    const deep = workflowDefinitionSchema.parse({
      ...v3(),
      stages: v3().stages!.map((stage) => (stage.key === "phase_3_review" ? { ...stage, customerLabel: "Review", staffLabel: "Review", folders: { documents: "a/b/c/d/e", audio: "A" } } : stage)),
    });
    const position = deep.stages!.findIndex((stage) => stage.key === "phase_3_review") + 1;
    const found = issues(deep);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ path: "storageFolder", severity: "error" });
    // N-27ca: the phase is named like every other phase issue (position and checked label).
    expect(found[0]!.message).toBe(`Default storage folder: with the Document folder of Phase ${position} (Review) in place of {phase}, the path has 9 parts; use at most 8. Shorten the default storage folder or that phase folder.`);
  });

  it("accepts the standard workflow, templates without {phase}, and formats 1/2", () => {
    expect(issues(v3())).toEqual([]);
    expect(issues(workflowDefinitionSchema.parse({ ...v3(), storageFolder: "Orders/{order_ref}", stages: v3().stages!.map((stage) => ({ ...stage, folders: { documents: "a/b/c/d/e/f", audio: "A" } })) }))).toEqual([]);
    expect(issues(v2())).toEqual([]);
  });
});

describe("WORKFLOW_FOLDER_SHARED warning (security ruling)", () => {
  const MESSAGE = "Orders on this workflow will share folders because the path has no {order_ref}. Add {order_ref} to keep each order in its own folder.";
  const shared = (definition: WorkflowDefinition) => validateDraft(toDraft(definition)).filter((issue) => issue.code === "WORKFLOW_FOLDER_SHARED");

  it("warns (never errors) for a workflow or slot template without {order_ref}, in every format", () => {
    for (const base of [v3(), v2()]) {
      const found = shared(workflowDefinitionSchema.parse({ ...base, storageFolder: "Projects/{order_name}/{phase}" }));
      expect(found).toEqual([{ severity: "warning", code: "WORKFLOW_FOLDER_SHARED", path: "storageFolder", message: MESSAGE }]);
    }
    const withSlot = workflowDefinitionSchema.parse({
      ...v2(),
      states: v2().states.map((state) => (state.key === "intake_open"
        ? { ...state, requirements: { uploads: [{ key: "brief", label: "Brief", kind: "document", minCount: 1, maxCount: 1, allowedTypes: ["pdf"], uploadedBy: ["customer"], storageFolder: "Briefs/{slot}" }], acknowledgements: [] } }
        : state)),
    });
    const slot = shared(withSlot);
    expect(slot).toHaveLength(1);
    expect(slot[0]).toMatchObject({ severity: "warning", path: expect.stringMatching(/^states\.\d+\.requirements\.uploads\.0\.storageFolder$/u) });
    expect(slot[0]!.message.endsWith(MESSAGE)).toBe(true);
  });

  it("stays quiet for the default folder and any template with {order_ref}", () => {
    expect(shared(v3())).toEqual([]);
    expect(shared(workflowDefinitionSchema.parse({ ...v2(), storageFolder: "Projects/{order_ref}-{order_name}/{phase}" }))).toEqual([]);
  });
});

describe("increment 13 ports (D4, D6)", () => {
  it("listOrderIdsForFolders / countOrderIdsForFolders: live only, open = not terminal in the pinned version, watermark", async () => {
    const before = await mod.countOrderIdsForFolders(t.db);
    const open = await pinned(v3(), "intake_open");
    const done = await pinned(v3(), "completed");
    const canceled = await pinned(v2(), "canceled");
    const trashed = await pinned(v3(), "intake_open");
    const purged = await pinned(v3(), "in_review");
    await t.db.update(orders).set({ trashedAt: h.clock.now() }).where(eq(orders.publicId, trashed.orderId));
    await t.db.update(orders).set({ purgedAt: h.clock.now() }).where(eq(orders.publicId, purged.orderId));
    const ids = new Map<string, number>();
    for (const row of await t.db.select({ id: orders.id, publicId: orders.publicId }).from(orders)) ids.set(row.publicId, row.id);

    const after = await mod.countOrderIdsForFolders(t.db);
    expect(after.all - before.all).toBe(3);
    expect(after.open - before.open).toBe(1);
    expect(after.upperOrderId).toBe(ids.get(canceled.orderId));

    const all = await mod.listOrderIdsForFolders({ afterId: 0, limit: 200, scope: "all" }, t.db);
    const mine = (rows: { publicId: string }[]) => rows.map((row) => row.publicId).filter((id) => [open, done, canceled, trashed, purged].some((o) => o.orderId === id));
    expect(mine(all)).toEqual([open.orderId, done.orderId, canceled.orderId]);
    expect(all.map((row) => row.id)).toEqual([...all.map((row) => row.id)].sort((a, b) => a - b));
    expect(mine(await mod.listOrderIdsForFolders({ afterId: 0, limit: 200, scope: "open" }, t.db))).toEqual([open.orderId]);
    // Re-check one order in scope after locking it (storage pattern): afterId = id − 1, throughId = id.
    const id = ids.get(done.orderId)!;
    expect(await mod.listOrderIdsForFolders({ afterId: id - 1, throughId: id, limit: 1, scope: "all" }, t.db)).toEqual([{ id, publicId: done.orderId }]);
    expect(await mod.listOrderIdsForFolders({ afterId: id - 1, throughId: id, limit: 1, scope: "open" }, t.db)).toEqual([]);
    // Per-order re-check (one row + its pinned version).
    expect(await mod.isOrderInFolderScope({ orderId: id, scope: "all" }, t.db)).toBe(true);
    expect(await mod.isOrderInFolderScope({ orderId: id, scope: "open" }, t.db)).toBe(false);
    expect(await mod.isOrderInFolderScope({ orderId: ids.get(open.orderId)!, scope: "open" }, t.db)).toBe(true);
    expect(await mod.isOrderInFolderScope({ orderId: ids.get(trashed.orderId)!, scope: "all" }, t.db)).toBe(false);
    expect(await mod.isOrderInFolderScope({ orderId: ids.get(purged.orderId)!, scope: "all" }, t.db)).toBe(false);
    expect(await mod.isOrderInFolderScope({ orderId: 0, scope: "all" }, t.db)).toBe(false);
    expect(await mod.orderMatchesFolderScope({ workflowVersionId: done.versionId, statusKey: "completed" }, "open", t.db)).toBe(false);
    expect(await mod.orderMatchesFolderScope({ workflowVersionId: done.versionId, statusKey: "completed" }, "all", t.db)).toBe(true);
    expect(await mod.orderMatchesFolderScope({ workflowVersionId: open.versionId, statusKey: "intake_open" }, "open", t.db)).toBe(true);
    // Watermark and paging: never past throughId; limit clamps to 1..200.
    const first = ids.get(open.orderId)!;
    expect(await mod.listOrderIdsForFolders({ afterId: first, throughId: first, limit: 50, scope: "all" }, t.db)).toEqual([]);
    expect(await mod.listOrderIdsForFolders({ afterId: 0, limit: 0, scope: "all" }, t.db)).toHaveLength(1);
  });

  it("listWorkflowFolderSummaries: published workflows with base, anchor flags and phase folders", async () => {
    const [draftOnly] = await t.db.insert(orderWorkflows).values({ publicId: ulid(), workflowKey: `wf_${ulid().toLowerCase().slice(-10)}`, name: "Ice Queen draft only" }).$returningId();
    const make = async (name: string, definition: WorkflowDefinition) => {
      const [workflow] = await t.db.insert(orderWorkflows).values({ publicId: ulid(), workflowKey: `wf_${ulid().toLowerCase().slice(-10)}`, name }).$returningId();
      const [version] = await t.db.insert(orderWorkflowVersions).values({ publicId: ulid(), workflowId: workflow!.id, versionNumber: 1, createdByUserId: admin.id, definition }).$returningId();
      await t.db.update(orderWorkflows).set({ currentVersionId: version!.id }).where(eq(orderWorkflows.id, workflow!.id));
      return (await t.db.select({ publicId: orderWorkflows.publicId }).from(orderWorkflows).where(eq(orderWorkflows.id, workflow!.id)))[0]!.publicId;
    };
    const v3Id = await make("Ice Queen phases", v3());
    const v2Id = await make("Ice Queen classic", workflowDefinitionSchema.parse({ ...v2(), storageFolder: "Projects/{order_name}/{phase}" }));
    const list = await mod.listWorkflowFolderSummaries(t.db);
    expect(list.some((row) => row.name === "Ice Queen draft only")).toBe(false);
    expect(draftOnly).toBeDefined();
    const three = list.find((row) => row.workflowPublicId === v3Id)!;
    expect(three).toMatchObject({ name: "Ice Queen phases", format: 3, storageFolderBase: "customers/{customer_ref}/orders/{order_ref}", hasOrderRef: true, hasOrderToken: true });
    expect(three.phases.find((phase) => phase.key === "phase_1_intake")).toMatchObject({ documents: "Intake/{order_number}/Docs", audio: "Intake/Audio/{yyyy}" });
    expect(three.phases.find((phase) => phase.key === "phase_2_synthesis")).toMatchObject({ documents: "phase_2_synthesis/Docs", audio: "phase_2_synthesis/Audio" });
    const two = list.find((row) => row.workflowPublicId === v2Id)!;
    expect(two).toMatchObject({ format: 2, storageFolderBase: "Projects/{order_name}", hasOrderRef: false, hasOrderToken: true });
    expect(two.phases.find((phase) => phase.key === "prep")).toEqual({ key: "prep", label: "Preparation", documents: "Preparation", audio: "Preparation" });
    // Ordered by name (MySQL collation), so the classic workflow comes before the phases one.
    expect(list.findIndex((row) => row.workflowPublicId === v2Id)).toBeLessThan(list.findIndex((row) => row.workflowPublicId === v3Id));
    expect(list.length).toBeLessThanOrEqual(100);
  });
});

