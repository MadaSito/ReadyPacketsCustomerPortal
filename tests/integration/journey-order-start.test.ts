/**
 * Increment 21 journey (contract R1–R14, T2–T4): "Start order", the order button, customer-completed phases with
 * automatic and team acceptance, and the exit guard for a phase waiting on the team. Synthetic data only. Real HTTP,
 * CSRF, sessions, audit and MySQL through the assembled harness.
 */
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ulid } from "../../server/core/ids.js";
import { orders, orderStatusHistory, orderWorkflows, orderWorkflowVersions } from "../../server/modules/orders/schema.js";
import { STANDARD_V3_DEFINITION } from "../../server/modules/orders/stageModel.js";
import { acknowledgementText, workflowDefinitionSchema } from "../../server/modules/orders/workflowTypes.js";
import { isPlatformSettingsStore } from "../../server/modules/platform/settingsStore.js";
import {
  Browser, bootstrapAdmin, createSystem, registerCustomer, seedProduct, stepUp,
  type ReadyAdmin, type ReadyCustomer, type System, type TrpcResult,
} from "./harness.js";

const drafts = "orders.admin.workflows.drafts";
const workflowKey = "start_journey_fixture";

type Action = "start" | "continue" | "open" | "view";
type OrderView = { publicId: string; statusKey: string; version: number; customerOrderAction: Action; transitions: { to: string; forward?: boolean; forwardWording?: string | null }[] };
type OrderList = { items: { publicId: string; customerOrderAction: Action }[] };
type WorkspaceStage = { key: string; state: string; review: { outcome: string; note: string | null } | null; canSubmit: boolean; canNext: boolean; waitingOn: "payment" | "team" | "status_action" | null };
type Workspace = { version: number; progress: { percent: number }; stages: WorkspaceStage[] };

let sys: System;
let admin: ReadyAdmin;
let owner: ReadyCustomer;
let member: ReadyCustomer;
let outsider: ReadyCustomer;
let productPublicId: string;

const state = (key: string, title: string, kind = "active", tone = "info") => ({ key, label: title, customerLabel: title, kind, tone });
const edge = (from: string, to: string, allowedBy: string[]) => ({ from, to, allowedBy, notifyCustomer: false, requiresNote: false });
const off = { uploadDocuments: true, answerQuestions: false };
const stage = (key: string, statusKeys: string[], review: boolean) => ({
  key, customerLabel: `Synthetic ${key}`, staffLabel: `Synthetic ${key} (staff)`, statusKeys, actions: off,
  folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio" },
  fileSync: { originals: null, conversionStaging: null, intakeDelivery: null },
  acknowledgement: { policy: "none" }, progression: "next", completesOn: "customer",
  adminTasks: review ? ["review_submission"] : [], weight: 1,
});
const everyone = ["customer", "staff", "admin"];
/** Phase one: automatic. Phase two: the team reviews and accepts. Phase three: automatic, finishes the order. */
const definition = {
  states: [
    state("received", "Synthetic received", "initial", "info"), state("awaiting_one", "Synthetic phase one", "active", "warning"),
    state("awaiting_two", "Synthetic phase two", "active", "warning"), state("two_review", "Synthetic phase two review"),
    state("awaiting_three", "Synthetic phase three", "active", "warning"), state("completed", "Completed", "terminal", "success"), state("canceled", "Canceled", "terminal", "neutral"),
  ],
  transitions: [
    edge("received", "awaiting_one", ["staff", "admin"]), edge("received", "canceled", everyone),
    edge("awaiting_one", "awaiting_two", everyone), edge("awaiting_one", "canceled", everyone),
    edge("awaiting_two", "two_review", everyone), edge("two_review", "awaiting_three", everyone), edge("two_review", "canceled", everyone),
    edge("awaiting_three", "completed", everyone),
  ],
  stages: [stage("phase_one", ["received", "awaiting_one"], false), stage("phase_two", ["awaiting_two", "two_review"], true), stage("phase_three", ["awaiting_three"], false)],
};

beforeAll(async () => {
  sys = await createSystem();
  admin = await bootstrapAdmin(sys);
  owner = await registerCustomer(sys, "start.owner@example.test", "Synthetic Start Owner");
  member = await registerCustomer(sys, "start.member@example.test", "Synthetic Start Member");
  outsider = await registerCustomer(sys, "start.outsider@example.test", "Synthetic Start Outsider");
  const { settings } = sys.container.services;
  if (!isPlatformSettingsStore(settings)) throw new Error("Expected the assembled settings store");
  await settings.set("orders.workflow_rules.enabled", true);
  productPublicId = await seedProduct(admin);
  Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret));
  const { publicId: draftId } = Browser.ok(await admin.browser.mutate<{ publicId: string }>(`${drafts}.create`, { from: "blank", workflowKey, name: "Synthetic start workflow" }));
  const saved = Browser.ok(await admin.browser.mutate<{ rowVersion: number; issues: unknown[]; publishable: boolean }>(`${drafts}.save`, {
    draftId, expectedVersion: 1, name: "Synthetic start workflow", definition,
  }));
  expect(saved.publishable, JSON.stringify(saved.issues)).toBe(true);
  Browser.ok(await admin.browser.mutate(`${drafts}.publish`, { draftId, expectedVersion: saved.rowVersion, makeDefault: true }));
}, 120_000);

afterAll(async () => sys?.close());

const view = async (orderId: string, actor = owner.browser) => Browser.ok(await actor.query<OrderView>("orders.get", { orderId }));
const listed = async (orderId: string, actor = owner.browser) =>
  Browser.ok(await actor.query<OrderList>("orders.list", {})).items.find((item) => item.publicId === orderId)?.customerOrderAction;
const workspace = async (orderId: string, actor = owner.browser) => Browser.ok(await actor.query<Workspace>("orders.stages.workspace", { orderId }));
const percent = async (orderId: string) => (await workspace(orderId)).progress.percent;
const phaseStep = async (orderId: string, stageKey: string) => (await workspace(orderId)).stages.find((candidate) => candidate.key === stageKey);
const historyTo = async (orderPublicId: string, toStatus: string) => {
  const [row] = await sys.t.db.select({ id: orders.id }).from(orders).where(eq(orders.publicId, orderPublicId));
  return (await sys.t.db.select().from(orderStatusHistory).where(eq(orderStatusHistory.orderId, row!.id))).filter((entry) => entry.toStatus === toStatus);
};
const submit = async (orderId: string, stageKey: string, actor = owner.browser) =>
  actor.mutate("orders.stages.submit", { orderId, stageKey, expectedVersion: (await workspace(orderId, actor)).version });

function expectRefused(result: TrpcResult, status: number, domainCode: string, reasonCode?: string) {
  expect(result.status, result.res.text).toBe(status);
  expect(result.error?.safe).toMatchObject({ domainCode, ...(reasonCode ? { reasonCode } : {}), requestId: result.requestId });
}

it("Start order once, Continue, customer phases with automatic and team acceptance, and View at the end", async () => {
  const { publicId: orderId } = Browser.ok(await owner.browser.mutate<{ publicId: string }>("orders.create", {
    items: [{ productPublicId, quantity: 1 }], idempotencyKey: "start-synthetic-order", projectName: "Synthetic start order",
  }));
  const grant = Browser.ok(await owner.browser.mutate<{ publicId: string }>("orders.sharing.invite", { orderId, email: member.email, role: "contributor" }));
  Browser.ok(await member.browser.mutate("orders.sharing.respond", { grantId: grant.publicId, accept: true }));
  // QA click-through 3d314197: "received" belongs to phase one, which the customer submits, so the owner can already
  // act (Submit) and the button is "start" (R6: an open customer-actionable phase), from the shared customerPhaseStep.
  expect((await view(orderId)).customerOrderAction).toBe("start");
  expect(await phaseStep(orderId, "phase_one")).toMatchObject({ canSubmit: true, canNext: false, waitingOn: null });
  const received = await view(orderId, admin.browser);
  Browser.ok(await admin.browser.mutate("orders.transition", { orderId, expectedVersion: received.version, toStatus: "awaiting_one" }));

  // R6: the owner sees "start" on the list and the detail; a non-owner member sees "open".
  expect((await view(orderId)).customerOrderAction).toBe("start");
  expect(await listed(orderId)).toBe("start");
  expect((await view(orderId, member.browser)).customerOrderAction).toBe("open");

  // R7: refusals for a non-owner member, staff and an outsider; none of them stamps the start.
  expectRefused(await member.browser.mutate("orders.start", { orderId }), 403, "FORBIDDEN", "OWNER_ONLY");
  expectRefused(await admin.browser.mutate("orders.start", { orderId }), 403, "FORBIDDEN", "ORDER_OWNER_ONLY");
  expectRefused(await outsider.browser.mutate("orders.start", { orderId }), 404, "NOT_FOUND");
  expect(await sys.audit({ eventName: "order.customer_started" })).toEqual([]);

  // R7: the owner's first call stamps once; the second changes nothing, writes no event and never bumps the version.
  const before = await view(orderId);
  const first = await owner.browser.mutate<{ started: boolean; changed: boolean }>("orders.start", { orderId });
  expect(Browser.ok(first)).toEqual({ started: true, changed: true });
  const second = await owner.browser.mutate<{ started: boolean; changed: boolean }>("orders.start", { orderId });
  expect(Browser.ok(second)).toEqual({ started: true, changed: false });
  expect(await sys.audit({ eventName: "order.customer_started" })).toHaveLength(1);
  expect(await sys.audit({ requestId: first.requestId, eventName: "order.customer_started" })).toHaveLength(1);
  const [row] = await sys.t.db.select().from(orders).where(eq(orders.publicId, orderId));
  expect(row!.customerStartedAt).not.toBeNull();
  const started = await view(orderId);
  const startedPercent = await percent(orderId);
  expect(started).toMatchObject({ version: before.version, statusKey: before.statusKey, customerOrderAction: "continue" });
  expect(await listed(orderId)).toBe("continue");

  // R9/R11: phase one completes when the customer submits; automatic acceptance opens phase two at once.
  const one = await submit(orderId, "phase_one");
  Browser.ok(one);
  expect(await sys.audit({ requestId: one.requestId, eventName: "order.stage.submitted" })).toEqual([
    expect.objectContaining({ attributes: expect.objectContaining({ completes_on: "customer", acceptance: "automatic" }) }),
  ]);
  const afterOne = await view(orderId);
  expect(afterOne.statusKey).toBe("awaiting_two");
  const onePercent = await percent(orderId);
  expect(onePercent).toBeGreaterThan(startedPercent);

  // Editor defaults (progression "next" + "When the customer submits") on a middle phase: Submit, never Next.
  expect(await phaseStep(orderId, "phase_two")).toMatchObject({ canSubmit: true, canNext: false, waitingOn: null });
  const nextRefused = await owner.browser.mutate("orders.stages.next", { orderId, stageKey: "phase_two", expectedVersion: (await workspace(orderId)).version });
  expect(nextRefused.error?.safe).toMatchObject({ reasonCode: "STAGE_PROGRESSION" });
  // R12/R12a: phase two waits on the team after Submit; the customer can neither leave it nor accept it.
  Browser.ok(await submit(orderId, "phase_two"));
  const waiting = await view(orderId);
  expect(waiting.statusKey).toBe("two_review");
  expect(await percent(orderId)).toBe(onePercent);
  expect(waiting.transitions.map((t) => t.to)).not.toContain("awaiting_three");
  expect(waiting.customerOrderAction).toBe("open");
  expect(await phaseStep(orderId, "phase_two")).toMatchObject({ canSubmit: false, canNext: false, waitingOn: "team" });
  const blocked = await owner.browser.mutate("orders.transition", { orderId, expectedVersion: waiting.version, toStatus: "awaiting_three" });
  expect(blocked.status, blocked.res.text).toBe(409);
  expect(blocked.error?.safe).toMatchObject({ reasonCode: "STAGE_REVIEW_PENDING" });
  const selfReview = await owner.browser.mutate("orders.stages.review", { orderId, stageKey: "phase_two", expectedVersion: waiting.version, outcome: "accepted" });
  expect(selfReview.status).toBe(403);
  expect((await view(orderId)).version).toBe(waiting.version);

  // The team accepts (review_submission): progress rises and the customer may move on.
  const staffSide = await workspace(orderId, admin.browser);
  Browser.ok(await admin.browser.mutate("orders.stages.review", { orderId, stageKey: "phase_two", expectedVersion: staffSide.version, outcome: "accepted" }));
  const accepted = await view(orderId);
  expect(await percent(orderId)).toBeGreaterThan(onePercent);
  // Lead ruling (b): the customer's single forward choice (two_review → awaiting_three) is taken as a SYSTEM move,
  // recorded with its own reason; the review audit names the staff member.
  expect(accepted.statusKey).toBe("awaiting_three");
  const [systemMove] = await historyTo(orderId, "awaiting_three");
  expect(systemMove).toMatchObject({ actorRole: "system", actorUserId: null, reasonCode: "STAGE_REVIEW_ACCEPTED_CUSTOMER_STEP" });
  expect(await sys.audit({ eventName: "order.stage.reviewed" })).toEqual(
    expect.arrayContaining([expect.objectContaining({ attributes: expect.objectContaining({ moved_to: "awaiting_three", moved_by: "system" }) })]),
  );

  // A replay of the phase two submit with an old version changes nothing.
  const stale = await owner.browser.mutate("orders.stages.submit", { orderId, stageKey: "phase_two", expectedVersion: waiting.version });
  expect(stale.status).toBeGreaterThanOrEqual(400);
  expect((await view(orderId)).version).toBe(accepted.version);

  // Phase three (the last) with automatic acceptance: every phase is done, so progress is 99 % (capped until the
  // status is done, shared/workflowStages.ts). On the final phase the status never moves by itself (contract R12c);
  // the customer's one terminal choice ("completed") is theirs to pick, so the button is "continue" and the phase
  // shows the decision; here the team closes the order instead; then progress is 100 % and the button is "view".
  expect(await phaseStep(orderId, "phase_three")).toMatchObject({ canSubmit: true, canNext: false, waitingOn: null });
  Browser.ok(await submit(orderId, "phase_three"));
  expect(await percent(orderId)).toBe(99);
  const last = await view(orderId);
  expect(last).toMatchObject({ statusKey: "awaiting_three", customerOrderAction: "continue" });
  expect(last.transitions.map((t) => t.to)).toContain("completed");
  expect(await phaseStep(orderId, "phase_three")).toMatchObject({ canSubmit: false, canNext: false, waitingOn: "status_action" });
  const staffLast = await view(orderId, admin.browser);
  Browser.ok(await admin.browser.mutate("orders.transition", { orderId, expectedVersion: staffLast.version, toStatus: "completed" }));
  expect(await view(orderId)).toMatchObject({ statusKey: "completed", customerOrderAction: "view" });
  expect(await percent(orderId)).toBe(100);
  expect(await listed(orderId)).toBe("view");
  expect((await view(orderId, member.browser)).customerOrderAction).toBe("view");
}, 180_000);

/**
 * QA click-through 3d314197 (lead rulings a and b): the two-choice case, built exactly as the phase editor's defaults
 * leave it (progression "next", "When the customer submits"). Phase one: automatic acceptance with a forward and a
 * terminal customer choice; phase two: team acceptance with a forward and a terminal customer choice; phase three:
 * the last phase, one terminal customer choice.
 */
const twoChoiceKey = "two_choice_journey_fixture";
const twoChoice = {
  states: definition.states,
  transitions: [
    edge("received", "awaiting_one", ["staff", "admin"]), edge("received", "canceled", everyone),
    edge("awaiting_one", "awaiting_two", everyone), edge("awaiting_one", "completed", ["customer"]), edge("awaiting_one", "canceled", everyone),
    edge("awaiting_two", "two_review", everyone), edge("two_review", "awaiting_three", everyone), edge("two_review", "completed", ["customer"]), edge("two_review", "canceled", everyone),
    edge("awaiting_three", "completed", everyone),
  ],
  stages: definition.stages,
};

it("two customer choices: the customer decides after an automatic and after a team acceptance", async () => {
  const { publicId: draftId } = Browser.ok(await admin.browser.mutate<{ publicId: string }>(`${drafts}.create`, { from: "blank", workflowKey: twoChoiceKey, name: "Synthetic two-choice workflow" }));
  const saved = Browser.ok(await admin.browser.mutate<{ rowVersion: number; issues: unknown[]; publishable: boolean }>(`${drafts}.save`, {
    draftId, expectedVersion: 1, name: "Synthetic two-choice workflow", definition: twoChoice,
  }));
  expect(saved.publishable, JSON.stringify(saved.issues)).toBe(true);
  Browser.ok(await admin.browser.mutate(`${drafts}.publish`, { draftId, expectedVersion: saved.rowVersion, makeDefault: true }));

  const { publicId: orderId } = Browser.ok(await owner.browser.mutate<{ publicId: string }>("orders.create", {
    items: [{ productPublicId, quantity: 1 }], idempotencyKey: "two-choice-synthetic-order", projectName: "Synthetic two-choice order",
  }));
  const received = await view(orderId, admin.browser);
  Browser.ok(await admin.browser.mutate("orders.transition", { orderId, expectedVersion: received.version, toStatus: "awaiting_one" }));
  Browser.ok(await owner.browser.mutate("orders.start", { orderId }));

  // First phase, unsubmitted: Submit only; its choices are not offered and Next is refused (the QA dead end).
  expect(await phaseStep(orderId, "phase_one")).toMatchObject({ canSubmit: true, canNext: false, waitingOn: null });
  const open = await view(orderId);
  expect(open.transitions.map((t) => t.to)).not.toContain("awaiting_two");
  expect(open.transitions.map((t) => t.to)).not.toContain("completed");
  expect(open.customerOrderAction).toBe("continue");
  const nextRefused = await owner.browser.mutate("orders.stages.next", { orderId, stageKey: "phase_one", expectedVersion: open.version });
  expect(nextRefused.error?.safe).toMatchObject({ reasonCode: "STAGE_PROGRESSION" });

  // Ruling (a): automatic acceptance with two choices → the phase is accepted, the status stays, the customer decides.
  const one = await submit(orderId, "phase_one");
  Browser.ok(one);
  expect(await sys.audit({ requestId: one.requestId, eventName: "order.stage.submitted" })).toEqual([
    expect.objectContaining({ attributes: expect.objectContaining({ acceptance: "automatic", moved_to: "none" }) }),
  ]);
  const decide = await view(orderId);
  expect(decide).toMatchObject({ statusKey: "awaiting_one", customerOrderAction: "continue" });
  expect(decide.transitions.map((t) => t.to)).toEqual(expect.arrayContaining(["awaiting_two", "completed"]));
  expect(await phaseStep(orderId, "phase_one")).toMatchObject({ canSubmit: false, canNext: false, waitingOn: "status_action" });
  const pickOne = await owner.browser.mutate("orders.transition", { orderId, expectedVersion: decide.version, toStatus: "awaiting_two" });
  Browser.ok(pickOne);
  expect((await historyTo(orderId, "awaiting_two"))[0]).toMatchObject({ actorRole: "customer", actorUserId: expect.any(Number) });

  // Middle phase, team acceptance: waits for the team after Submit.
  Browser.ok(await submit(orderId, "phase_two"));
  expect(await view(orderId)).toMatchObject({ statusKey: "two_review", customerOrderAction: "open" });
  expect(await phaseStep(orderId, "phase_two")).toMatchObject({ waitingOn: "team" });
  // QA item 9 (manual acceptance): "Request changes" on an unlocked phase reopens it for the customer in one action;
  // they see the note, the button reads Continue, and they change and resubmit.
  const changes = await admin.browser.mutate("orders.stages.review", {
    orderId, stageKey: "phase_two", expectedVersion: (await workspace(orderId, admin.browser)).version, outcome: "changes_requested", note: "Synthetic: please add page two.",
  });
  Browser.ok(changes);
  expect(await sys.audit({ requestId: changes.requestId, eventName: "order.stage.reviewed" })).toEqual([
    expect.objectContaining({ attributes: expect.objectContaining({ outcome: "changes_requested", reopened_for_changes: true }) }),
  ]);
  expect(await phaseStep(orderId, "phase_two")).toMatchObject({ state: "reopened", canSubmit: true, canNext: false, waitingOn: null, review: { outcome: "changes_requested", note: "Synthetic: please add page two." } });
  expect((await view(orderId)).customerOrderAction).toBe("continue");
  Browser.ok(await submit(orderId, "phase_two"));
  expect(await phaseStep(orderId, "phase_two")).toMatchObject({ state: "submitted", waitingOn: "team" });
  // The team accepts; two choices → the customer decides.
  const staffSide = await workspace(orderId, admin.browser);
  const reviewed = await admin.browser.mutate("orders.stages.review", { orderId, stageKey: "phase_two", expectedVersion: staffSide.version, outcome: "accepted" });
  Browser.ok(reviewed);
  expect(await sys.audit({ requestId: reviewed.requestId, eventName: "order.stage.reviewed" })).toEqual([
    expect.objectContaining({ attributes: expect.objectContaining({ moved_to: "none", moved_by: "none", customer_decides: true }) }),
  ]);
  const afterReview = await view(orderId);
  expect(afterReview).toMatchObject({ statusKey: "two_review", customerOrderAction: "continue" });
  expect(afterReview.transitions.map((t) => t.to)).toEqual(expect.arrayContaining(["awaiting_three", "completed"]));
  expect(await phaseStep(orderId, "phase_two")).toMatchObject({ canSubmit: false, canNext: false, waitingOn: "status_action" });
  Browser.ok(await owner.browser.mutate("orders.transition", { orderId, expectedVersion: afterReview.version, toStatus: "awaiting_three" }));

  // Last phase: Submit, then the status waits (never moves by itself); the customer's one terminal choice completes it.
  expect(await phaseStep(orderId, "phase_three")).toMatchObject({ canSubmit: true, canNext: false, waitingOn: null });
  Browser.ok(await submit(orderId, "phase_three"));
  expect(await percent(orderId)).toBe(99);
  const last = await view(orderId);
  expect(last).toMatchObject({ statusKey: "awaiting_three", customerOrderAction: "continue" });
  expect(await phaseStep(orderId, "phase_three")).toMatchObject({ waitingOn: "status_action" });
  Browser.ok(await owner.browser.mutate("orders.transition", { orderId, expectedVersion: last.version, toStatus: "completed" }));
  expect(await view(orderId)).toMatchObject({ statusKey: "completed", customerOrderAction: "view" });
  expect(await percent(orderId)).toBe(100);
}, 180_000);

/**
 * QA (3:18 PM): an older-format order (the standard workflow without its phases, as pinned by orders placed before
 * increment 07 or imported from a format 1/2 export) at a customer-decision status. Before this fix the workspace
 * said nothing (waitingOn null) and the customer screen showed "We are working on this phase" with no choice.
 */
it("older-format order at a customer-decision status: the customer is offered Approve / Request changes and approves", async () => {
  const terms = { key: "terms", title: "Synthetic older-format terms", body: "Synthetic: I have read the review terms.", acceptedBy: "customer" as const, requireTypedName: false };
  const { stages: _stages, ...withoutPhases } = STANDARD_V3_DEFINITION;
  void _stages;
  const legacy = workflowDefinitionSchema.parse({
    ...withoutPhases,
    states: withoutPhases.states.map((st) => (st.key === "awaiting_customer" ? { ...st, requirements: { uploads: [], acknowledgements: [terms] } } : st)),
  });
  const { publicId: placed } = Browser.ok(await owner.browser.mutate<{ publicId: string }>("orders.create", {
    items: [{ productPublicId, quantity: 1 }], idempotencyKey: "older-format-synthetic-order", projectName: "Synthetic older-format order",
  }));
  const orderId = ulid();
  await sys.t.db.transaction(async (tx) => {
    const [mine] = await tx.select({ userId: orders.ownerUserId }).from(orders).where(eq(orders.publicId, placed));
    const [workflow] = await tx.insert(orderWorkflows).values({ publicId: ulid(), workflowKey: "journey_older_format", name: "Synthetic older-format workflow", isDefault: false }).$returningId();
    const [version] = await tx.insert(orderWorkflowVersions).values({ publicId: ulid(), workflowId: workflow!.id, versionNumber: 1, definition: legacy }).$returningId();
    await tx.update(orderWorkflows).set({ currentVersionId: version!.id }).where(eq(orderWorkflows.id, workflow!.id));
    await tx.insert(orders).values({
      publicId: orderId, reference: orderId, projectName: "Synthetic older-format order", ownerUserId: mine!.userId, workflowVersionId: version!.id,
      statusKey: "awaiting_customer", subtotalMinor: 100, totalMinor: 100, currency: "USD", paymentState: "paid", customerStartedAt: new Date(),
    });
  });
  const ws = Browser.ok(await owner.browser.query<Workspace & { derived: boolean; workflowFormat: number }>("orders.stages.workspace", { orderId }));
  expect(ws).toMatchObject({ derived: true, workflowFormat: 2 }); // status requirements make it format 2 (as the tester's copy)
  expect(ws.stages.find((candidate) => candidate.key === "awaiting_customer")).toMatchObject({ state: "open", canSubmit: false, canNext: false, waitingOn: "status_action" });
  const detail = await view(orderId);
  expect(detail.transitions.map((t) => t.to)).toEqual(expect.arrayContaining(["delivery_preparing", "revisions"]));
  expect(detail.customerOrderAction).toBe("continue");
  expect(await listed(orderId)).toBe("continue");
  // The status requirement is listed for the customer, who meets it and then approves by the offered choice.
  const needed = Browser.ok(await owner.browser.query<{ unmet: number; acknowledgements: { key: string; canAccept: boolean; textSha256: string }[] }>("orders.requirements.forOrder", { orderId }));
  expect(needed.acknowledgements).toEqual([expect.objectContaining({ key: "terms", canAccept: true })]);
  Browser.ok(await owner.browser.mutate("orders.requirements.acknowledge", {
    orderId, statusKey: "awaiting_customer", ackKey: "terms", textSha256: createHash("sha256").update(acknowledgementText(terms)).digest("hex"),
  }));
  Browser.ok(await owner.browser.mutate("orders.transition", { orderId, expectedVersion: (await view(orderId)).version, toStatus: "delivery_preparing" }));
  expect(await view(orderId)).toMatchObject({ statusKey: "delivery_preparing", customerOrderAction: "open" });
  expect((await workspace(orderId)).stages.find((candidate) => candidate.key === "delivery_preparing")).toMatchObject({ waitingOn: "team" });
}, 120_000);
