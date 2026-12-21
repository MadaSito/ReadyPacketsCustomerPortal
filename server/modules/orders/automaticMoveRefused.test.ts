/**
 * Review L-S1 / L-S2 on d6573cd0 (QA click-through 3d314197 fix). All data SYNTHETIC.
 *
 * L-S1: an automatic move after a customer submit or a team accept that a gate or requirement refuses never rolls
 * back the submit or the accept; the status stays and the customer is offered the choice (no dead end).
 * L-S2: the owner's "can act" for orders.list is computed with two batched queries per page.
 */
import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createTestDeps } from "../../../tests/helpers/fakes.js";
import { createTestDb } from "../../../tests/helpers/testDb.js";
import { conflict, DomainError } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { DbOrTx, SessionPrincipal } from "../../core/types.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { createOrdersModule } from "./index.js";
import { ownerCanActForOrders } from "./orderService.js";
import { ordersRouter } from "./router.js";
import { orders, orderStageProgress, orderWorkflows, orderWorkflowVersions } from "./schema.js";
import { STANDARD_V3_DEFINITION } from "./stageModel.js";
import { users } from "../identity/schema.js";
import { fakeIdentity, insertUser, ordersTestSchema } from "./testSupport.js";
import { acknowledgementText, workflowDefinitionSchema, type WorkflowDefinition } from "./workflowTypes.js";

afterEach(() => vi.restoreAllMocks());

async function setup() {
  const db = await createTestDb({ schema: ordersTestSchema });
  const h = createTestDeps({ db: db.db });
  const mod = createOrdersModule(h.deps);
  const identity = fakeIdentity(h, db.db);
  // Console access grants (QA Case 8 viewer) resolve the grantee by e-mail.
  const findUserIdByEmail = async (email: string) => {
    const [row] = await db.db.select().from(users).where(eq(users.emailIndex, h.deps.crypto.blindIndex(email.trim().toLowerCase(), "users.email"))).limit(1);
    return row ? { userId: row.id, publicId: row.publicId, role: row.role, status: row.status } : null;
  };
  Object.assign(h.services, { orders: mod, identity: { ...identity, findUserIdByEmail } });
  const admin = await insertUser(h, db.db, { role: "admin", stepUp: true });
  const staff = await insertUser(h, db.db, { role: "staff" });
  const customer = await insertUser(h, db.db);
  const caller = createCallerFactory(ordersRouter);
  const as = (session: SessionPrincipal) => caller({ services: h.services, session, request: newRequestContext("test"), transport: { issue() {}, clear() {} } });
  async function workflowWith(definition: WorkflowDefinition) {
    const [workflow] = await db.db.insert(orderWorkflows).values({ publicId: ulid(), workflowKey: `wf_${ulid().slice(-8).toLowerCase()}`, name: "Synthetic" }).$returningId();
    const [version] = await db.db
      .insert(orderWorkflowVersions)
      .values({ publicId: ulid(), workflowId: workflow!.id, versionNumber: 1, createdByUserId: admin.id, definition: definition as never })
      .$returningId();
    await db.db.update(orderWorkflows).set({ currentVersionId: version!.id }).where(eq(orderWorkflows.id, workflow!.id));
    return version!.id;
  }
  async function orderOn(versionId: number, statusKey: string) {
    const orderId = ulid();
    await db.db.insert(orders).values({
      publicId: orderId, reference: orderId, projectName: "Synthetic L-S1", ownerUserId: customer.id, workflowVersionId: versionId,
      statusKey, subtotalMinor: 1000, totalMinor: 1000, currency: "USD", paymentState: "paid", customerStartedAt: new Date(),
    });
    return orderId;
  }
  return { db, h, mod, admin, staff, customer, as, workflowWith, orderOn };
}

/** Phase 1 completes on the customer's submit; the customer may move in_review → in_progress (phase 2). */
function customerPhase(review: boolean): WorkflowDefinition {
  const base = STANDARD_V3_DEFINITION;
  return workflowDefinitionSchema.parse({
    ...base,
    stages: base.stages!.map((stage) =>
      stage.key === "phase_1_intake"
        ? { ...stage, progression: "next", completesOn: "customer", acknowledgement: { policy: "none" }, adminTasks: review ? ["review_submission"] : [] }
        : stage,
    ),
    transitions: [
      ...base.transitions.map((t) => (t.from === "in_review" && t.to === "in_progress" ? { ...t, allowedBy: ["customer", "staff", "admin"] } : t)),
      ...(review ? [] : [{ from: "intake_open", to: "in_progress", allowedBy: ["customer"], notifyCustomer: false, requiresNote: false }]),
    ],
  });
}

const refusal = () => conflict("ORDER_ACCEPTANCE_REQUIRED", "Please accept the current terms first.");

it("L-S1: a refused automatic move after the customer's submit keeps the submit; the customer is offered the choice", async () => {
  const s = await setup();
  try {
    const orderId = await s.orderOn(await s.workflowWith(customerPhase(false)), "intake_open");
    const buyer = s.as(s.customer.principal);
    const open = await buyer.stages.workspace({ orderId });
    const original = s.mod.requirements.onTransition.bind(s.mod.requirements);
    vi.spyOn(s.mod.requirements, "onTransition").mockImplementation(async (...args: Parameters<typeof original>) => {
      if (args[4] === "in_progress") throw refusal();
      return original(...args);
    });
    s.h.audit.clear();
    await buyer.stages.submit({ orderId, stageKey: "phase_1_intake", expectedVersion: open.version });
    const [row] = await s.db.db.select().from(orders).where(eq(orders.publicId, orderId));
    expect(row!.statusKey).toBe("intake_open");
    const [progress] = await s.db.db.select().from(orderStageProgress).where(eq(orderStageProgress.orderId, row!.id));
    expect(progress).toMatchObject({ stageKey: "phase_1_intake", state: "accepted" });
    expect(s.h.audit.named("order.stage.submitted")[0]).toMatchObject({
      attributes: expect.objectContaining({ acceptance: "automatic", moved_to: "none", move_refused: "ORDER_ACCEPTANCE_REQUIRED" }),
    });
    // Not a dead end: the accepted phase offers the customer's forward choice.
    const after = await buyer.stages.workspace({ orderId });
    expect(after.stages.find((stage) => stage.key === "phase_1_intake")).toMatchObject({ canSubmit: false, canNext: false, waitingOn: "status_action" });
    const detail = await buyer.get({ orderId });
    expect(detail.transitions.map((t) => t.to)).toContain("in_progress");
    expect(detail.customerOrderAction).toBe("continue");
    // Once the gate is met, the customer's own choice goes through.
    vi.restoreAllMocks();
    await buyer.transition({ orderId, expectedVersion: detail.version, toStatus: "in_progress" });
    expect((await buyer.get({ orderId })).statusKey).toBe("in_progress");
  } finally {
    await s.db.cleanup();
  }
});

it("L-S1: a refused system move after a team accept keeps the accept; the customer decides with the gate's prompt", async () => {
  const s = await setup();
  try {
    const orderId = await s.orderOn(await s.workflowWith(customerPhase(true)), "intake_open");
    const buyer = s.as(s.customer.principal);
    await buyer.stages.submit({ orderId, stageKey: "phase_1_intake", expectedVersion: (await buyer.stages.workspace({ orderId })).version });
    expect((await buyer.get({ orderId })).statusKey).toBe("in_review");
    // e.g. a new policy version invalidated the owner's acceptance after the submit.
    const gate = vi.spyOn(s.mod.gates, "assertSystemMayWork").mockRejectedValue(refusal());
    const staffCaller = s.as(s.staff.principal);
    s.h.audit.clear();
    const staffSide = await staffCaller.stages.workspace({ orderId });
    await staffCaller.stages.review({ orderId, stageKey: "phase_1_intake", outcome: "accepted", expectedVersion: staffSide.version });
    expect(gate).toHaveBeenCalled();
    const [row] = await s.db.db.select().from(orders).where(eq(orders.publicId, orderId));
    expect(row!.statusKey).toBe("in_review");
    const [progress] = await s.db.db.select().from(orderStageProgress).where(eq(orderStageProgress.orderId, row!.id));
    expect(progress).toMatchObject({ state: "accepted", reviewOutcome: "accepted" });
    expect(s.h.audit.named("order.stage.reviewed")[0]).toMatchObject({
      attributes: expect.objectContaining({ moved_to: "none", moved_by: "none", move_refused: "ORDER_ACCEPTANCE_REQUIRED", customer_decides: true }),
    });
    expect(s.h.audit.named("order.status.changed")).toEqual([]);
    const after = await buyer.stages.workspace({ orderId });
    expect(after.stages.find((stage) => stage.key === "phase_1_intake")).toMatchObject({ waitingOn: "status_action" });
    const detail = await buyer.get({ orderId });
    expect(detail.transitions.map((t) => t.to)).toContain("in_progress");
    expect(detail.customerOrderAction).toBe("continue");
  } finally {
    await s.db.cleanup();
  }
});

it("L-S1: without a refusal the team accept still moves along the customer's single forward choice as a system move", async () => {
  const s = await setup();
  try {
    const orderId = await s.orderOn(await s.workflowWith(customerPhase(true)), "intake_open");
    const buyer = s.as(s.customer.principal);
    await buyer.stages.submit({ orderId, stageKey: "phase_1_intake", expectedVersion: (await buyer.stages.workspace({ orderId })).version });
    const staffCaller = s.as(s.staff.principal);
    s.h.audit.clear();
    await staffCaller.stages.review({ orderId, stageKey: "phase_1_intake", outcome: "accepted", expectedVersion: (await staffCaller.stages.workspace({ orderId })).version });
    expect((await buyer.get({ orderId })).statusKey).toBe("in_progress");
    expect(s.h.audit.named("order.stage.reviewed")[0]).toMatchObject({ attributes: expect.objectContaining({ moved_by: "system", move_refused: "none" }) });
  } finally {
    await s.db.cleanup();
  }
});

it("L-S2: the owner's 'can act' for a page of orders uses two batched queries, whatever the page size", async () => {
  const s = await setup();
  try {
    const versionId = await s.workflowWith(customerPhase(true));
    const ids = [await s.orderOn(versionId, "intake_open"), await s.orderOn(versionId, "intake_open"), await s.orderOn(versionId, "in_progress")];
    const buyer = s.as(s.customer.principal);
    // One order submitted (waiting for the team): Open; the others: Continue (submit) and whatever phase 2 offers.
    await buyer.stages.submit({ orderId: ids[1]!, stageKey: "phase_1_intake", expectedVersion: (await buyer.stages.workspace({ orderId: ids[1]! })).version });
    const rows = await s.db.db.select().from(orders);
    const definition = (await s.mod.workflows.byVersionId(s.db.db, versionId)).definition;
    let selects = 0;
    const counting = new Proxy(s.db.db, {
      get(target, key, receiver) {
        if (key === "select") selects += 1;
        return Reflect.get(target, key, receiver);
      },
    }) as unknown as DbOrTx;
    const result = await ownerCanActForOrders(counting, rows.map((order) => ({ order, definition })));
    expect(selects).toBe(2);
    const byPublic = new Map(rows.map((order) => [order.publicId, result.get(order.id)]));
    expect(byPublic.get(ids[0]!)).toBe(true);
    expect(byPublic.get(ids[1]!)).toBe(false);
    // The list agrees with the detail for every order.
    const list = await buyer.list({});
    for (const id of ids) expect(list.items.find((item) => item.publicId === id)?.customerOrderAction, id).toBe((await buyer.get({ orderId: id })).customerOrderAction);
    selects = 0;
    expect(await ownerCanActForOrders(counting, [])).toEqual(new Map());
    expect(selects).toBe(0);
  } finally {
    await s.db.cleanup();
  }
});

it("QA item 9: Request changes reopens an unlocked customer phase; a Submit-and-lock phase stays locked for an administrator", async () => {
  const s = await setup();
  try {
    // Unlocked (progression next, completes on customer, team acceptance).
    const unlocked = await s.orderOn(await s.workflowWith(customerPhase(true)), "intake_open");
    const buyer = s.as(s.customer.principal);
    const staffCaller = s.as(s.staff.principal);
    await buyer.stages.submit({ orderId: unlocked, stageKey: "phase_1_intake", expectedVersion: (await buyer.stages.workspace({ orderId: unlocked })).version });
    s.h.audit.clear();
    const staffBefore = (await staffCaller.stages.workspace({ orderId: unlocked })).stages.find((stage) => stage.key === "phase_1_intake");
    expect(staffBefore).toMatchObject({ requestChangesReopens: true, reopenNeeded: false });
    const unlockedReview = await staffCaller.stages.review({ orderId: unlocked, stageKey: "phase_1_intake", outcome: "changes_requested", note: "Synthetic: add page two.", expectedVersion: (await staffCaller.stages.workspace({ orderId: unlocked })).version });
    expect(unlockedReview).toMatchObject({ reopenedForChanges: true, reopenNeeded: false });
    expect(s.h.audit.named("order.stage.reviewed")[0]).toMatchObject({ attributes: expect.objectContaining({ outcome: "changes_requested", reopened_for_changes: true, moved_to: "none" }) });
    const reopened = (await buyer.stages.workspace({ orderId: unlocked })).stages.find((stage) => stage.key === "phase_1_intake");
    expect(reopened).toMatchObject({ state: "reopened", canSubmit: true, waitingOn: null, review: { outcome: "changes_requested", note: "Synthetic: add page two." } });
    const [row] = await s.db.db.select().from(orders).where(eq(orders.publicId, unlocked));
    expect(row!.attention).toBe("customer_response");
    expect((await buyer.get({ orderId: unlocked })).customerOrderAction).toBe("continue");
    await buyer.stages.submit({ orderId: unlocked, stageKey: "phase_1_intake", expectedVersion: (await buyer.stages.workspace({ orderId: unlocked })).version });
    expect((await buyer.stages.workspace({ orderId: unlocked })).stages.find((stage) => stage.key === "phase_1_intake")).toMatchObject({ state: "submitted", waitingOn: "team" });

    // Locked (Submit and lock, team acceptance): the lock stays; the customer waits for the team with the note.
    const lockedDefinition = workflowDefinitionSchema.parse({
      ...customerPhase(true),
      stages: customerPhase(true).stages!.map((stage) => (stage.key === "phase_1_intake" ? { ...stage, progression: "submit_lock", acknowledgement: { policy: "none" } } : stage)),
    });
    const locked = await s.orderOn(await s.workflowWith(lockedDefinition), "intake_open");
    await buyer.stages.submit({ orderId: locked, stageKey: "phase_1_intake", expectedVersion: (await buyer.stages.workspace({ orderId: locked })).version });
    s.h.audit.clear();
    expect((await staffCaller.stages.workspace({ orderId: locked })).stages.find((stage) => stage.key === "phase_1_intake")).toMatchObject({ locked: true, requestChangesReopens: false, reopenNeeded: false });
    const lockedReview = await staffCaller.stages.review({ orderId: locked, stageKey: "phase_1_intake", outcome: "changes_requested", note: "Synthetic: add page three.", expectedVersion: (await staffCaller.stages.workspace({ orderId: locked })).version });
    // Lead ruling (fd47cee6): the staff screen learns at once that an administrator must reopen the phase.
    expect(lockedReview).toMatchObject({ reopenedForChanges: false, reopenNeeded: true });
    expect(s.h.audit.named("order.stage.reviewed")[0]).toMatchObject({ attributes: expect.objectContaining({ reopened_for_changes: false, reopen_needed: true }) });
    expect((await staffCaller.stages.workspace({ orderId: locked })).stages.find((stage) => stage.key === "phase_1_intake")).toMatchObject({ reopenNeeded: true, canReview: true, canReopen: false });
    // The administrators' queue: attention staff_review with the reason reopen_needed (the unlocked order has none).
    const queue = await s.mod.orders.adminList(s.staff.principal, { attention: "staff_review" });
    expect(queue.items.find((item) => item.publicId === locked)).toMatchObject({ attention: "staff_review", attentionReason: "reopen_needed" });
    // The resubmitted unlocked order waits for an ordinary review, without the reopen reason.
    expect(queue.items.find((item) => item.publicId === unlocked)?.attentionReason ?? null).toBeNull();
    expect((await buyer.list({})).items.every((item) => (item.attentionReason ?? null) === null)).toBe(true);
    expect((await buyer.stages.workspace({ orderId: locked })).stages.find((stage) => stage.key === "phase_1_intake")).toMatchObject({
      state: "in_review", locked: true, canSubmit: false, waitingOn: "team", review: { outcome: "changes_requested" },
    });
    expect((await buyer.get({ orderId: locked })).customerOrderAction).toBe("open");
  } finally {
    await s.db.cleanup();
  }
});

/** Review L-S3 (a): a REAL gate on the review status: leaving `in_review` needs the customer's acknowledgement. */
const GATE_ACK = { key: "intake_terms", title: "Synthetic intake terms", body: "Synthetic: I confirm the intake is complete.", acceptedBy: "customer" as const, requireTypedName: false };
function gatedOnReviewStatus(): WorkflowDefinition {
  const base = customerPhase(true);
  return workflowDefinitionSchema.parse({
    ...base,
    states: base.states.map((state) => (state.key === "in_review" ? { ...state, requirements: { uploads: [], acknowledgements: [GATE_ACK] } } : state)),
  });
}

it("L-S3 (a): a real requirement on the review status refuses the system move after a team accept; the accept stands and the customer moves on once it is met", async () => {
  const s = await setup();
  try {
    const orderId = await s.orderOn(await s.workflowWith(gatedOnReviewStatus()), "intake_open");
    const buyer = s.as(s.customer.principal);
    const staffCaller = s.as(s.staff.principal);
    await buyer.stages.submit({ orderId, stageKey: "phase_1_intake", expectedVersion: (await buyer.stages.workspace({ orderId })).version });
    expect((await buyer.get({ orderId })).statusKey).toBe("in_review");
    s.h.audit.clear();
    // No spy or mock: the requirements service refuses in_review → in_progress (REQUIREMENTS_UNMET).
    await staffCaller.stages.review({ orderId, stageKey: "phase_1_intake", outcome: "accepted", expectedVersion: (await staffCaller.stages.workspace({ orderId })).version });
    const [row] = await s.db.db.select().from(orders).where(eq(orders.publicId, orderId));
    expect(row!.statusKey).toBe("in_review");
    const [progress] = await s.db.db.select().from(orderStageProgress).where(eq(orderStageProgress.orderId, row!.id));
    expect(progress).toMatchObject({ state: "accepted", reviewOutcome: "accepted" });
    expect(s.h.audit.named("order.stage.reviewed")[0]).toMatchObject({
      attributes: expect.objectContaining({ outcome: "accepted", moved_to: "none", moved_by: "none", move_refused: "REQUIREMENTS_UNMET", customer_decides: true }),
    });
    expect(s.h.audit.named("order.status.changed")).toEqual([]);
    // The customer's order view offers the forward choice.
    expect((await buyer.stages.workspace({ orderId })).stages.find((stage) => stage.key === "phase_1_intake")).toMatchObject({ waitingOn: "status_action" });
    const detail = await buyer.get({ orderId });
    expect(detail.transitions.map((t) => t.to)).toContain("in_progress");
    expect(detail.customerOrderAction).toBe("continue");
    // The customer's control: orders.requirements.forOrder lists what is missing for the current status, and the
    // customer may fulfil it in this state (lead, 2:20 PM: the screen must offer it).
    const needed = await buyer.requirements.forOrder({ orderId });
    expect(needed).toMatchObject({ status: { key: "in_review" }, unmet: 1, readOnly: false });
    expect(needed.acknowledgements).toEqual([expect.objectContaining({ key: GATE_ACK.key, acceptedBy: "customer", met: false, canAccept: true })]);
    // Taking it before the gate is met is refused by the same requirement; the refusal names the missing keys.
    await expect(buyer.transition({ orderId, expectedVersion: detail.version, toStatus: "in_progress" })).rejects.toMatchObject({
      cause: { reasonCode: "REQUIREMENTS_UNMET", details: { uploads: [], acknowledgements: [GATE_ACK.key], documents: [] } },
    });
    // … and goes through once the customer has acknowledged.
    await buyer.requirements.acknowledge({ orderId, statusKey: "in_review", ackKey: GATE_ACK.key, textSha256: createHash("sha256").update(acknowledgementText(GATE_ACK)).digest("hex") });
    expect(await buyer.requirements.forOrder({ orderId })).toMatchObject({ unmet: 0 });
    await buyer.transition({ orderId, expectedVersion: (await buyer.get({ orderId })).version, toStatus: "in_progress" });
    expect((await buyer.get({ orderId })).statusKey).toBe("in_progress");
  } finally {
    await s.db.cleanup();
  }
});

it("L-S3 (b): an unexpected error in the automatic move propagates and rolls the team accept back with it", async () => {
  const s = await setup();
  try {
    const orderId = await s.orderOn(await s.workflowWith(customerPhase(true)), "intake_open");
    const buyer = s.as(s.customer.principal);
    const staffCaller = s.as(s.staff.principal);
    await buyer.stages.submit({ orderId, stageKey: "phase_1_intake", expectedVersion: (await buyer.stages.workspace({ orderId })).version });
    vi.spyOn(s.mod.gates, "assertSystemMayWork").mockRejectedValue(new DomainError("UNAVAILABLE", "FILES_UNAVAILABLE", "Synthetic outage."));
    s.h.audit.clear();
    await expect(
      staffCaller.stages.review({ orderId, stageKey: "phase_1_intake", outcome: "accepted", expectedVersion: (await staffCaller.stages.workspace({ orderId })).version }),
    ).rejects.toMatchObject({ cause: { reasonCode: "FILES_UNAVAILABLE" } });
    const [row] = await s.db.db.select().from(orders).where(eq(orders.publicId, orderId));
    expect(row!.statusKey).toBe("in_review");
    const [progress] = await s.db.db.select().from(orderStageProgress).where(eq(orderStageProgress.orderId, row!.id));
    expect(progress!.state).not.toBe("accepted");
    expect(progress!.reviewOutcome).toBeNull();
    expect(s.h.audit.named("order.stage.reviewed")).toEqual([]);
    // Staff can simply retry once the outage is over.
    vi.restoreAllMocks();
    await staffCaller.stages.review({ orderId, stageKey: "phase_1_intake", outcome: "accepted", expectedVersion: (await staffCaller.stages.workspace({ orderId })).version });
    expect((await buyer.get({ orderId })).statusKey).toBe("in_progress");
  } finally {
    await s.db.cleanup();
  }
});

/**
 * QA Case 8 (clicked on acbdbf7c): a Submit-and-lock phase whose review status carries a customer acknowledgement.
 * Before the fix the workspace said only `waitingOn: "team"`, the customer saw "nothing needed", and the staff move
 * was refused with REQUIREMENTS_UNMET: nobody could advance. Accepting a requirement is not a phase edit.
 */
function lockedWithReviewGate(): WorkflowDefinition {
  const base = gatedOnReviewStatus();
  return workflowDefinitionSchema.parse({
    ...base,
    stages: base.stages!.map((stage) => (stage.key === "phase_1_intake" ? { ...stage, progression: "submit_lock", acknowledgement: { policy: "none" } } : stage)),
  });
}

it("QA Case 8: a locked phase in review still tells the customer about a pending acknowledgement; once accepted the staff move succeeds", async () => {
  const s = await setup();
  try {
    const orderId = await s.orderOn(await s.workflowWith(lockedWithReviewGate()), "intake_open");
    const buyer = s.as(s.customer.principal);
    const staffCaller = s.as(s.staff.principal);
    await buyer.stages.submit({ orderId, stageKey: "phase_1_intake", expectedVersion: (await buyer.stages.workspace({ orderId })).version });
    expect((await buyer.get({ orderId })).statusKey).toBe("in_review");

    // The dead end as clicked: the staff move is refused while the customer's item is open.
    await expect(staffCaller.transition({ orderId, expectedVersion: (await staffCaller.get({ orderId })).version, toStatus: "in_progress" })).rejects.toMatchObject({
      message: expect.stringMatching(/still needed/i),
    });

    // The server now says so explicitly, whatever the phase state: locked, submitted, waiting on the team.
    const before = await buyer.stages.workspace({ orderId });
    expect(before.customerAcknowledgementsPending).toBe(1);
    expect(before.stages.find((stage) => stage.key === "phase_1_intake")).toMatchObject({ state: "submitted", locked: true, waitingOn: "team", canSubmit: false, canNext: false });
    // The lock still withholds the customer's status choices.
    expect((await buyer.get({ orderId })).transitions).toEqual([]);
    // Staff never get the customer's count.
    expect((await staffCaller.stages.workspace({ orderId })).customerAcknowledgementsPending).toBe(0);

    // A read-only viewer sees 0 and cannot accept; another customer cannot see the order at all.
    await s.h.settings.set("orders.console_access.enabled", true);
    const viewer = await insertUser(s.h, s.db.db);
    await s.mod.access.grant(s.admin.principal, { scope: { orderId }, email: viewer.email, role: "viewer" });
    const viewerCaller = s.as(viewer.principal);
    expect((await viewerCaller.stages.workspace({ orderId })).customerAcknowledgementsPending).toBe(0);
    const sha = createHash("sha256").update(acknowledgementText(GATE_ACK)).digest("hex");
    await expect(viewerCaller.requirements.acknowledge({ orderId, statusKey: "in_review", ackKey: GATE_ACK.key, textSha256: sha })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const stranger = s.as((await insertUser(s.h, s.db.db)).principal);
    await expect(stranger.stages.workspace({ orderId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(stranger.requirements.acknowledge({ orderId, statusKey: "in_review", ackKey: GATE_ACK.key, textSha256: sha })).rejects.toMatchObject({ code: "NOT_FOUND" });

    // The owner accepts under the lock; the phase stays locked and the screen goes back to "team is working".
    await buyer.requirements.acknowledge({ orderId, statusKey: "in_review", ackKey: GATE_ACK.key, textSha256: sha });
    const after = await buyer.stages.workspace({ orderId });
    expect(after.customerAcknowledgementsPending).toBe(0);
    expect(after.stages.find((stage) => stage.key === "phase_1_intake")).toMatchObject({ state: "submitted", locked: true, waitingOn: "team" });

    // Now the staff move goes through.
    await staffCaller.transition({ orderId, expectedVersion: (await staffCaller.get({ orderId })).version, toStatus: "in_progress" });
    expect((await buyer.get({ orderId })).statusKey).toBe("in_progress");
  } finally {
    await s.db.cleanup();
  }
});

it("Review L-S4: a failing requirements read never fails the workspace; the count is 0 and a warn is logged", async () => {
  const s = await setup();
  try {
    const orderId = await s.orderOn(await s.workflowWith(lockedWithReviewGate()), "intake_open");
    const buyer = s.as(s.customer.principal);
    await buyer.stages.submit({ orderId, stageKey: "phase_1_intake", expectedVersion: (await buyer.stages.workspace({ orderId })).version });
    const warn = vi.spyOn(s.h.deps.logger, "warn");
    vi.spyOn(s.mod.requirements, "forOrder").mockRejectedValue(new DomainError("UNAVAILABLE", "ORDER_GATES_UNAVAILABLE", "Synthetic outage."));
    const workspace = await buyer.stages.workspace({ orderId });
    expect(workspace.customerAcknowledgementsPending).toBe(0);
    expect(workspace.stages.find((stage) => stage.key === "phase_1_intake")).toMatchObject({ state: "submitted", locked: true, waitingOn: "team" });
    expect(warn).toHaveBeenCalledWith("pending acknowledgements unavailable", expect.objectContaining({ orderPublicId: orderId, reasonCode: "ORDER_GATES_UNAVAILABLE" }));
  } finally {
    await s.db.cleanup();
  }
});
