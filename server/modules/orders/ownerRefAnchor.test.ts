/**
 * Increment 16: orders.owner_ref_history_id — the durable customer-ID anchor, against real MySQL and identity's REAL
 * helpers (orderOwnerRefInTx, refHistoryIdAtInTx, customerRefForOrder). The clock is frozen: anchors follow history
 * ids, never timestamps, so the same millisecond and a clock stepping backwards cannot pick the wrong ID.
 * All data SYNTHETIC (Zeus Greene, project "Ice Queen").
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { desc, eq } from "drizzle-orm";
import { DomainError } from "../../core/errors.js";
import type { Services } from "../../container.js";
import { createTestDeps, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { createIdentityModule } from "../identity/index.js";
import { customerRefHistory, customerRefReservations, users } from "../identity/schema.js";
import { createOrdersModule, type OrdersModule } from "./index.js";
import { orders, PACKET_TIERS } from "./schema.js";
import { FakeEngagement, FakeFiles, fakeIdentity, idemKey, insertUser, ordersTestSchema, type TestUser } from "./testSupport.js";

let t: TestDb;
let h: TestHarness;
let mod: OrdersModule;
let identity: ReturnType<typeof createIdentityModule>;
let admin: TestUser;
const packet: Record<number, string> = {};

const T0 = new Date("2026-11-20T12:00:00.000Z");
const code = (error: unknown) => (error instanceof DomainError ? `${error.code}:${error.reasonCode}` : String(error));
async function expectError(promise: Promise<unknown>, expected: string) {
  try {
    await promise;
  } catch (error) {
    expect(code(error)).toBe(expected);
    return;
  }
  throw new Error(`expected ${expected}`);
}

const create = (user: TestUser, items: number[], extra: { addToOrderPublicId?: string; projectName?: string } = {}) =>
  mod.orders.create(user.principal, { projectName: extra.projectName ?? "Ice Queen", items: items.map((n) => ({ productPublicId: packet[n]!, quantity: 1 })), idempotencyKey: idemKey(), ...extra });

/** What identity's applyReferenceChange writes: one history row (changedAt = the given clock) and the users column. */
async function changeRef(userId: number, previous: string | null, next: string, changedAt: Date): Promise<number> {
  return t.db.transaction(async (tx) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update");
    await tx.insert(customerRefHistory).values({ userId, previousReference: previous, newReference: next, changedByUserId: null, reasonCode: "SYNTHETIC", changedAt });
    await tx.update(users).set({ customerRef: next }).where(eq(users.id, userId));
    const [row] = await tx.select({ id: customerRefHistory.id }).from(customerRefHistory).where(eq(customerRefHistory.userId, userId)).orderBy(desc(customerRefHistory.id)).limit(1);
    return row!.id;
  });
}

async function anchorOf(publicId: string) {
  const [row] = await t.db.select({ anchor: orders.ownerRefHistoryId, ownerUserId: orders.ownerUserId, createdAt: orders.createdAt, stem: orders.referenceStem }).from(orders).where(eq(orders.publicId, publicId));
  return row!;
}

/** The customer ID storage will use for this order (the resolver integrations maintainer wires into storage). */
async function folderRef(publicId: string) {
  const ref = await mod.getOrderRefByPublicId(publicId);
  return identity.customerRefForOrder(ref!.ownerUserId, { refHistoryId: ref!.ownerRefHistoryId ?? null, createdAt: ref!.createdAt });
}

/** A customer with a stored name (Zeus Greene) so the stem reads ZEUGRE. */
async function customer(): Promise<TestUser> {
  const user = await insertUser(h, t.db);
  const name = "Zeus Greene";
  await t.db.update(users).set({ nameEnc: h.deps.crypto.encrypt(name, `users.name:${user.publicId}`) }).where(eq(users.id, user.id));
  return user;
}

beforeAll(async () => {
  t = await createTestDb({ schema: { ...ordersTestSchema, customerRefHistory, customerRefReservations } });
  h = createTestDeps({ db: t.db, now: T0 });
  mod = createOrdersModule(h.deps);
  h.services.orders = mod;
  identity = createIdentityModule(h.deps);
  const fake = fakeIdentity(h, t.db);
  h.services.identity = {
    ...fake,
    // Real identity reads (live users only: a trashed account reads as null) and the real Increment 16 helpers.
    getUser: identity.getUser,
    getUserByPublicId: identity.getUserByPublicId,
    users: identity.users,
    customerRefForOrder: identity.customerRefForOrder,
    portableCustomerRefInTx: identity.portableCustomerRefInTx, // trashed / tombstone imports
  } as unknown as Services["identity"];
  h.services.files = new FakeFiles() as unknown as Services["files"];
  h.services.engagement = new FakeEngagement() as unknown as Services["engagement"];
  admin = await insertUser(h, t.db, { role: "admin", stepUp: true });
  for (const n of [1, 2, 3]) {
    const group = await mod.catalog.createGroup(admin.principal, { name: `Synthetic packet ${n}`, description: "", sortOrder: n, active: true, groupKey: `anchor-${n}`, packetNumber: n });
    await mod.catalog.createProduct(admin.principal, {
      groupId: group.publicId,
      productKey: `anchor-p${n}`,
      sortOrder: n,
      active: true,
      name: `Synthetic packet ${n}`,
      description: "",
      features: [],
      priceMinor: 1000 * n,
      currency: "USD",
      packetNumber: n,
      tier: PACKET_TIERS[0],
    } as Parameters<OrdersModule["catalog"]["createProduct"]>[1]);
  }
  for (const g of await mod.catalog.listAll()) for (const p of g.products) packet[p.packetNumber!] = p.publicId;
}, 120_000);

afterAll(() => t.cleanup());

describe("Increment 16 anchor at order creation", () => {
  it("an owner with no history stores 0; OrderRef carries the anchor next to createdAt", async () => {
    const zeus = await customer();
    const order = await create(zeus, [1]);
    expect(order.reference).toBe("RP-0000-ZEUGRE-ICEQUE-001");
    expect((await anchorOf(order.publicId)).anchor).toBe(0);
    const ref = await mod.getOrderRefByPublicId(order.publicId);
    expect(ref).toMatchObject({ ownerRefHistoryId: 0, createdAt: T0 });
    expect((await mod.getOrderRefById(ref!.id))!.ownerRefHistoryId).toBe(0);
    // First change after the order: the order keeps the ID it was numbered with (none).
    await changeRef(zeus.id, null, "RPCUS-ZEUSGRE-11111111", T0);
    expect(await folderRef(order.publicId)).toBeNull();
  });

  it("create → change → create in the same millisecond: old anchor and stem, then the new; clock stepping back still follows ids", async () => {
    h.clock.set(T0);
    const zeus = await customer();
    const first = await changeRef(zeus.id, null, "RPCUS-ZEUSGRE-AAAAAAAA", T0);
    const a = await create(zeus, [1], { projectName: "Stage One" });
    const second = await changeRef(zeus.id, "RPCUS-ZEUSGRE-AAAAAAAA", "RPCUS-ZEUSGRE-BBBBBBBB", T0); // same millisecond
    const b = await create(zeus, [1], { projectName: "Stage One" });
    // The clock steps BACKWARDS an hour; the change is dated before both orders.
    h.clock.set(new Date(T0.getTime() - 3_600_000));
    const third = await changeRef(zeus.id, "RPCUS-ZEUSGRE-BBBBBBBB", "RPCUS-ZEUSGRE-CCCCCCCC", h.clock.now());
    const c = await create(zeus, [1], { projectName: "Stage One" });
    h.clock.set(T0);

    expect([a.reference, b.reference, c.reference]).toEqual(["RP-AAAA-ZEUGRE-STAGEO-001", "RP-BBBB-ZEUGRE-STAGEO-001", "RP-CCCC-ZEUGRE-STAGEO-001"]);
    expect([(await anchorOf(a.publicId)).anchor, (await anchorOf(b.publicId)).anchor, (await anchorOf(c.publicId)).anchor]).toEqual([first, second, third]);
    // Number and folder agree for every order, whatever the timestamps say.
    expect([await folderRef(a.publicId), await folderRef(b.publicId), await folderRef(c.publicId)]).toEqual(["RPCUS-ZEUSGRE-AAAAAAAA", "RPCUS-ZEUSGRE-BBBBBBBB", "RPCUS-ZEUSGRE-CCCCCCCC"]);
  });

  it("the API path anchors too, and re-decides the owner from a locked current read (suspended or trashed → refused)", async () => {
    const zeus = await customer();
    const id = await changeRef(zeus.id, null, "RPCUS-ZEUSGRE-APIAPIAP", T0);
    const made = await mod.orders.createAsSystem({ ownerPublicId: zeus.publicId, projectName: "Ice Queen", items: [{ productPublicId: packet[1]!, quantity: 1 }], idempotencyKey: idemKey(), correlationId: "corr-anchor" });
    expect((await anchorOf(made.publicId)).anchor).toBe(id);
    expect(await folderRef(made.publicId)).toBe("RPCUS-ZEUSGRE-APIAPIAP");

    const suspended = await customer();
    await t.db.update(users).set({ status: "suspended" }).where(eq(users.id, suspended.id));
    await expectError(mod.orders.createAsSystem({ ownerPublicId: suspended.publicId, projectName: "Ice Queen", items: [{ productPublicId: packet[1]!, quantity: 1 }], idempotencyKey: idemKey(), correlationId: "corr-anchor" }), "VALIDATION:CUSTOMER_NOT_ELIGIBLE");
    const trashed = await customer();
    await t.db.update(users).set({ trashedAt: T0 }).where(eq(users.id, trashed.id));
    await expectError(mod.orders.createAsSystem({ ownerPublicId: trashed.publicId, projectName: "Ice Queen", items: [{ productPublicId: packet[1]!, quantity: 1 }], idempotencyKey: idemKey(), correlationId: "corr-anchor" }), "VALIDATION:CUSTOMER_NOT_ELIGIBLE");
  });
});

describe("Increment 16 anchor of add-on orders", () => {
  it("an addition reusing the root's stem copies the root's anchor, even after a later change", async () => {
    const zeus = await customer();
    const id = await changeRef(zeus.id, null, "RPCUS-ZEUSGRE-ROOTROOT", T0);
    const root = await create(zeus, [1]);
    await changeRef(zeus.id, "RPCUS-ZEUSGRE-ROOTROOT", "RPCUS-ZEUSGRE-NEWNEWNE", T0);
    const addition = await create(zeus, [2], { addToOrderPublicId: root.publicId });
    expect(addition.reference).toBe("RP-ROOT-ZEUGRE-ICEQUE-002");
    expect((await anchorOf(addition.publicId)).anchor).toBe(id);
    expect(await folderRef(addition.publicId)).toBe("RPCUS-ZEUSGRE-ROOTROOT");
  });

  it("a pre-release root (NULL) gives the addition the anchor of the ROOT's time, never NULL; the root stays NULL", async () => {
    const zeus = await customer();
    const before = await changeRef(zeus.id, null, "RPCUS-ZEUSGRE-OLDOLDOL", new Date(T0.getTime() - 86_400_000));
    const root = await create(zeus, [1]);
    await t.db.update(orders).set({ ownerRefHistoryId: null }).where(eq(orders.publicId, root.publicId)); // as before 0014
    await changeRef(zeus.id, "RPCUS-ZEUSGRE-OLDOLDOL", "RPCUS-ZEUSGRE-LATERLAT", new Date(T0.getTime() + 60_000));
    h.clock.set(new Date(T0.getTime() + 120_000));
    const addition = await create(zeus, [2], { addToOrderPublicId: root.publicId });
    h.clock.set(T0);
    expect(addition.reference).toBe("RP-LDOL-ZEUGRE-ICEQUE-002");
    expect((await anchorOf(addition.publicId)).anchor).toBe(before);
    expect((await anchorOf(root.publicId)).anchor).toBeNull();
    expect(await folderRef(addition.publicId)).toBe(await folderRef(root.publicId));
    expect(await folderRef(addition.publicId)).toBe("RPCUS-ZEUSGRE-OLDOLDOL");
  });

  it("clock skew: a NULL root dated before every change resolves via the row that set the legacy answer, or refuses safely", async () => {
    // History ids run against dates: id order X then Y, but Y is dated earlier. Root (NULL) predates both.
    const skew = await customer();
    await t.db.update(users).set({ customerRef: "RPCUS-ZEUSGRE-SKEWSTAR" }).where(eq(users.id, skew.id));
    const root = await create(skew, [1]);
    await t.db.update(orders).set({ ownerRefHistoryId: null, createdAt: new Date(T0.getTime() - 7_200_000) }).where(eq(orders.publicId, root.publicId));
    const setter = await changeRef(skew.id, "RPCUS-ZEUSGRE-SKEWSTAR", "RPCUS-ZEUSGRE-SKEWXXXX", new Date(T0.getTime() - 60_000));
    await changeRef(skew.id, "RPCUS-ZEUSGRE-SKEWXXXX", "RPCUS-ZEUSGRE-SKEWYYYY", new Date(T0.getTime() - 3_600_000));
    const legacy = await identity.customerRefAt(skew.id, new Date(T0.getTime() - 7_200_000));
    expect(legacy).toBe("RPCUS-ZEUSGRE-SKEWXXXX"); // previous ID of the earliest-dated row (Y)
    const addition = await create(skew, [2], { addToOrderPublicId: root.publicId });
    expect((await anchorOf(addition.publicId)).anchor).toBe(setter);
    expect(await folderRef(addition.publicId)).toBe(legacy);

    // Same skew, but no row set the legacy answer (the earliest-dated row's previous ID is absent): refused, nothing written.
    const lost = await customer();
    const lostRoot = await create(lost, [1]);
    await t.db.update(orders).set({ ownerRefHistoryId: null, createdAt: new Date(T0.getTime() - 7_200_000) }).where(eq(orders.publicId, lostRoot.publicId));
    await changeRef(lost.id, null, "RPCUS-ZEUSGRE-LOSTAAAA", new Date(T0.getTime() - 60_000));
    await changeRef(lost.id, "RPCUS-ZEUSGRE-GONEGONE", "RPCUS-ZEUSGRE-LOSTBBBB", new Date(T0.getTime() - 3_600_000));
    const count = async () => (await t.db.select({ id: orders.id }).from(orders).where(eq(orders.ownerUserId, lost.id))).length;
    const before = await count();
    await expectError(create(lost, [2], { addToOrderPublicId: lostRoot.publicId }), "CONFLICT:ADD_ON_TARGET_UNAVAILABLE");
    expect(await count()).toBe(before);
  });
});

describe("Increment 16 anchor on reassignment", () => {
  it("the order takes the new owner's latest history id in the same update (0 when the new owner has none)", async () => {
    const zeus = await customer();
    await changeRef(zeus.id, null, "RPCUS-ZEUSGRE-FROMFROM", T0);
    const order = await create(zeus, [1]);
    const target = await customer();
    await changeRef(target.id, null, "RPCUS-ZEUSGRE-TOTOTOTO", T0);
    const latest = await changeRef(target.id, "RPCUS-ZEUSGRE-TOTOTOTO", "RPCUS-ZEUSGRE-TOLATEST", T0);
    let view = await mod.assertCanReadOrder(admin.principal, order.publicId);
    await mod.orders.reassign(admin.principal, { orderId: order.publicId, targetCustomerPublicId: target.publicId, expectedVersion: view.version, operationId: idemKey(), reasonCode: "MOVE" });
    expect(await anchorOf(order.publicId)).toMatchObject({ ownerUserId: target.id, anchor: latest });
    expect(await folderRef(order.publicId)).toBe("RPCUS-ZEUSGRE-TOLATEST");

    const blank = await customer();
    view = await mod.assertCanReadOrder(admin.principal, order.publicId);
    await mod.orders.reassign(admin.principal, { orderId: order.publicId, targetCustomerPublicId: blank.publicId, expectedVersion: view.version, operationId: idemKey(), reasonCode: "MOVE" });
    expect(await anchorOf(order.publicId)).toMatchObject({ ownerUserId: blank.id, anchor: 0 });
  });
});

describe("Increment 16 anchor of portable imports", () => {
  let seq = 0;
  const importInput = (ownerId: number, extra: Record<string, unknown> = {}) => {
    seq += 1;
    return {
      importId: "imp_anchor",
      sourceInstallationId: "src-anchor",
      sourceOrderPublicId: `SRC-ANCHOR-${seq}`,
      targetOwnerUserId: ownerId,
      projectName: "Ice Queen",
      statusKey: "in_progress",
      totalMinor: 1000,
      currency: "USD",
      createdAt: new Date("2024-01-02T03:04:05.000Z"),
      lineItems: [{ sourcePublicId: `SRC-LI-${seq}`, productPublicId: null, productVersion: null, name: "Old item", description: "", features: [], unitPriceMinor: 1000, currency: "USD", quantity: 1, lineTotalMinor: 1000 }],
      ...extra,
    };
  };
  const importOrder = (input: ReturnType<typeof importInput>) => t.db.transaction((tx) => mod.importOrder(input as Parameters<OrdersModule["importOrder"]>[0], tx));

  it("a live import stores the owner's CURRENT anchor (not the old createdAt), and its number and folder agree", async () => {
    const zeus = await customer();
    await changeRef(zeus.id, null, "RPCUS-ZEUSGRE-IMPFIRST", T0);
    const latest = await changeRef(zeus.id, "RPCUS-ZEUSGRE-IMPFIRST", "RPCUS-ZEUSGRE-IMPNOWNO", T0);
    const imported = await importOrder(importInput(zeus.id));
    expect(imported.reference).toBe("RP-OWNO-ZEUGRE-ICEQUE-001"); // generated stem from the same (current) read
    expect((await anchorOf(imported.publicId)).anchor).toBe(latest);
    expect(await folderRef(imported.publicId)).toBe("RPCUS-ZEUSGRE-IMPNOWNO");
  });

  it("an import child reusing the root's stem copies the root's anchor; an unreproducible NULL root refuses with nothing written", async () => {
    const zeus = await customer();
    const rootAnchor = await changeRef(zeus.id, null, "RPCUS-ZEUSGRE-IMPROOTR", T0);
    const root = await importOrder(importInput(zeus.id));
    await changeRef(zeus.id, "RPCUS-ZEUSGRE-IMPROOTR", "RPCUS-ZEUSGRE-IMPLATER", T0);
    const child = await importOrder(importInput(zeus.id, { groupRootOrderId: root.id }));
    expect((await anchorOf(child.publicId)).anchor).toBe(rootAnchor);
    expect((await anchorOf(child.publicId)).stem).toBe((await anchorOf(root.publicId)).stem);
    expect(await folderRef(child.publicId)).toBe("RPCUS-ZEUSGRE-IMPROOTR");

    // A pre-release root (NULL) dated before skewed history whose legacy answer no row set: refused, nothing written.
    const lost = await customer();
    const lostRoot = await importOrder(importInput(lost.id));
    await t.db.update(orders).set({ ownerRefHistoryId: null }).where(eq(orders.id, lostRoot.id));
    await changeRef(lost.id, null, "RPCUS-ZEUSGRE-IMPLOSTA", new Date(T0.getTime() - 60_000));
    await changeRef(lost.id, "RPCUS-ZEUSGRE-IMPGONEG", "RPCUS-ZEUSGRE-IMPLOSTB", new Date(T0.getTime() - 3_600_000));
    const count = async () => (await t.db.select({ id: orders.id }).from(orders).where(eq(orders.ownerUserId, lost.id))).length;
    const before = await count();
    await expectError(importOrder(importInput(lost.id, { groupRootOrderId: lostRoot.id })), "VALIDATION:IMPORT_GROUP_ROOT_INVALID");
    expect(await count()).toBe(before);
  });

  it("a trashed or tombstone import keeps NULL (pre-release rule by its createdAt)", async () => {
    const zeus = await customer();
    await changeRef(zeus.id, null, "RPCUS-ZEUSGRE-IMPTRASH", T0);
    const trashed = await importOrder(importInput(zeus.id, { trash: { trashedAt: T0, batchId: null, reason: "Synthetic", purgedAt: null } }));
    expect((await anchorOf(trashed.publicId)).anchor).toBeNull();
    const tombstone = await importOrder(importInput(zeus.id, { lineItems: [], totalMinor: 0, trash: { trashedAt: T0, batchId: null, reason: null, purgedAt: T0 } }));
    expect((await anchorOf(tombstone.publicId)).anchor).toBeNull();
  });
});
