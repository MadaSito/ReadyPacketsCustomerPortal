import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "../../core/ids.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { Services } from "../../container.js";
import type { Db } from "../../core/types.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { createTestDeps, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { createOrdersModule, type OrdersModule } from "./index.js";
import { ordersRouter } from "./router.js";
import { orderGrants, orders } from "./schema.js";
import { ORDER_NOTIFY_MAIL } from "./settings.js";
import { FakeEngagement, FakeFiles, fakeIdentity, idemKey, insertUser, ordersTestSchema, type TestUser } from "./testSupport.js";

const makeCaller = createCallerFactory(ordersRouter);

function callerFor(h: TestHarness, user: TestUser) {
  return makeCaller({
    services: h.services,
    session: user.principal,
    request: newRequestContext("test"),
    transport: { issue() {}, clear() {} },
  });
}

async function pageAllBucket(
  caller: ReturnType<typeof callerFor>,
  bucket: "all" | "active" | "needs_attention" | "completed" | "canceled",
  limit = 100,
) {
  const all = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 20; guard += 1) {
    const page = await caller.list({ bucket, limit, ...(cursor ? { cursor } : {}) });
    all.push(...page.items);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return all;
}

describe("Increment 28 — orders.dashboardSummary, orders.list bucket filter & /tasks notice links", () => {
  let t: TestDb;
  let h: TestHarness;
  let mod: OrdersModule;
  let engagement: FakeEngagement;
  let admin: TestUser;
  let staff: TestUser;
  let alice: TestUser;
  let bob: TestUser;
  let scaleCustomer: TestUser;
  let productPublicId: string;
  let defaultWorkflowVersionId: number;

  beforeAll(async () => {
    t = await createTestDb({ schema: ordersTestSchema });
    h = createTestDeps({ db: t.db });
    engagement = new FakeEngagement();
    mod = createOrdersModule(h.deps);
    h.services.orders = mod;
    h.services.identity = fakeIdentity(h, t.db) as unknown as Services["identity"];
    h.services.files = new FakeFiles() as unknown as Services["files"];
    h.services.engagement = engagement as unknown as Services["engagement"];

    admin = await insertUser(h, t.db, { role: "admin", stepUp: true });
    staff = await insertUser(h, t.db, { role: "staff" });
    alice = await insertUser(h, t.db);
    bob = await insertUser(h, t.db);
    scaleCustomer = await insertUser(h, t.db);

    const group = await mod.catalog.createGroup(admin.principal, {
      name: "Synthetic group",
      description: "",
      sortOrder: 0,
      active: true,
    });
    const product = await mod.catalog.createProduct(admin.principal, {
      groupId: group.publicId,
      productKey: "synthetic-summary-item",
      sortOrder: 0,
      active: true,
      name: "Synthetic summary item",
      description: "Demo only",
      features: ["one"],
      priceMinor: 1000,
      currency: "USD",
    });
    productPublicId = product.publicId;
    const seedOrder = await mod.orders.create(bob.principal, {
      projectName: "Bob seed order",
      items: [{ productPublicId, quantity: 1 }],
      idempotencyKey: idemKey(),
    });
    const [seedRow] = await t.db.select({ workflowVersionId: orders.workflowVersionId }).from(orders).where(eq(orders.publicId, seedOrder.publicId));
    defaultWorkflowVersionId = seedRow!.workflowVersionId;
  });

  afterAll(() => t.cleanup());

  async function insertRawOrder(input: {
    ownerUserId: number;
    statusKey: string;
    attention?: "none" | "staff_review" | "customer_response";
    projectName?: string;
    updatedAt?: Date;
    trashedAt?: Date | null;
    purgedAt?: Date | null;
    workflowVersionId?: number;
  }) {
    const now = input.updatedAt ?? h.clock.now();
    const publicId = ulid(now.getTime());
    const reference = `ORD-SYN-${publicId.slice(-8)}`;
    await t.db.insert(orders).values({
      publicId,
      reference,
      ownerUserId: input.ownerUserId,
      workflowVersionId: input.workflowVersionId ?? defaultWorkflowVersionId,
      statusKey: input.statusKey,
      attention: input.attention ?? "none",
      projectName: input.projectName ?? `Synthetic ${reference}`,
      currency: "USD",
      subtotalMinor: 1000,
      discountMinor: 0,
      totalMinor: 1000,
      createdAt: now,
      updatedAt: now,
      trashedAt: input.trashedAt ?? null,
      purgedAt: input.purgedAt ?? null,
    });
    const [row] = await t.db.select({ id: orders.id, publicId: orders.publicId, reference: orders.reference }).from(orders).where(eq(orders.publicId, publicId));
    return row!;
  }

  it("enforces strict schema validation and api rate limit on dashboardSummary and list (N-28i, N-28m)", async () => {
    expect(ordersRouter._def.procedures.dashboardSummary._def.meta).toEqual({ rateLimit: "api" });
    expect(ordersRouter._def.procedures.list._def.meta).toEqual({ rateLimit: "api" });

    const aliceCaller = callerFor(h, alice);
    await expect((aliceCaller as unknown as { dashboardSummary: (x: unknown) => Promise<unknown> }).dashboardSummary({ extra: true })).rejects.toThrow();
    await expect((aliceCaller as unknown as { list: (x: unknown) => Promise<unknown> }).list({ bucket: "invalid_bucket" })).rejects.toThrow();
  });

  it("enforces caller-only scope: staff/admin with orders.read_all get zeros, second customer never leaks, revoked/expired/trashed/tombstoned excluded (L-28f, N-28k)", async () => {
    const now = h.clock.now();
    const aliceActive = await insertRawOrder({
      ownerUserId: alice.id,
      statusKey: "awaiting_customer",
      attention: "customer_response",
      projectName: "Alice needs action",
      updatedAt: new Date(now.getTime() + 1000),
    });
    const aliceCompleted = await insertRawOrder({
      ownerUserId: alice.id,
      statusKey: "delivered",
      attention: "none",
      projectName: "Alice delivered",
    });
    const aliceCanceled = await insertRawOrder({
      ownerUserId: alice.id,
      statusKey: "canceled",
      attention: "none",
      projectName: "Alice canceled",
    });
    const aliceUnknown = await insertRawOrder({
      ownerUserId: alice.id,
      statusKey: "custom_unlisted_status",
      attention: "none",
      projectName: "Alice unknown category",
    });
    await insertRawOrder({
      ownerUserId: alice.id,
      statusKey: "awaiting_customer",
      attention: "customer_response",
      projectName: "Alice trashed",
      trashedAt: now,
    });
    await insertRawOrder({
      ownerUserId: alice.id,
      statusKey: "awaiting_customer",
      attention: "customer_response",
      projectName: "Alice tombstoned",
      purgedAt: now,
    });

    // Grants from Bob to Alice: one active unexpired (counts), one revoked (excluded), one expired (excluded).
    const bobSharedActive = await insertRawOrder({
      ownerUserId: bob.id,
      statusKey: "in_review",
      attention: "staff_review",
      projectName: "Bob shared active",
    });
    const bobSharedRevoked = await insertRawOrder({
      ownerUserId: bob.id,
      statusKey: "in_review",
      attention: "staff_review",
      projectName: "Bob shared revoked",
    });
    const bobSharedExpired = await insertRawOrder({
      ownerUserId: bob.id,
      statusKey: "in_review",
      attention: "staff_review",
      projectName: "Bob shared expired",
    });
    await t.db.insert(orderGrants).values([
      {
        publicId: ulid(),
        orderId: bobSharedActive.id,
        granteeUserId: alice.id,
        inviteeEmailEnc: "enc:alice",
        inviteeEmailIndex: "idx:alice:active",
        role: "viewer",
        status: "active",
        grantedByUserId: bob.id,
        createdAt: now,
        expiresAt: new Date(now.getTime() + 86_400_000),
      },
      {
        publicId: ulid(),
        orderId: bobSharedRevoked.id,
        granteeUserId: alice.id,
        inviteeEmailEnc: "enc:alice",
        inviteeEmailIndex: "idx:alice:revoked",
        role: "viewer",
        status: "revoked",
        grantedByUserId: bob.id,
        createdAt: now,
      },
      {
        publicId: ulid(),
        orderId: bobSharedExpired.id,
        granteeUserId: alice.id,
        inviteeEmailEnc: "enc:alice",
        inviteeEmailIndex: "idx:alice:expired",
        role: "viewer",
        status: "active",
        grantedByUserId: bob.id,
        createdAt: now,
        expiresAt: new Date(now.getTime() - 1000),
      },
    ]);

    // Staff & Admin have orders.read_all, yet hold zero personal/granted orders -> strict zeros (L-28f).
    const staffSummary = await callerFor(h, staff).dashboardSummary({});
    expect(staffSummary).toEqual({ activeCount: 0, completedCount: 0, needsAttentionCount: 0, capped: false, upNext: null });
    const adminSummary = await callerFor(h, admin).dashboardSummary({});
    expect(adminSummary).toEqual({ activeCount: 0, completedCount: 0, needsAttentionCount: 0, capped: false, upNext: null });
    expect((await callerFor(h, staff).list({ bucket: "active" })).items).toEqual([]);

    // Alice's summary: active = aliceActive + aliceUnknown (unknown counts as active, N-28l) + bobSharedActive = 3;
    // completed = aliceCompleted = 1; needsAttention = aliceActive = 1; capped = false.
    const aliceCaller = callerFor(h, alice);
    const aliceSummary = await aliceCaller.dashboardSummary({});
    expect(aliceSummary.activeCount).toBe(3);
    expect(aliceSummary.completedCount).toBe(1);
    expect(aliceSummary.needsAttentionCount).toBe(1);
    expect(aliceSummary.capped).toBe(false);
    expect(aliceSummary.upNext).toMatchObject({
      publicId: aliceActive.publicId,
      reference: aliceActive.reference,
      projectName: "Alice needs action",
      customerOrderAction: "start",
    });

    // Bucket / summary parity for every SQL bucket + needs_attention (L-28h, N-28l, N-28m).
    const activeItems = await pageAllBucket(aliceCaller, "active", 2);
    const completedItems = await pageAllBucket(aliceCaller, "completed", 2);
    const canceledItems = await pageAllBucket(aliceCaller, "canceled", 2);
    const attentionItems = await pageAllBucket(aliceCaller, "needs_attention", 2);
    const allItems = await pageAllBucket(aliceCaller, "all", 2);

    expect(activeItems.map((i) => i.publicId).sort()).toEqual([aliceActive.publicId, aliceUnknown.publicId, bobSharedActive.publicId].sort());
    expect(activeItems).toHaveLength(aliceSummary.activeCount);
    expect(completedItems.map((i) => i.publicId)).toEqual([aliceCompleted.publicId]);
    expect(completedItems).toHaveLength(aliceSummary.completedCount);
    expect(canceledItems.map((i) => i.publicId)).toEqual([aliceCanceled.publicId]);
    expect(attentionItems.map((i) => i.publicId)).toEqual([aliceActive.publicId]);
    expect(attentionItems).toHaveLength(aliceSummary.needsAttentionCount);
    expect(allItems).toHaveLength(5);

    // Bob's scope never includes Alice's orders (zero-trust object-level isolation).
    const bobCaller = callerFor(h, bob);
    const bobAll = await pageAllBucket(bobCaller, "all", 50);
    expect(bobAll.some((i) => i.publicId === aliceActive.publicId || i.publicId === aliceCompleted.publicId)).toBe(false);
  });

  it("maintains exact SQL counts, flips capped above 500 active orders, and keeps constant SQL query count between 5 and 600 orders (L-28f, L-28g)", async () => {
    let queryCount = 0;
    const countingDb = new Proxy(t.db, {
      get(target, key, receiver) {
        if (key === "select" || key === "selectDistinct") queryCount += 1;
        return Reflect.get(target, key, receiver);
      },
    }) as unknown as Db;

    const countingHarness = createTestDeps({ db: countingDb });
    const countingMod = createOrdersModule(countingHarness.deps);
    countingHarness.services.orders = countingMod;
    countingHarness.services.identity = fakeIdentity(countingHarness, countingDb) as unknown as Services["identity"];
    countingHarness.services.files = new FakeFiles() as unknown as Services["files"];
    countingHarness.services.engagement = new FakeEngagement() as unknown as Services["engagement"];

    const baseTime = h.clock.now().getTime();
    const bulkInsert = async (count: number, statusKey: string, attention: "none" | "customer_response", offsetMs: number) => {
      const batch = [];
      for (let i = 0; i < count; i += 1) {
        const ts = new Date(baseTime + offsetMs + i * 10);
        const publicId = ulid(ts.getTime());
        batch.push({
          publicId,
          reference: `ORD-SCL-${publicId.slice(-8)}`,
          ownerUserId: scaleCustomer.id,
          workflowVersionId: defaultWorkflowVersionId,
          statusKey,
          attention,
          projectName: `Scale order ${offsetMs + i}`,
          currency: "USD",
          subtotalMinor: 1000,
          discountMinor: 0,
          totalMinor: 1000,
          createdAt: ts,
          updatedAt: ts,
        });
      }
      for (let i = 0; i < batch.length; i += 100) {
        await t.db.insert(orders).values(batch.slice(i, i + 100));
      }
    };

    // 5 orders: 3 active (2 actionable), 2 completed.
    await bulkInsert(2, "awaiting_customer", "customer_response", 0);
    await bulkInsert(1, "in_review", "none", 10_000);
    await bulkInsert(2, "delivered", "none", 20_000);

    // Warm immutable workflow version cache once.
    await countingMod.orders.dashboardSummary(scaleCustomer.principal);

    queryCount = 0;
    const summary5 = await countingMod.orders.dashboardSummary(scaleCustomer.principal);
    const queriesAt5 = queryCount;
    expect(summary5).toMatchObject({ activeCount: 3, completedCount: 2, needsAttentionCount: 2, capped: false });
    expect(summary5.upNext).not.toBeNull();

    // Scale to 600 orders total: +510 active (513 active total > 500 ceiling), +85 completed (87 completed total).
    await bulkInsert(510, "awaiting_customer", "customer_response", 100_000);
    await bulkInsert(85, "delivered", "none", 5_000_000);

    queryCount = 0;
    const summary600 = await countingMod.orders.dashboardSummary(scaleCustomer.principal);
    const queriesAt600 = queryCount;

    expect(summary600.activeCount).toBe(513);
    expect(summary600.completedCount).toBe(87);
    expect(summary600.capped).toBe(true);
    expect(summary600.needsAttentionCount).toBe(500);
    expect(summary600.upNext).not.toBeNull();
    // Constant SQL query count between 5 and 600 orders (zero per-order query loop).
    expect(queriesAt600).toBe(queriesAt5);

    // Paging orders.list({ bucket: "completed" }) matches exact completedCount (87).
    const scaleCaller = callerFor(h, scaleCustomer);
    const completedPages = await pageAllBucket(scaleCaller, "completed", 50);
    expect(completedPages).toHaveLength(87);
    // Paging orders.list({ bucket: "needs_attention" }) matches bounded needsAttentionCount (500).
    const attentionPages = await pageAllBucket(scaleCaller, "needs_attention", 100);
    expect(attentionPages).toHaveLength(500);
  });

  it("emits /orders/:publicId/tasks for action-needed status & phase-unlock notices, and keeps /orders/:publicId for non-actionable updates (N-28j)", async () => {
    await h.settings.set(ORDER_NOTIFY_MAIL.key, true);
    const order = await mod.orders.create(alice.principal, {
      projectName: "Notice link order",
      items: [{ productPublicId, quantity: 1 }],
      idempotencyKey: idemKey(),
    });
    let view = await mod.assertCanReadOrder(staff.principal, order.publicId);

    // Non-actionable status (in_review): keeps /orders/:publicId.
    engagement.notifications = [];
    h.mailer.sent = [];
    await mod.orders.transition(staff.principal, { orderId: order.publicId, expectedVersion: view.version, toStatus: "in_review" });
    expect(engagement.notifications).toContainEqual(expect.objectContaining({ userId: alice.id, kind: "order.status_changed", link: `/orders/${order.publicId}` }));
    expect(h.mailer.sent).toContainEqual(expect.objectContaining({ template: "orders.status_changed", vars: expect.objectContaining({ link: `/orders/${order.publicId}` }) }));

    // Action-needed status (awaiting_customer): emits /orders/:publicId/tasks.
    view = await mod.assertCanReadOrder(staff.principal, order.publicId);
    engagement.notifications = [];
    h.mailer.sent = [];
    await mod.orders.transition(staff.principal, { orderId: order.publicId, expectedVersion: view.version, toStatus: "awaiting_customer", note: "Please provide details" });
    expect(engagement.notifications).toContainEqual(expect.objectContaining({ userId: alice.id, kind: "order.status_changed", link: `/orders/${order.publicId}/tasks` }));
    expect(h.mailer.sent).toContainEqual(expect.objectContaining({ template: "orders.status_changed", vars: expect.objectContaining({ link: `/orders/${order.publicId}/tasks` }) }));

    // Phase unlock notice emits /orders/:publicId/tasks.
    await h.settings.set("orders.workflow_rules.enabled", true);
    const phasedDef = {
      phases: [
        { key: "phase_a", label: "Phase A" },
        { key: "phase_b", label: "Phase B" },
      ],
      states: [
        { key: "submitted", label: "Submitted", customerLabel: "Submitted", kind: "initial" as const, tone: "info" as const, phase: "phase_a" },
        { key: "in_review", label: "In review", customerLabel: "In review", kind: "active" as const, tone: "info" as const, phase: "phase_a" },
        { key: "in_progress", label: "In progress", customerLabel: "In progress", kind: "active" as const, tone: "info" as const, phase: "phase_b" },
        { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal" as const, tone: "success" as const, phase: "phase_b" },
        { key: "canceled", label: "Canceled", customerLabel: "Canceled", kind: "terminal" as const, tone: "neutral" as const },
      ],
      transitions: [
        { from: "submitted", to: "in_review", allowedBy: ["staff" as const, "admin" as const], notifyCustomer: true, requiresNote: false },
        { from: "submitted", to: "canceled", allowedBy: ["customer" as const, "staff" as const, "admin" as const], notifyCustomer: true, requiresNote: false },
        { from: "in_review", to: "in_progress", allowedBy: ["staff" as const, "admin" as const], notifyCustomer: true, requiresNote: false },
        { from: "in_progress", to: "completed", allowedBy: ["staff" as const, "admin" as const], notifyCustomer: true, requiresNote: false },
      ],
    };
    const draft = await mod.workflows.createDraft(admin.principal, { from: "blank", workflowKey: "unlock_link_wf", name: "Unlock Link WF" });
    await mod.workflows.saveDraft(admin.principal, { draftId: draft.publicId, expectedVersion: draft.rowVersion, name: "Unlock Link WF", definition: phasedDef });
    await mod.workflows.publishDraft(admin.principal, { draftId: draft.publicId, expectedVersion: draft.rowVersion + 1, makeDefault: true });
    const phasedOrder = await mod.orders.create(alice.principal, {
      projectName: "Phase unlock order",
      items: [{ productPublicId, quantity: 1 }],
      idempotencyKey: idemKey(),
    });
    const phasedView = await mod.assertCanReadOrder(staff.principal, phasedOrder.publicId);
    await mod.orders.transition(staff.principal, { orderId: phasedOrder.publicId, expectedVersion: phasedView.version, toStatus: "in_review" });
    await mod.orders.transition(staff.principal, { orderId: phasedOrder.publicId, expectedVersion: phasedView.version + 1, toStatus: "in_progress" });
    engagement.notifications = [];
    await mod.requirements.unlockPhase(admin.principal, { orderId: phasedOrder.publicId, phaseKey: "phase_a", reason: "Customer needs to update", notifyCustomer: true });
    expect(engagement.notifications).toContainEqual(
      expect.objectContaining({ userId: alice.id, kind: "order.phase_unlocked", link: `/orders/${phasedOrder.publicId}/tasks` }),
    );

    // Best-effort fallback: a transient DB error during post-commit notice-link resolution never fails the committed
    // transition and falls back cleanly to /orders/:publicId.
    const fallbackOrder = await mod.orders.create(alice.principal, {
      projectName: "Notice link fallback order",
      items: [{ productPublicId, quantity: 1 }],
      idempotencyKey: idemKey(),
    });
    const fallbackView = await mod.assertCanReadOrder(staff.principal, fallbackOrder.publicId);
    engagement.notifications = [];
    const pool = t.pool as unknown as {
      query: (...args: unknown[]) => unknown;
      execute: (...args: unknown[]) => unknown;
    };
    const origExecute = pool.execute.bind(pool);
    const origQuery = pool.query.bind(pool);
    let injected = false;
    const maybeFail = (fn: (...args: unknown[]) => unknown) => (...args: unknown[]) => {
      const sqlText = typeof args[0] === "string" ? args[0] : (args[0] as { sql?: string } | undefined)?.sql ?? "";
      if (!injected && sqlText.includes("order_stage_progress")) {
        injected = true;
        return Promise.reject(new Error("transient link lookup failure"));
      }
      return fn(...args);
    };
    pool.execute = maybeFail(origExecute);
    pool.query = maybeFail(origQuery);
    try {
      await expect(
        mod.orders.transition(staff.principal, {
          orderId: fallbackOrder.publicId,
          expectedVersion: fallbackView.version,
          toStatus: "in_review",
        }),
      ).resolves.toMatchObject({ statusKey: "in_review" });
    } finally {
      pool.execute = origExecute;
      pool.query = origQuery;
    }
    expect(injected).toBe(true);
    expect(engagement.notifications).toContainEqual(
      expect.objectContaining({ userId: alice.id, kind: "order.status_changed", link: `/orders/${fallbackOrder.publicId}` }),
    );
  });
});
