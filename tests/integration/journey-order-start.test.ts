/**
 * Increment 21 journey (contract R1–R14, T2–T4): "Start order", the order button, customer-completed phases with
 * automatic and team acceptance, and the exit guard for a phase waiting on the team. Synthetic data only. Real HTTP,
 * CSRF, sessions, audit and MySQL through the assembled harness.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { orders } from "../../server/modules/orders/schema.js";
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
type Workspace = { version: number; progress: { percent: number } };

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
  // Before the team opens phase one the order waits on the team, so the owner's button is "open".
  expect((await view(orderId)).customerOrderAction).toBe("open");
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

  // R12/R12a: phase two waits on the team after Submit; the customer can neither leave it nor accept it.
  Browser.ok(await submit(orderId, "phase_two"));
  const waiting = await view(orderId);
  expect(waiting.statusKey).toBe("two_review");
  expect(await percent(orderId)).toBe(onePercent);
  expect(waiting.transitions.map((t) => t.to)).not.toContain("awaiting_three");
  expect(waiting.customerOrderAction).toBe("open");
  const blocked = await owner.browser.mutate("orders.transition", { orderId, expectedVersion: waiting.version, toStatus: "awaiting_three" });
  expect(blocked.status, blocked.res.text).toBe(409);
  expect(blocked.error?.safe).toMatchObject({ reasonCode: "STAGE_REVIEW_PENDING" });
  const selfReview = await owner.browser.mutate("orders.stages.review", { orderId, stageKey: "phase_two", expectedVersion: waiting.version, outcome: "accepted" });
  expect(selfReview.status).toBe(403);
  expect((await view(orderId)).version).toBe(waiting.version);

  // The team accepts (review_submission): progress rises and the customer may move on.
  const staffSide = await workspace(orderId, admin.browser);
  Browser.ok(await admin.browser.mutate("orders.stages.review", { orderId, stageKey: "phase_two", expectedVersion: staffSide.version, outcome: "accepted" }));
  let accepted = await view(orderId);
  expect(await percent(orderId)).toBeGreaterThan(onePercent);
  if (accepted.statusKey === "two_review") {
    expect(accepted.transitions.map((t) => t.to)).toContain("awaiting_three");
    Browser.ok(await owner.browser.mutate("orders.transition", { orderId, expectedVersion: accepted.version, toStatus: "awaiting_three" }));
    accepted = await view(orderId);
  }
  expect(accepted.statusKey).toBe("awaiting_three");

  // A replay of the phase two submit with an old version changes nothing.
  const stale = await owner.browser.mutate("orders.stages.submit", { orderId, stageKey: "phase_two", expectedVersion: waiting.version });
  expect(stale.status).toBeGreaterThanOrEqual(400);
  expect((await view(orderId)).version).toBe(accepted.version);

  // Phase three (the last) with automatic acceptance: every phase is done, so progress is 99 % (capped until the
  // status is done, shared/workflowStages.ts). On the final phase the status waits for staff (contract R12c), so the
  // owner sees "open" until the team closes the order; then progress is 100 % and the button is "view".
  Browser.ok(await submit(orderId, "phase_three"));
  expect(await percent(orderId)).toBe(99);
  const last = await view(orderId);
  expect(last).toMatchObject({ statusKey: "awaiting_three", customerOrderAction: "open" });
  const staffLast = await view(orderId, admin.browser);
  Browser.ok(await admin.browser.mutate("orders.transition", { orderId, expectedVersion: staffLast.version, toStatus: "completed" }));
  expect(await view(orderId)).toMatchObject({ statusKey: "completed", customerOrderAction: "view" });
  expect(await percent(orderId)).toBe(100);
  expect(await listed(orderId)).toBe("view");
  expect((await view(orderId, member.browser)).customerOrderAction).toBe("view");
}, 180_000);
