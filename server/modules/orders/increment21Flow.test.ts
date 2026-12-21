/**
 * Increment 21 (T2–T5): the customer's order button and Start order, forward transitions, phases the customer
 * completes, the team-review exit guard, and restoring a workflow version. All data SYNTHETIC.
 */
import { expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDeps } from "../../../tests/helpers/fakes.js";
import { createTestDb } from "../../../tests/helpers/testDb.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { SessionPrincipal } from "../../core/types.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { createOrdersModule } from "./index.js";
import { ordersRouter } from "./router.js";
import { orderGrants, orderPhaseLocks, orders, orderStatusHistory, orderStageProgress, orderWorkflowDrafts, orderWorkflows, orderWorkflowVersions } from "./schema.js";
import { STANDARD_V3_DEFINITION } from "./stageModel.js";
import { fakeIdentity, idemKey, insertUser, ordersTestSchema } from "./testSupport.js";
import { workflowDefinitionSchema, type WorkflowDefinition } from "./workflowTypes.js";
import { customerOrderAction } from "./customerOrderAction.js";
import { toDraft, validateDraft } from "./workflowDesign.js";

async function setup() {
  const db = await createTestDb({ schema: ordersTestSchema });
  const h = createTestDeps({ db: db.db });
  const mod = createOrdersModule(h.deps);
  Object.assign(h.services, { orders: mod, identity: fakeIdentity(h, db.db) });
  const admin = await insertUser(h, db.db, { role: "admin", stepUp: true });
  const staff = await insertUser(h, db.db, { role: "staff" });
  const customer = await insertUser(h, db.db);
  const outsider = await insertUser(h, db.db);
  const member = await insertUser(h, db.db);
  const caller = createCallerFactory(ordersRouter);
  const as = (session: SessionPrincipal) => caller({ services: h.services, session, request: newRequestContext("test"), transport: { issue() {}, clear() {} } });

  async function workflowWith(definition: WorkflowDefinition, versionNumber = 1, workflowId?: number) {
    let id = workflowId;
    if (id === undefined) {
      const [workflow] = await db.db.insert(orderWorkflows).values({ publicId: ulid(), workflowKey: `wf_${ulid().slice(-8).toLowerCase()}`, name: "Synthetic" }).$returningId();
      id = workflow!.id;
    }
    const publicId = ulid();
    const [version] = await db.db
      .insert(orderWorkflowVersions)
      .values({ publicId, workflowId: id, versionNumber, createdByUserId: admin.id, definition: definition as never })
      .$returningId();
    await db.db.update(orderWorkflows).set({ currentVersionId: version!.id }).where(eq(orderWorkflows.id, id));
    return { workflowId: id, versionId: version!.id, versionPublicId: publicId };
  }
  async function orderOn(versionId: number, statusKey: string) {
    const orderId = ulid();
    await db.db.insert(orders).values({
      publicId: orderId, reference: orderId, projectName: "Synthetic increment 21", ownerUserId: customer.id, workflowVersionId: versionId,
      statusKey, subtotalMinor: 1000, totalMinor: 1000, currency: "USD", paymentState: "paid",
    });
    return orderId;
  }
  return { db, h, mod, admin, staff, customer, outsider, member, as, workflowWith, orderOn };
}

it("T2: customerOrderAction picks Start, Continue, Open and View", () => {
  expect(customerOrderAction({ owner: true, terminal: false, attention: "customer_response", started: false })).toBe("start");
  expect(customerOrderAction({ owner: true, terminal: false, attention: "customer_response", started: true })).toBe("continue");
  expect(customerOrderAction({ owner: true, terminal: false, attention: "staff_review", started: true })).toBe("open");
  expect(customerOrderAction({ owner: false, terminal: false, attention: "customer_response", started: false })).toBe("open");
  expect(customerOrderAction({ owner: true, terminal: true, attention: "customer_response", started: false })).toBe("view");
});

it("T2: orders.start is owner-only and idempotent, and the list and detail show the order button", async () => {
  const s = await setup();
  try {
    const { versionId } = await s.workflowWith(workflowDefinitionSchema.parse(STANDARD_V3_DEFINITION));
    const orderId = await s.orderOn(versionId, "intake_open");
    await s.db.db.update(orders).set({ attention: "customer_response" }).where(eq(orders.publicId, orderId));
    const buyer = s.as(s.customer.principal);
    const item = async () => (await buyer.list({})).items.find((row) => row.publicId === orderId)!;
    expect((await item()).customerOrderAction).toBe("start");
    expect((await buyer.get({ orderId })).customerOrderAction).toBe("start");

    await expect(s.as(s.outsider.principal).start({ orderId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(s.as(s.staff.principal).start({ orderId })).rejects.toMatchObject({ code: "FORBIDDEN", cause: { reasonCode: "ORDER_OWNER_ONLY" } });
    // A non-owner order member (active contributor grant) sees "Open order" and may not start the order.
    const [orderRow] = await s.db.db.select({ id: orders.id }).from(orders).where(eq(orders.publicId, orderId));
    const grantPublicId = ulid();
    await s.db.db.insert(orderGrants).values({
      publicId: grantPublicId, orderId: orderRow!.id, granteeUserId: s.member.id, status: "active", role: "contributor",
      inviteeEmailEnc: s.h.deps.crypto.encrypt(s.member.email, `order_grants.invitee_email:${grantPublicId}`),
      inviteeEmailIndex: s.h.deps.crypto.blindIndex(s.member.email, "order_grants.invitee_email"),
    });
    const member = s.as(s.member.principal);
    expect((await member.get({ orderId })).customerOrderAction).toBe("open");
    expect((await member.list({})).items.find((row) => row.publicId === orderId)!.customerOrderAction).toBe("open");
    await expect(member.start({ orderId })).rejects.toMatchObject({ code: "FORBIDDEN", cause: { reasonCode: "OWNER_ONLY" } }); // refused by the order policy before the service check
    s.h.audit.clear();
    expect(await buyer.start({ orderId })).toEqual({ started: true, changed: true });
    expect(await buyer.start({ orderId })).toEqual({ started: true, changed: false });
    expect(s.h.audit.named("order.customer_started")).toEqual([expect.objectContaining({ attributes: expect.objectContaining({ workflow_format: 3 }) })]);
    expect((await item()).customerOrderAction).toBe("continue");
    expect((await buyer.get({ orderId })).customerOrderAction).toBe("continue");
    // The status never changes; staff see "open".
    expect((await s.db.db.select().from(orders).where(eq(orders.publicId, orderId)))[0]!.statusKey).toBe("intake_open");
    expect((await s.as(s.staff.principal).get({ orderId })).customerOrderAction).toBe("open");

    // Legacy: no stamp, but the customer already worked on a phase → "continue".
    const legacy = await s.orderOn(versionId, "intake_open");
    await s.db.db.update(orders).set({ attention: "customer_response" }).where(eq(orders.publicId, legacy));
    const [legacyRow] = await s.db.db.select().from(orders).where(eq(orders.publicId, legacy));
    await s.db.db.insert(orderStageProgress).values({ orderId: legacyRow!.id, workflowVersionId: versionId, stageKey: "phase_1_intake", state: "reopened", openedAt: new Date(), submittedByUserId: s.customer.id } as never);
    expect((await buyer.list({})).items.find((row) => row.publicId === legacy)!.customerOrderAction).toBe("continue");

    // The creation history row (as create() writes it: fromStatus null, the customer's role) does not count as started.
    const fresh = await s.orderOn(versionId, "intake_open");
    const [freshRow] = await s.db.db.select().from(orders).where(eq(orders.publicId, fresh));
    await s.db.db.update(orders).set({ attention: "customer_response" }).where(eq(orders.id, freshRow!.id));
    await s.db.db.insert(orderStatusHistory).values({
      publicId: ulid(), orderId: freshRow!.id, fromStatus: null, toStatus: "intake_open", actorUserId: s.customer.id, actorRole: "customer", reasonCode: "CREATED", occurredAt: new Date(),
    });
    expect((await buyer.get({ orderId: fresh })).customerOrderAction).toBe("start");
    expect((await buyer.list({})).items.find((row) => row.publicId === fresh)!.customerOrderAction).toBe("start");
    // A real customer status change does.
    await s.db.db.insert(orderStatusHistory).values({
      publicId: ulid(), orderId: freshRow!.id, fromStatus: "intake_open", toStatus: "intake_open", actorUserId: s.customer.id, actorRole: "customer", reasonCode: "TRANSITION", occurredAt: new Date(),
    });
    expect((await buyer.get({ orderId: fresh })).customerOrderAction).toBe("continue");

    // A phase completed FOR the customer (payment confirmed) does not count as started.
    const paidOnly = await s.orderOn(versionId, "intake_open");
    const [paidRow] = await s.db.db.select().from(orders).where(eq(orders.publicId, paidOnly));
    await s.db.db.update(orders).set({ attention: "customer_response" }).where(eq(orders.id, paidRow!.id));
    await s.db.db.insert(orderStageProgress).values({ orderId: paidRow!.id, workflowVersionId: versionId, stageKey: "payment_confirmed", state: "accepted", openedAt: new Date(), completedAt: new Date(), completedHow: "payment" } as never);
    expect((await buyer.get({ orderId: paidOnly })).customerOrderAction).toBe("start");

    // Terminal → "view".
    await s.db.db.update(orders).set({ statusKey: "completed" }).where(eq(orders.publicId, orderId));
    expect((await item()).customerOrderAction).toBe("view");
  } finally {
    await s.db.cleanup();
  }
});

it("T3: transitions carry forward and forwardWording", async () => {
  const s = await setup();
  try {
    const { versionId } = await s.workflowWith(workflowDefinitionSchema.parse(STANDARD_V3_DEFINITION));
    const orderId = await s.orderOn(versionId, "awaiting_customer");
    const buyer = s.as(s.customer.principal);
    const at = async (statusKey: string) => {
      await s.db.db.update(orders).set({ statusKey }).where(eq(orders.publicId, orderId));
      return (await buyer.get({ orderId })).transitions;
    };
    const review = await at("awaiting_customer");
    // Approve → phase 4 delivery (no customer work): "submit"; Request changes stays in the phase: not forward.
    expect(review.find((t) => t.to === "delivery_preparing")).toMatchObject({ forward: true, forwardWording: "submit" });
    expect(review.find((t) => t.to === "revisions")).toMatchObject({ forward: false, forwardWording: null });
    // Close order → completed (terminal, not cancel): "complete".
    expect((await at("delivered")).find((t) => t.to === "completed")).toMatchObject({ forward: true, forwardWording: "complete" });
  } finally {
    await s.db.cleanup();
  }
});

/** Phase 1 completes when the customer submits; `review` = the team accepts (review_submission). */
function customerPhaseDefinition(review: boolean): WorkflowDefinition {
  const base = STANDARD_V3_DEFINITION;
  return {
    ...base,
    stages: base.stages!.map((stage) =>
      stage.key === "phase_1_intake"
        ? { ...stage, progression: "next", completesOn: "customer", acknowledgement: { policy: "none" }, adminTasks: review ? ["review_submission"] : [] }
        : stage,
    ),
    // The customer may also make the status change from the phase's last status into phase 2 (R12c).
    transitions: base.transitions.map((t) => (t.from === "in_review" && t.to === "in_progress" ? { ...t, allowedBy: ["customer", "staff", "admin"] } : t)),
  };
}

function withoutCustomerExit(definition: WorkflowDefinition): WorkflowDefinition {
  return { ...definition, transitions: definition.transitions.map((t) => (t.from === "in_review" && t.to === "in_progress" ? { ...t, allowedBy: ["staff", "admin"] } : t)) };
}

it("T4: a customer phase is finished with Submit, is not locked, and team review holds the exit", async () => {
  const s = await setup();
  try {
    const { versionId } = await s.workflowWith(workflowDefinitionSchema.parse(customerPhaseDefinition(true)));
    const orderId = await s.orderOn(versionId, "intake_open");
    const buyer = s.as(s.customer.principal);
    const scope = { orderId, stageKey: "phase_1_intake" };
    const open = await buyer.stages.workspace({ orderId });
    // Not submitted yet: leaving the phase needs Submit (new wording); Next is refused with the customer wording.
    await expect(buyer.transition({ orderId, expectedVersion: open.version, toStatus: "in_review" })).rejects.toThrow("Submit this phase first.");
    await expect(buyer.transition({ orderId, expectedVersion: open.version, toStatus: "in_review" })).rejects.toMatchObject({ cause: { reasonCode: "STAGE_SUBMIT_REQUIRED" } });
    await expect(buyer.stages.next({ ...scope, expectedVersion: open.version })).rejects.toThrow("This phase is finished with Submit.");
    await expect(buyer.stages.next({ ...scope, expectedVersion: open.version })).rejects.toMatchObject({ cause: { reasonCode: "STAGE_PROGRESSION" } });
    s.h.audit.clear();
    await buyer.stages.submit({ ...scope, expectedVersion: open.version });
    expect(s.h.audit.named("order.stage.submitted")[0]).toMatchObject({ attributes: expect.objectContaining({ completes_on: "customer", acceptance: "team" }) });
    const [row] = await s.db.db.select().from(orders).where(eq(orders.publicId, orderId));
    expect(row!.statusKey).toBe("in_review");
    // R9: no phase lock for plain Submit.
    expect(await s.db.db.select().from(orderPhaseLocks).where(eq(orderPhaseLocks.orderId, row!.id))).toEqual([]);
    // R12a: waiting for the team, the customer may not leave the phase; the header omits that transition.
    expect((await buyer.get({ orderId })).transitions.map((t) => t.to)).not.toContain("in_progress");
    await expect(buyer.transition({ orderId, expectedVersion: row!.version, toStatus: "in_progress" })).rejects.toThrow("Our team is reviewing this phase.");
    await expect(buyer.transition({ orderId, expectedVersion: row!.version, toStatus: "in_progress" })).rejects.toMatchObject({ cause: { reasonCode: "STAGE_REVIEW_PENDING" } });
    // The team accepts; then the customer may move on.
    const submitted = await s.as(s.staff.principal).stages.workspace({ orderId });
    await s.as(s.staff.principal).stages.review({ ...scope, expectedVersion: submitted.version, outcome: "accepted" });
    const after = (await s.db.db.select().from(orders).where(eq(orders.publicId, orderId)))[0]!;
    // Either the review moved the order on, or the customer is now offered the way out.
    const movedOn = after.statusKey === "in_progress";
    expect(movedOn || (await buyer.get({ orderId })).transitions.some((t) => t.to === "in_progress")).toBe(true);
  } finally {
    await s.db.cleanup();
  }
});

it("T4: an automatically accepted customer phase moves on at submit and audits acceptance automatic", async () => {
  const s = await setup();
  try {
    const definition = customerPhaseDefinition(false);
    definition.transitions = [...definition.transitions, { from: "intake_open", to: "in_progress", allowedBy: ["customer"], notifyCustomer: false, requiresNote: false }];
    const { versionId } = await s.workflowWith(workflowDefinitionSchema.parse(definition));
    const orderId = await s.orderOn(versionId, "intake_open");
    const buyer = s.as(s.customer.principal);
    const open = await buyer.stages.workspace({ orderId });
    s.h.audit.clear();
    await buyer.stages.submit({ orderId, stageKey: "phase_1_intake", expectedVersion: open.version });
    expect(s.h.audit.named("order.stage.submitted")[0]).toMatchObject({ attributes: expect.objectContaining({ completes_on: "customer", acceptance: "automatic", moved_to: "in_progress" }) });
  } finally {
    await s.db.cleanup();
  }
});

it("T4: R12c refuses an automatic customer phase with no customer status change into the next phase", () => {
  expect(workflowDefinitionSchema.safeParse(customerPhaseDefinition(false)).success).toBe(true);
  const broken = withoutCustomerExit(customerPhaseDefinition(false));
  const refused = workflowDefinitionSchema.safeParse(broken);
  expect(refused.success).toBe(false);
  expect(JSON.stringify(refused.error?.issues)).toContain("STAGE_AUTO_ACCEPT_NO_TRANSITION");
});

it("T5: restoreVersion makes a draft from an older version of the same workflow only", async () => {
  const s = await setup();
  try {
    const v3 = workflowDefinitionSchema.parse(STANDARD_V3_DEFINITION);
    const first = await s.workflowWith(v3, 1);
    const second = await s.workflowWith(v3, 2, first.workflowId);
    const other = await s.workflowWith(v3, 1);
    const [wf] = await s.db.db.select().from(orderWorkflows).where(eq(orderWorkflows.id, first.workflowId));
    const workflows = s.mod.workflows;
    const adminP = s.admin.principal;

    await expect(workflows.restoreVersion(s.staff.principal, { workflowId: wf!.publicId, versionId: first.versionPublicId })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(workflows.restoreVersion(adminP, { workflowId: wf!.publicId, versionId: other.versionPublicId })).rejects.toMatchObject({ reasonCode: "WORKFLOW_VERSION_NOT_FOUND" });
    await expect(workflows.restoreVersion(adminP, { workflowId: wf!.publicId, versionId: second.versionPublicId })).rejects.toMatchObject({ reasonCode: "WORKFLOW_VERSION_IS_CURRENT" });
    // R17: copying another workflow's version into this workflow's draft is refused.
    await expect(workflows.createDraft(adminP, { from: "copy", copyVersionId: other.versionPublicId, workflowId: wf!.publicId })).rejects.toMatchObject({ reasonCode: "WORKFLOW_VERSION_NOT_FOUND" });

    s.h.audit.clear();
    const restored = await workflows.restoreVersion(adminP, { workflowId: wf!.publicId, versionId: first.versionPublicId });
    expect(restored).toMatchObject({ rowVersion: 1, restoredFromVersionNumber: 1 });
    expect(s.h.audit.named("workflow.draft.changed")[0]).toMatchObject({ action: "restore", attributes: expect.objectContaining({ restored_from_version_number: 1, existing_workflow: true }) });
    expect(await workflows.getDraft(restored.draftId)).toMatchObject({ restoredFromVersionNumber: 1 });
    await expect(workflows.restoreVersion(adminP, { workflowId: wf!.publicId, versionId: first.versionPublicId })).rejects.toMatchObject({
      reasonCode: "WORKFLOW_DRAFT_EXISTS",
      details: { draftId: restored.draftId },
    });
    const [draftRow] = await s.db.db.select().from(orderWorkflowDrafts).where(eq(orderWorkflowDrafts.publicId, restored.draftId));
    expect(draftRow).toMatchObject({ source: "copy", restoredFromVersionId: first.versionId });

    // Old versions are never edited; a pinned order keeps its version.
    const pinned = await s.orderOn(first.versionId, "intake_open");
    s.h.audit.clear();
    const published = await workflows.publishDraft(adminP, { draftId: restored.draftId, expectedVersion: 1, makeDefault: false, changeNote: "Restored from version 1" });
    expect(published.versionNumber).toBe(3);
    expect(s.h.audit.named("workflow.changed")[0]).toMatchObject({ attributes: expect.objectContaining({ restored_from_version_number: 1 }) });
    expect((await s.db.db.select().from(orders).where(eq(orders.publicId, pinned)))[0]!.workflowVersionId).toBe(first.versionId);
    const versions = await s.db.db.select().from(orderWorkflowVersions).where(eq(orderWorkflowVersions.workflowId, first.workflowId));
    expect(versions.map((v) => v.versionNumber).sort()).toEqual([1, 2, 3]);
  } finally {
    await s.db.cleanup();
  }
});

it("T5: a restored version that fails today's rules opens as a draft but cannot be published", async () => {
  const s = await setup();
  try {
    const broken = withoutCustomerExit(customerPhaseDefinition(false));
    const first = await s.workflowWith(broken, 1);
    await s.workflowWith(workflowDefinitionSchema.parse(STANDARD_V3_DEFINITION), 2, first.workflowId);
    const [wf] = await s.db.db.select().from(orderWorkflows).where(eq(orderWorkflows.id, first.workflowId));
    const restored = await s.mod.workflows.restoreVersion(s.admin.principal, { workflowId: wf!.publicId, versionId: first.versionPublicId });
    await expect(s.mod.workflows.publishDraft(s.admin.principal, { draftId: restored.draftId, expectedVersion: 1, makeDefault: false })).rejects.toMatchObject({ code: "VALIDATION" });
  } finally {
    await s.db.cleanup();
  }
});

it("T4 (review L-B): while the team reviews, a terminal status inside the same phase is still refused", async () => {
  const s = await setup();
  try {
    const base = customerPhaseDefinition(true);
    const definition: WorkflowDefinition = {
      ...base,
      states: [...base.states, { key: "closed_early", label: "Closed early", customerLabel: "Closed early", kind: "terminal", tone: "neutral" }],
      stages: base.stages!.map((stage) => (stage.key === "phase_1_intake" ? { ...stage, statusKeys: [...stage.statusKeys, "closed_early"] } : stage)),
      transitions: [...base.transitions, { from: "in_review", to: "closed_early", allowedBy: ["customer", "staff", "admin"], notifyCustomer: false, requiresNote: false }],
    };
    const { versionId } = await s.workflowWith(definition);
    const orderId = await s.orderOn(versionId, "intake_open");
    const buyer = s.as(s.customer.principal);
    const open = await buyer.stages.workspace({ orderId });
    await buyer.stages.submit({ orderId, stageKey: "phase_1_intake", expectedVersion: open.version });
    const [row] = await s.db.db.select().from(orders).where(eq(orders.publicId, orderId));
    expect(row!.statusKey).toBe("in_review");
    expect((await buyer.get({ orderId })).transitions.map((t) => t.to)).not.toContain("closed_early");
    await expect(buyer.transition({ orderId, expectedVersion: row!.version, toStatus: "closed_early" })).rejects.toMatchObject({ cause: { reasonCode: "STAGE_REVIEW_PENDING" } });
  } finally {
    await s.db.cleanup();
  }
});

it("T5 (review L-C): a stored version the draft shape cannot hold is refused with WORKFLOW_DRAFT_INVALID", async () => {
  const s = await setup();
  try {
    const first = await s.workflowWith({ ...workflowDefinitionSchema.parse(STANDARD_V3_DEFINITION), unexpected: true } as never, 1);
    await s.workflowWith(workflowDefinitionSchema.parse(STANDARD_V3_DEFINITION), 2, first.workflowId);
    const [wf] = await s.db.db.select().from(orderWorkflows).where(eq(orderWorkflows.id, first.workflowId));
    await expect(s.mod.workflows.restoreVersion(s.admin.principal, { workflowId: wf!.publicId, versionId: first.versionPublicId })).rejects.toMatchObject({
      code: "VALIDATION",
      reasonCode: "WORKFLOW_DRAFT_INVALID",
    });
    expect(await s.db.db.select().from(orderWorkflowDrafts)).toEqual([]);
  } finally {
    await s.db.cleanup();
  }
});

it("review L-A: team acceptance on a phase the customer does not submit is a warning, not an error", () => {
  const draft = toDraft(workflowDefinitionSchema.parse({
    ...STANDARD_V3_DEFINITION,
    stages: STANDARD_V3_DEFINITION.stages!.map((stage) => (stage.key === "phase_2_synthesis" ? { ...stage, adminTasks: [...stage.adminTasks, "review_submission"] } : stage)),
  }));
  const issues = validateDraft(draft).filter((issue) => issue.code === "STAGE_ACCEPTANCE_UNUSED");
  expect(issues).toEqual([expect.objectContaining({ severity: "warning", path: "stages.2.adminTasks" })]);
  expect(validateDraft(toDraft(workflowDefinitionSchema.parse(STANDARD_V3_DEFINITION))).some((issue) => issue.code === "STAGE_ACCEPTANCE_UNUSED")).toBe(false);
});

it("T2: orders made through the real create path show Start order until Start is pressed (customer- and staff-created)", async () => {
  const s = await setup();
  try {
    const group = await s.mod.catalog.createGroup(s.admin.principal, { name: "Synthetic group", description: "", sortOrder: 0, active: true });
    const product = await s.mod.catalog.createProduct(s.admin.principal, {
      groupId: group.publicId, productKey: "synthetic-start", sortOrder: 0, active: true, name: "Synthetic item", description: "", features: [], priceMinor: 1000, currency: "USD",
    });
    const items = [{ productPublicId: product.publicId, quantity: 1 }];
    const own = await s.mod.orders.create(s.customer.principal, { projectName: "Synthetic own", items, idempotencyKey: idemKey() });
    const onBehalf = await s.mod.orders.create(s.staff.principal, { projectName: "Synthetic on behalf", items, idempotencyKey: idemKey(), onBehalfOfCustomerPublicId: s.customer.publicId });
    const buyer = s.as(s.customer.principal);
    for (const orderId of [own.publicId, onBehalf.publicId]) {
      // The team moves the order to a status where the customer is expected to act.
      await s.db.db.update(orders).set({ attention: "customer_response" }).where(eq(orders.publicId, orderId));
      expect((await buyer.get({ orderId })).customerOrderAction).toBe("start");
      expect((await buyer.list({})).items.find((row) => row.publicId === orderId)!.customerOrderAction).toBe("start");
      await buyer.start({ orderId });
      expect((await buyer.get({ orderId })).customerOrderAction).toBe("continue");
    }
  } finally {
    await s.db.cleanup();
  }
});
