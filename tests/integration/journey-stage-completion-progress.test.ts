/**
 * Increment 28.6 Item B — Real-DB integration journey for automatic phase completion percentage:
 *  - B1: All 5 forward paths (customer submit + auto-accept, staff accept, normal status transition,
 *        admin status override, payment confirmation); range draw; delayed job fenced by completionRevision;
 *        reopen + re-complete; multi-phase jump (in phase order, last wins); manual run fences pending delayed job.
 *  - B2: ONLY `stageActions.completion` fires automatically; status, e-mail, dashboard alert, and webhook
 *        actions in the same phase bundle do NOT fire automatically.
 *  - B3: Explicit completion is capped at 99% before a `done` status; customer and console read the same number.
 *  - B5: Console order detail returns server-owned `console.workflow` name + version label.
 *  - B6: One durable audit event per automatic application (`order.completion.updated` / `order.completion.scheduled`)
 *        with actor `system`, `stage_key`, `trigger`, `resolved_percent`, and `delayed` boolean.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, desc, eq } from "drizzle-orm";
import { auditEvents } from "../../server/modules/audit/schema.js";
import { orderCompletionJobs } from "../../server/modules/automations/schema.js";
import { users } from "../../server/modules/identity/schema.js";
import { mailOutbox } from "../../server/modules/jobs/schema.js";
import { orders } from "../../server/modules/orders/schema.js";
import {
  Browser,
  bootstrapAdmin,
  createSystem,
  registerCustomer,
  seedProduct,
  stepUp,
  type ReadyAdmin,
  type ReadyCustomer,
  type System,
} from "./harness.js";

let sys: System;
let admin: ReadyAdmin;
let customer: ReadyCustomer;
let customerPublicId: string;
let productPublicId: string;

const key = (tag: string) => `inc28_6b_${tag}_${Math.random().toString(36).slice(2, 12)}`.padEnd(20, "x");

async function createAndPublishWorkflow(
  workflowKey: string,
  name: string,
  definition: Record<string, unknown>,
): Promise<void> {
  const draft = Browser.ok(
    await admin.browser.mutate<{ publicId: string; version?: number }>("orders.admin.workflows.drafts.create", {
      from: "blank",
      workflowKey,
      name,
    }),
  );
  const saved = Browser.ok(
    await admin.browser.mutate<{ rowVersion: number }>("orders.admin.workflows.drafts.save", {
      draftId: draft.publicId,
      expectedVersion: draft.version ?? 1,
      name,
      definition,
    }),
  );
  Browser.ok(
    await admin.browser.mutate("orders.admin.workflows.drafts.publish", {
      draftId: draft.publicId,
      expectedVersion: saved.rowVersion,
      makeDefault: true,
      changeNote: `Publish ${workflowKey}`,
    }),
  );
}

async function createOrder(projectName: string): Promise<string> {
  const created = Browser.ok(
    await admin.browser.mutate<{ publicId: string }>("orders.admin.createForCustomer", {
      customerPublicId,
      projectName,
      items: [{ productPublicId, quantity: 1 }],
      idempotencyKey: key(projectName.replace(/\W+/g, "_").slice(0, 12)),
    }),
  );
  return created.publicId;
}

async function orderVersion(orderId: string): Promise<number> {
  const detail = Browser.ok(await admin.browser.query<{ version: number }>("orders.admin.get", { orderId }));
  return detail.version;
}

async function progressOf(orderId: string): Promise<{ customer: number; console: number; workflowLabel?: string }> {
  const custWs = Browser.ok(
    await customer.browser.query<{ progress: { percent: number } }>("orders.stages.workspace", { orderId }),
  );
  const consWs = Browser.ok(
    await admin.browser.query<{ progress: { percent: number } }>("orders.stages.workspace", { orderId }),
  );
  const cons = Browser.ok(
    await admin.browser.query<{ console: { workflow: { label: string } } }>("orders.admin.get", {
      orderId,
    }),
  );
  return {
    customer: custWs.progress.percent,
    console: consWs.progress.percent,
    workflowLabel: cons.console.workflow.label,
  };
}

function makeBaseDefinition(stages: Record<string, unknown>[]) {
  return {
    states: [
      { key: "intake", label: "Intake", customerLabel: "Intake", kind: "initial", tone: "info" },
      { key: "review_wait", label: "Waiting review", customerLabel: "In review", kind: "active", tone: "warning" },
      { key: "payment_due", label: "Payment due", customerLabel: "Payment due", kind: "active", tone: "warning" },
      { key: "production", label: "Production", customerLabel: "Production", kind: "active", tone: "info" },
      { key: "qa_check", label: "QA check", customerLabel: "QA check", kind: "active", tone: "info" },
      { key: "packaging", label: "Delivery", customerLabel: "Delivery", kind: "active", tone: "info" },
      { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal", tone: "success" },
    ],
    transitions: [
      { from: "intake", to: "review_wait", allowedBy: ["customer", "staff", "admin", "api"], notifyCustomer: false, requiresNote: false, actionLabel: "Submit intake" },
      { from: "review_wait", to: "payment_due", allowedBy: ["staff", "admin", "api"], notifyCustomer: false, requiresNote: false, actionLabel: "Approve review" },
      { from: "payment_due", to: "production", allowedBy: ["staff", "admin", "api"], notifyCustomer: false, requiresNote: false, actionLabel: "Start production" },
      { from: "production", to: "qa_check", allowedBy: ["staff", "admin", "api"], notifyCustomer: false, requiresNote: false, actionLabel: "Move to QA" },
      { from: "qa_check", to: "packaging", allowedBy: ["staff", "admin", "api"], notifyCustomer: false, requiresNote: false, actionLabel: "Move to delivery" },
      { from: "packaging", to: "completed", allowedBy: ["staff", "admin", "api"], notifyCustomer: false, requiresNote: false, actionLabel: "Complete order" },
      // Multi-phase jump transition
      { from: "intake", to: "qa_check", allowedBy: ["admin"], notifyCustomer: false, requiresNote: false, actionLabel: "Fast-track to QA" },
    ],
    stages,
  };
}

function makeStage(
  keyName: string,
  label: string,
  statusKeys: string[],
  overrides: Record<string, unknown> = {},
) {
  return {
    key: keyName,
    customerLabel: label,
    staffLabel: label,
    statusKeys,
    actions: {
      uploadDocuments: false,
      answerQuestions: false,
      recordAudio: false,
      uploadAudio: false,
      teamFileReview: false,
    },
    acknowledgement: { policy: "none" },
    progression: "next",
    adminTasks: [],
    completesOn: "manual",
    weight: 10,
    ...overrides,
  };
}

beforeAll(async () => {
  sys = await createSystem();
  admin = await bootstrapAdmin(sys, "inc286b.admin@example.test");
  customer = await registerCustomer(sys, "inc286b.customer@example.test", "Zeus Greene");
  const me = Browser.ok(await customer.browser.query<{ user: { publicId: string } }>("identity.me"));
  customerPublicId = me.user.publicId;

  Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret));
  productPublicId = await seedProduct(admin);
}, 120_000);

afterAll(async () => sys?.close());

describe("Increment 28.6 Item B — automatic phase completion percentage", () => {
  it("B1 + B2 + B5 + B6: all 5 forward paths apply completion automatically, customer & console match, non-completion bundle actions do NOT fire", async () => {
    await createAndPublishWorkflow(
      "inc286_five_paths",
      "Increment 28.6 Five Paths",
      makeBaseDefinition([
        // Path 1: customer submit + auto-accept (with OTHER bundle actions configured to prove B2!)
        makeStage("p1_submit", "Phase 1 Submit", ["intake"], {
          progression: "submit_lock",
          completesOn: "customer",
          stageActions: {
            completion: { kind: "fixed", percent: 25, delayMinutes: 0 },
            setStatusKey: "packaging", // MUST NOT fire automatically!
            dashboardAlert: { severity: "warning", text: "Manual alert must not fire automatically" },
          },
        }),
        // Path 2: staff accept (review)
        makeStage("p2_review", "Phase 2 Review", ["review_wait"], {
          progression: "submit_lock",
          adminTasks: ["review_submission"],
          completesOn: "customer",
          stageActions: {
            completion: { kind: "fixed", percent: 45, delayMinutes: 0 },
          },
        }),
        // Path 5: payment confirmation
        makeStage("p3_payment", "Phase 3 Payment", ["payment_due"], {
          progression: "next",
          completesOn: "payment",
          stageActions: {
            completion: { kind: "fixed", percent: 60, delayMinutes: 0 },
          },
        }),
        // Path 3: normal status transition forward
        makeStage("p4_transition", "Phase 4 Transition", ["production"], {
          stageActions: {
            completion: { kind: "fixed", percent: 75, delayMinutes: 0 },
          },
        }),
        // Path 4: admin status override forward
        makeStage("p5_override", "Phase 5 Override", ["qa_check"], {
          stageActions: {
            completion: { kind: "fixed", percent: 88, delayMinutes: 0 },
          },
        }),
        makeStage("p6_delivery", "Phase 6 Delivery", ["packaging"], {
          stageActions: {
            completion: { kind: "fixed", percent: 95, delayMinutes: 0 },
          },
        }),
      ]),
    );

    const orderId = await createOrder("Five Paths Order");

    // B5(a): console header returns server-owned workflow name + version label.
    const initial = await progressOf(orderId);
    expect(initial.workflowLabel).toBe("Increment 28.6 Five Paths (version 1)");
    expect(initial.customer).toBe(0);
    expect(initial.console).toBe(0);

    const alertsBefore = (await sys.container.services.opsAlerts.list({ state: "open" })).items.length;
    const mailBefore = (await sys.t.db.select({ id: mailOutbox.id }).from(mailOutbox)).length;

    // --- Path 1: customer submit + auto-accept ---
    Browser.ok(
      await customer.browser.mutate("orders.stages.submit", {
        orderId,
        stageKey: "p1_submit",
        expectedVersion: await orderVersion(orderId),
      }),
    );
    const afterP1 = await progressOf(orderId);
    expect(afterP1.customer).toBe(25);
    expect(afterP1.console).toBe(25);

    // B2: status was NOT jumped to "packaging" by stageActions.setStatusKey, no alert created, no template mail sent.
    const [rowAfterP1] = await sys.t.db
      .select({ statusKey: orders.statusKey })
      .from(orders)
      .where(eq(orders.publicId, orderId))
      .limit(1);
    expect(rowAfterP1?.statusKey).toBe("review_wait");
    expect((await sys.container.services.opsAlerts.list({ state: "open" })).items.length).toBe(alertsBefore);
    expect((await sys.t.db.select({ id: mailOutbox.id }).from(mailOutbox)).length).toBe(mailBefore);

    // B6: durable audit event for Path 1
    const [p1Audit] = await sys.t.db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.orderPublicId, orderId), eq(auditEvents.eventName, "order.completion.updated")))
      .orderBy(desc(auditEvents.id))
      .limit(1);
    expect(p1Audit?.actorRole).toBe("system");
    expect(p1Audit?.attributes).toMatchObject({
      stage_key: "p1_submit",
      trigger: "stage_submit",
      resolved_percent: 25,
      delayed: false,
      automatic: true,
    });

    // --- Path 2: customer submits review-required phase (NOT applied yet), then staff accepts ---
    Browser.ok(
      await customer.browser.mutate("orders.stages.submit", {
        orderId,
        stageKey: "p2_review",
        expectedVersion: await orderVersion(orderId),
      }),
    );
    expect((await progressOf(orderId)).customer).toBe(25);

    Browser.ok(
      await admin.browser.mutate("orders.stages.review", {
        orderId,
        stageKey: "p2_review",
        expectedVersion: await orderVersion(orderId),
        outcome: "accepted",
      }),
    );
    const afterP2 = await progressOf(orderId);
    expect(afterP2.customer).toBe(45);
    expect(afterP2.console).toBe(45);

    // --- Path 5: payment confirmation (completesOn: "payment") ---
    Browser.ok(
      await admin.browser.mutate("compliance.invoices.admin.settleOrderPayment", {
        orderPublicId: orderId,
        settlement: "paid_outside",
        method: "check",
        reference: "CHK-B1",
        idempotencyKey: key("pay_p3"),
      }),
    );
    const afterP3 = await progressOf(orderId);
    expect(afterP3.customer).toBe(60);
    expect(afterP3.console).toBe(60);

    // --- Path 3: normal status transition forward out of p4_transition ---
    const detailP4 = Browser.ok(
      await admin.browser.query<{ version: number }>("orders.admin.get", { orderId }),
    );
    Browser.ok(
      await admin.browser.mutate("orders.transition", {
        orderId,
        toStatus: "qa_check",
        expectedVersion: detailP4.version,
      }),
    );
    const afterP4 = await progressOf(orderId);
    expect(afterP4.customer).toBe(75);
    expect(afterP4.console).toBe(75);

    // --- Path 4: admin status override forward out of p5_override ---
    const [orderRowP5] = await sys.t.db
      .select({ id: orders.id })
      .from(orders)
      .where(eq(orders.publicId, orderId))
      .limit(1);
    const adminMe = Browser.ok(await admin.browser.query<{ user: { publicId: string } }>("identity.me"));
    const [adminUserRow] = await sys.t.db
      .select({ id: users.id, publicId: users.publicId })
      .from(users)
      .where(eq(users.publicId, adminMe.user.publicId))
      .limit(1);
    await sys.t.db.transaction((tx) =>
      sys.container.services.orders.orders.applyStatusInTx(tx, {
        orderId: orderRowP5!.id,
        toStatus: "packaging",
        principal: {
          userId: adminUserRow!.id,
          userPublicId: adminUserRow!.publicId,
          role: "admin",
          sessionId: "01TESTSESSION00000000000000",
          state: "full",
          pendingSteps: [],
          authMethod: "local",
          authenticatedAt: sys.clock.now(),
          mfaVerifiedAt: sys.clock.now(),
          stepUpAt: sys.clock.now(),
          csrfSecret: "synthetic-csrf-for-test",
        },
        actor: "admin",
        mode: "override",
        reasonCode: "ADMIN_STATUS_OVERRIDE",
        overrideReason: "Verified QA check offline — advancing to delivery",
      }),
    );
    const afterP5 = await progressOf(orderId);
    expect(afterP5.customer).toBe(88);
    expect(afterP5.console).toBe(88);

    const p5Audits = await sys.t.db
      .select({ attributes: auditEvents.attributes })
      .from(auditEvents)
      .where(and(eq(auditEvents.orderPublicId, orderId), eq(auditEvents.eventName, "order.completion.updated")));
    expect(p5Audits.some((a) => a.attributes?.stage_key === "p5_override" && a.attributes?.trigger === "stage_override")).toBe(true);
  });

  it("B1 (range, multi-phase jump, reopen + re-complete) + B3 (cap at 99 before done)", async () => {
    await createAndPublishWorkflow(
      "inc286_range_jump_cap",
      "Increment 28.6 Range Jump Cap",
      makeBaseDefinition([
        makeStage("p1_range", "Phase 1 Range", ["intake"], {
          progression: "submit_lock",
          completesOn: "customer",
          stageActions: {
            completion: { kind: "range", min: 31, max: 39, delayMinutes: 0 },
          },
        }),
        makeStage("p2_mid", "Phase 2 Mid", ["review_wait"], {
          stageActions: {
            completion: { kind: "fixed", percent: 52, delayMinutes: 0 },
          },
        }),
        makeStage("p3_jump_last", "Phase 3 Last Jumped", ["payment_due"], {
          stageActions: {
            completion: { kind: "fixed", percent: 68, delayMinutes: 0 },
          },
        }),
        makeStage("p4_cap100", "Phase 4 Cap 100", ["production"], {
          stageActions: {
            completion: { kind: "fixed", percent: 100, delayMinutes: 0 },
          },
        }),
        makeStage("p5_qa", "Phase 5 QA", ["qa_check"]),
        makeStage("p6_del", "Phase 6 Delivery", ["packaging"]),
      ]),
    );

    // 1. Range draw + Reopen then re-complete
    const rangeOrder = await createOrder("Range And Reopen Order");
    Browser.ok(
      await customer.browser.mutate("orders.stages.submit", {
        orderId: rangeOrder,
        stageKey: "p1_range",
        expectedVersion: await orderVersion(rangeOrder),
      }),
    );
    const afterRange = await progressOf(rangeOrder);
    expect(afterRange.customer).toBeGreaterThanOrEqual(31);
    expect(afterRange.customer).toBeLessThanOrEqual(39);
    expect(afterRange.console).toBe(afterRange.customer);

    const [rangeJob] = await sys.t.db
      .select()
      .from(orderCompletionJobs)
      .where(eq(orderCompletionJobs.orderPublicId, rangeOrder))
      .limit(1);
    expect(rangeJob?.policyKind).toBe("range");
    expect(rangeJob?.minPercent).toBe(31);
    expect(rangeJob?.maxPercent).toBe(39);
    expect(rangeJob?.resolvedPercent).toBe(afterRange.customer);

    // Reopen p1_range (lowers progress) then re-complete p1_range -> applies again!
    Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret));
    Browser.ok(
      await admin.browser.mutate("orders.stages.reopen", {
        orderId: rangeOrder,
        stageKey: "p1_range",
        expectedVersion: await orderVersion(rangeOrder),
        reason: "Customer needs to update intake answers",
        confirm: true,
      }),
    );
    const afterReopen = await progressOf(rangeOrder);
    expect(afterReopen.customer).toBeLessThan(31);

    Browser.ok(
      await customer.browser.mutate("orders.stages.submit", {
        orderId: rangeOrder,
        stageKey: "p1_range",
        expectedVersion: await orderVersion(rangeOrder),
      }),
    );
    const afterRecomplete = await progressOf(rangeOrder);
    expect(afterRecomplete.customer).toBeGreaterThanOrEqual(31);
    expect(afterRecomplete.customer).toBeLessThanOrEqual(39);
    const jobsAfterRecomplete = await sys.t.db
      .select()
      .from(orderCompletionJobs)
      .where(eq(orderCompletionJobs.orderPublicId, rangeOrder));
    expect(jobsAfterRecomplete.length).toBe(2);

    // 2. Multi-phase jump: intake -> qa_check passes p1_range, p2_mid, p3_jump_last, p4_cap100!
    // Wait: let's jump from intake -> qa_check where p4_cap100 has 100% -> B3 caps it at 99%!
    const jumpOrder = await createOrder("Jump And Cap Order");
    const jumpDetail = Browser.ok(
      await admin.browser.query<{ version: number }>("orders.admin.get", { orderId: jumpOrder }),
    );
    Browser.ok(
      await admin.browser.mutate("orders.transition", {
        orderId: jumpOrder,
        toStatus: "qa_check",
        expectedVersion: jumpDetail.version,
      }),
    );
    const afterJump = await progressOf(jumpOrder);
    // p4_cap100 was the last passed phase (fixed 100%), capped at 99 before a done status!
    expect(afterJump.customer).toBe(99);
    expect(afterJump.console).toBe(99);

    // Moving to done status ("completed") reaches 100% on both customer and console.
    const d2 = Browser.ok(await admin.browser.query<{ version: number }>("orders.admin.get", { orderId: jumpOrder }));
    Browser.ok(
      await admin.browser.mutate("orders.transition", {
        orderId: jumpOrder,
        toStatus: "packaging",
        expectedVersion: d2.version,
      }),
    );
    const d3 = Browser.ok(await admin.browser.query<{ version: number }>("orders.admin.get", { orderId: jumpOrder }));
    Browser.ok(
      await admin.browser.mutate("orders.transition", {
        orderId: jumpOrder,
        toStatus: "completed",
        expectedVersion: d3.version,
      }),
    );
    const afterDone = await progressOf(jumpOrder);
    expect(afterDone.customer).toBe(100);
    expect(afterDone.console).toBe(100);
  });

  it("B1 (delayed completion): schedules job fenced by completionRevision, applies when due, and does not double-apply if superseded", async () => {
    await createAndPublishWorkflow(
      "inc286_delayed",
      "Increment 28.6 Delayed",
      makeBaseDefinition([
        makeStage("p1_delayed", "Phase 1 Delayed", ["intake"], {
          progression: "submit_lock",
          completesOn: "customer",
          stageActions: {
            completion: { kind: "fixed", percent: 72, delayMinutes: 15 },
          },
        }),
        makeStage("p2_next", "Phase 2 Next", ["review_wait"]),
        makeStage("p3_pay", "Phase 3 Pay", ["payment_due"]),
        makeStage("p4_prod", "Phase 4 Prod", ["production"]),
        makeStage("p5_qa", "Phase 5 QA", ["qa_check"]),
        makeStage("p6_del", "Phase 6 Del", ["packaging"]),
      ]),
    );

    const delayedOrder = await createOrder("Delayed Completion Order");
    Browser.ok(
      await customer.browser.mutate("orders.stages.submit", {
        orderId: delayedOrder,
        stageKey: "p1_delayed",
        expectedVersion: await orderVersion(delayedOrder),
      }),
    );

    // Immediately after submit, explicit 72% has NOT applied yet; job is scheduled.
    const beforeDue = await progressOf(delayedOrder);
    expect(beforeDue.customer).toBeLessThan(72);

    const [scheduledRow] = await sys.t.db
      .select()
      .from(orderCompletionJobs)
      .where(eq(orderCompletionJobs.orderPublicId, delayedOrder))
      .limit(1);
    expect(scheduledRow?.state).toBe("scheduled");
    expect(scheduledRow?.resolvedPercent).toBe(72);
    expect(scheduledRow?.delayMinutes).toBe(15);

    const [schedAudit] = await sys.t.db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.orderPublicId, delayedOrder), eq(auditEvents.eventName, "order.completion.scheduled")))
      .limit(1);
    expect(schedAudit?.actorRole).toBe("system");
    expect(schedAudit?.attributes).toMatchObject({
      stage_key: "p1_delayed",
      trigger: "stage_submit",
      resolved_percent: 72,
      delayed: true,
      automatic: true,
    });

    // Advance fake clock past 15 minutes and drain background jobs -> 72% applies!
    sys.clock.advance(16 * 60 * 1000);
    await sys.drainJobs();

    const afterDue = await progressOf(delayedOrder);
    expect(afterDue.customer).toBe(72);
    expect(afterDue.console).toBe(72);

    const [appliedRow] = await sys.t.db
      .select()
      .from(orderCompletionJobs)
      .where(eq(orderCompletionJobs.publicId, scheduledRow!.publicId))
      .limit(1);
    expect(appliedRow?.state).toBe("applied");

    // Fencing check: a second delayed order where a manual phase action run fires before the delayed
    // auto-completion is due supersedes the pending delayed job so it never double-applies.
    const fencedOrder = await createOrder("Fenced Delayed Order");
    Browser.ok(
      await customer.browser.mutate("orders.stages.submit", {
        orderId: fencedOrder,
        stageKey: "p1_delayed",
        expectedVersion: await orderVersion(fencedOrder),
      }),
    );
    const [pendingAuto] = await sys.t.db
      .select()
      .from(orderCompletionJobs)
      .where(eq(orderCompletionJobs.orderPublicId, fencedOrder))
      .limit(1);
    expect(pendingAuto?.state).toBe("scheduled");

    const preview = Browser.ok(
      await admin.browser.query<{ confirmationToken: string }>("automations.orderStageActions.previewBundle", {
        orderPublicId: fencedOrder,
        stageKey: "p1_delayed",
      }),
    );
    Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret));
    Browser.ok(
      await admin.browser.mutate("automations.orderStageActions.runBundle", {
        orderPublicId: fencedOrder,
        stageKey: "p1_delayed",
        confirmationToken: preview.confirmationToken,
        idempotencyKey: key("manual_fence"),
      }),
    );
    const [afterManualFence] = await sys.t.db
      .select()
      .from(orderCompletionJobs)
      .where(eq(orderCompletionJobs.publicId, pendingAuto!.publicId))
      .limit(1);
    expect(afterManualFence?.state).toBe("superseded");
  });
});
