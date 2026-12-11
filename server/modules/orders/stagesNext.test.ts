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
import { orders, orderWorkflows, orderWorkflowVersions } from "./schema.js";
import { STANDARD_V3_DEFINITION, stageIndexOfStatus, stageModelOf } from "./stageModel.js";
import { fakeIdentity, insertUser, ordersTestSchema } from "./testSupport.js";
import { DEFAULT_WORKFLOW, transitionsFrom, workflowDefinitionSchema, type WorkflowDefinition } from "./workflowTypes.js";

/** Increment 18 (R8): the workspace's `next` for the last phase, an immediate next phase and a deferred one. */
it("workspace next is null on the last phase and tells immediate from deferred next phases (formats 3 and 1/2)", async () => {
  const db = await createTestDb({ schema: ordersTestSchema });
  try {
    const h = createTestDeps({ db: db.db });
    const mod = createOrdersModule(h.deps);
    Object.assign(h.services, { orders: mod, identity: fakeIdentity(h, db.db) });
    const admin = await insertUser(h, db.db, { role: "admin", stepUp: true });
    const staff = await insertUser(h, db.db, { role: "staff" });
    const customer = await insertUser(h, db.db);
    const caller = createCallerFactory(ordersRouter);
    const as = (session: SessionPrincipal) =>
      caller({ services: h.services, session, request: newRequestContext("test"), transport: { issue() {}, clear() {} } });

    async function orderOn(definition: WorkflowDefinition, statusKey: string) {
      const [workflow] = await db.db.insert(orderWorkflows).values({ publicId: ulid(), workflowKey: `wf_${ulid().slice(-8).toLowerCase()}`, name: "Synthetic" }).$returningId();
      const [version] = await db.db.insert(orderWorkflowVersions).values({
        publicId: ulid(), workflowId: workflow!.id, versionNumber: 1, createdByUserId: admin.id, definition: workflowDefinitionSchema.parse(definition),
      }).$returningId();
      const orderId = ulid();
      await db.db.insert(orders).values({
        publicId: orderId, reference: orderId, projectName: "Synthetic next", ownerUserId: customer.id, workflowVersionId: version!.id,
        statusKey, subtotalMinor: 1000, totalMinor: 1000, currency: "USD", paymentState: "paid",
      });
      return orderId;
    }
    const buyer = as(customer.principal);
    const withMessage: WorkflowDefinition = {
      ...STANDARD_V3_DEFINITION,
      stages: STANDARD_V3_DEFINITION.stages!.map((stage) => (stage.key === "phase_3_review" ? { ...stage, decisionMessage: "Please approve the draft." } : stage)),
    };
    const v3 = await orderOn(withMessage, "awaiting_payment");
    const at = async (statusKey: string) => {
      await db.db.update(orders).set({ statusKey }).where(eq(orders.publicId, v3));
      return buyer.stages.workspace({ orderId: v3 });
    };

    // Payment phase: staff confirm payment, so phase 2 opens later.
    expect((await at("awaiting_payment")).next).toEqual({ number: 2, label: "Phase 1 intake", opensImmediately: false });
    // Submit and lock with a team review: the next phase opens after the review.
    expect((await at("intake_open")).next).toEqual({ number: 3, label: "Phase 2 synthesis", opensImmediately: false });
    // Customer review: Approve (a customer transition) moves straight into delivery.
    const review = await at("awaiting_customer");
    expect(review.next).toEqual({ number: 5, label: "Phase 4 delivery", opensImmediately: true });
    // R15: the phase's decision message (plain text) for "Your decision is needed"; null = default text.
    expect(review.stages.find((stage) => stage.key === "phase_3_review")).toMatchObject({ waitingOn: "status_action", decisionMessage: "Please approve the draft." });
    expect(review.stages.find((stage) => stage.key === "phase_1_intake")!.decisionMessage).toBeNull();
    expect((await at("delivered")).next).toEqual({ number: 7, label: "Closed", opensImmediately: true });
    // Last phase: null, the only case for "Finish order".
    const last = await at("completed");
    expect(last.next).toBeNull();
    expect(last.progress.currentIndex).toBe(last.progress.total - 1);
    // No current phase (canceled): null.
    expect((await at("canceled")).next).toBeNull();
    // Staff see their labels; same numbers.
    await db.db.update(orders).set({ statusKey: "awaiting_customer" }).where(eq(orders.publicId, v3));
    expect((await as(staff.principal).stages.workspace({ orderId: v3 })).next).toMatchObject({ number: 5, opensImmediately: true });

    // Format 1/2 (derived): the same transition logic over the derived phases.
    const legacy = workflowDefinitionSchema.parse(DEFAULT_WORKFLOW);
    const model = stageModelOf(legacy);
    expect(model.derived).toBe(true);
    const derived = await orderOn(DEFAULT_WORKFLOW, "submitted");
    for (const statusKey of ["submitted", "in_review", "awaiting_customer", "in_progress", "delivered", "completed"]) {
      await db.db.update(orders).set({ statusKey }).where(eq(orders.publicId, derived));
      const workspace = await buyer.stages.workspace({ orderId: derived });
      const index = stageIndexOfStatus(model, statusKey);
      const following = index >= 0 ? model.stages[index + 1] : undefined;
      if (!following) {
        expect(workspace.next, statusKey).toBeNull();
        continue;
      }
      const customerTargets = new Set(transitionsFrom(legacy, statusKey, "customer").map((t) => t.to));
      expect(workspace.next, statusKey).toEqual({
        number: index + 2,
        label: following.customerLabel,
        opensImmediately: following.statusKeys.some((key) => key !== statusKey && customerTargets.has(key)),
      });
    }
    await db.db.update(orders).set({ statusKey: "delivered" }).where(eq(orders.publicId, derived));
    const deliveredIndex = stageIndexOfStatus(model, "delivered");
    if (model.stages[deliveredIndex + 1]?.statusKeys.includes("completed"))
      expect((await buyer.stages.workspace({ orderId: derived })).next?.opensImmediately).toBe(true);

    // Increment 19: format 2 with an initial status outside every phase. Stages follow the flow order, so at
    // "submitted" the next phase is the first phase group (not null / "Finish order") and later phases are future.
    const phased: WorkflowDefinition = {
      ...DEFAULT_WORKFLOW,
      phases: [{ key: "phase_review", label: "Review" }, { key: "phase_work", label: "Work" }],
      states: DEFAULT_WORKFLOW.states.map((state) =>
        state.key === "in_review" || state.key === "awaiting_customer" ? { ...state, phase: "phase_review" }
          : state.key === "in_progress" || state.key === "delivered" ? { ...state, phase: "phase_work" } : state),
    };
    expect(stageModelOf(workflowDefinitionSchema.parse(phased)).stages.map((stage) => stage.key))
      .toEqual(["submitted", "phase_review", "phase_work", "completed", "canceled"]);
    const flow = await orderOn(phased, "submitted");
    const start = await buyer.stages.workspace({ orderId: flow });
    expect(start.next).toMatchObject({ number: 2, label: "Review" });
    expect(start.progress.currentIndex).toBe(0);
    expect(start.stages.find((stage) => stage.key === "submitted")!.state).toBe("open");
    for (const key of ["phase_review", "phase_work", "completed"])
      expect(start.stages.find((stage) => stage.key === key)!.state, key).toBe("future");
    await db.db.update(orders).set({ statusKey: "in_progress" }).where(eq(orders.publicId, flow));
    const working = await buyer.stages.workspace({ orderId: flow });
    expect(working.progress.currentIndex).toBe(2);
    expect(working.next).toMatchObject({ number: 4 });
  } finally {
    await db.cleanup();
  }
});
