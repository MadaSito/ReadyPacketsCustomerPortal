/**
 * Increment 18 (R21/R26/R29/R31): "Use customer-ID folders for existing orders". Synthetic data only.
 * Legacy roots stay untouched until an administrator switches them; the switch re-freezes onto the customer-ID
 * layout, keeps the earlier root encrypted for an admin-only list, and never contacts Microsoft 365.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDeps, fakePrincipal, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { SessionPrincipal } from "../../core/types.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { orderFileCustomerRemovals, orderFiles } from "../files/schema.js";
import { users } from "../identity/schema.js";
import { orders } from "../orders/schema.js";
import { createTrashRegistry, unfencedPurgeRunForTests } from "../trash/ports.js";
import { createStorageModule, type StorageModule } from "./index.js";
import { decodeFrozenRoot, managedRootAad } from "./managedFileSync.js";
import { ROOT_LAYOUT_SWITCH_EVENT, ROOT_LAYOUT_SWITCH_JOB } from "./rootLayout.js";
import { storageRouter } from "./router.js";
import { storageCopyAttempts, storageFileCopies, storageManagedFileCopies, storageManagedOrderRoots as roots } from "./schema.js";
import { createTrashCopies } from "./trashCopies.js";
import { listRemovedByCustomer, REMOVED_BY_CUSTOMER_AFTER_COPY_REASON, REMOVED_BY_CUSTOMER_COPY_MAY_EXIST_REASON } from "./orderCopies.js";
import { jobRuns } from "../jobs/schema.js";

let testDb: TestDb;
let h: TestHarness;
let storage: StorageModule;
let admin: SessionPrincipal;
let customerRef: string | null;
let ownerStatus: string;
const tables = { roots, storageCopyAttempts, storageFileCopies, storageManagedFileCopies, orderFiles, orderFileCustomerRemovals, orders, users, jobRuns };
const orderRows = new Map<string, { publicId: string; reference: string; ownerUserId: number }>();

beforeAll(async () => { testDb = await createTestDb({ schema: tables }); });
afterAll(async () => { await testDb?.cleanup(); });
beforeEach(async () => {
  for (const table of Object.values(tables)) await testDb.db.delete(table);
  orderRows.clear();
  h = createTestDeps({ db: testDb.db });
  h.services.trash = createTrashRegistry() as unknown as TestHarness["services"]["trash"];
  storage = createStorageModule(h.deps);
  h.services.storageConnections = storage;
  admin = fakePrincipal({ role: "admin", stepUpAt: h.clock.now() });
  customerRef = "SYN-1001";
  ownerStatus = "active";
  h.services.identity = {
    sessions: { assertCurrent: async (p: SessionPrincipal) => ({ role: p.role, pendingSteps: [], stepUpAt: p.stepUpAt }) },
    getUser: async () => ({ id: 42, publicId: "01SYNTHETICOWNER0000000000", status: ownerStatus, customerRef }),
  } as unknown as TestHarness["services"]["identity"];
  h.services.orders = {
    registerChangeListener() {},
    async getOrderRefByPublicId(publicId: string) {
      const row = orderRows.get(publicId);
      return row ? { ...row, lockState: "none", ownerRefHistoryId: null, createdAt: h.clock.now() } : null;
    },
  } as unknown as TestHarness["services"]["orders"];
  storage.init?.();
  await testDb.db.insert(users).values({ id: 42, publicId: "01SYNTHETICOWNER0000000000", emailEnc: "synthetic",
    emailIndex: "b".repeat(64), nameEnc: "synthetic", role: "customer" });
  await testDb.db.insert(users).values({ id: 43, publicId: "01SYNTHETICOTHER0000000000", emailEnc: "synthetic",
    emailIndex: "d".repeat(64), nameEnc: "synthetic", role: "customer" });
});

function caller(session: SessionPrincipal | null) {
  return createCallerFactory(storageRouter)({ services: h.services, session, request: newRequestContext("test"),
    transport: { issue() {}, clear() {} } });
}

/** A root frozen before increment 18: JSON without a layout, "<Name>-<id>/<ref>" (synthetic name). */
async function seedLegacy(reference: string, ownerUserId = 42): Promise<string> {
  const publicId = ulid();
  orderRows.set(publicId, { publicId, reference, ownerUserId });
  await testDb.db.insert(orders).values({ publicId, reference, projectName: "Synthetic", ownerUserId,
    workflowVersionId: 1, statusKey: "intake", subtotalMinor: 0, totalMinor: 0, currency: "USD" });
  await testDb.db.insert(roots).values({ orderPublicId: publicId, createdAt: h.clock.now(),
    rootEnc: h.deps.crypto.encrypt(JSON.stringify({ customer: "Synthetic Customer-SYN-1001", order: reference, ownerUserId }),
      managedRootAad(publicId)) });
  return publicId;
}
async function rootOf(publicId: string) {
  const [row] = await testDb.db.select().from(roots).where(eq(roots.orderPublicId, publicId));
  return { row: row!, frozen: decodeFrozenRoot(JSON.parse(h.deps.crypto.decrypt(row!.rootEnc, managedRootAad(publicId))), row!.layout) };
}

describe("Increment 18: customer-ID folders for existing orders", () => {
  it("leaves legacy roots untouched (column default legacy_name, segments unchanged) until an administrator switches", async () => {
    const id = await seedLegacy("ORDER-201");
    const before = await rootOf(id);
    expect(before.row.layout).toBe("legacy_name");
    expect(before.frozen).toMatchObject({ layout: "legacy_name", segments: ["Synthetic Customer-SYN-1001", "ORDER-201"] });
    expect(await caller(admin).fileSync.rootLayoutStatus()).toEqual({ legacyRoots: 1, customerIdRoots: 0, switchedRoots: 0 });
    expect((await rootOf(id)).row.rootEnc).toBe(before.row.rootEnc);
  });

  it("refuses a frozen root whose encrypted layout differs from the column", async () => {
    const id = await seedLegacy("ORDER-202");
    await testDb.db.update(roots).set({ layout: "customer_id" }).where(eq(roots.orderPublicId, id));
    expect((await rootOf(id)).frozen).toBeNull();
  });

  it("requires administrator, fresh step-up and confirmation; switches, keeps the earlier root and audits counts only", async () => {
    const a = await seedLegacy("ORDER-301");
    const b = await seedLegacy("ORDER-302");
    await expect(caller(fakePrincipal({ role: "staff", stepUpAt: h.clock.now() })).fileSync.switchRootLayout({ confirm: true, idempotencyKey: "k".repeat(20) }))
      .rejects.toThrow();
    await expect(caller(fakePrincipal({ role: "admin", stepUpAt: null })).fileSync.switchRootLayout({ confirm: true, idempotencyKey: "k".repeat(20) }))
      .rejects.toThrow();
    await expect(caller(fakePrincipal({ role: "admin", stepUpAt: null })).fileSync.earlierRoots({})).rejects.toThrow();
    await expect(caller(admin).fileSync.switchRootLayout({ confirm: false as true, idempotencyKey: "k".repeat(20) })).rejects.toThrow();
    const first = await caller(admin).fileSync.switchRootLayout({ confirm: true, idempotencyKey: "k".repeat(20) });
    const again = await caller(admin).fileSync.switchRootLayout({ confirm: true, idempotencyKey: "k".repeat(20) });
    expect(first).toMatchObject({ queued: true, legacyRoots: 2 });
    expect(again.jobId).toBe(first.jobId);
    expect(h.jobs.enqueued.filter((job) => job.type === ROOT_LAYOUT_SWITCH_JOB)).toHaveLength(1);
    await h.jobs.runAll(ROOT_LAYOUT_SWITCH_JOB);
    for (const [id, ref] of [[a, "ORDER-301"], [b, "ORDER-302"]] as const) {
      const { row, frozen } = await rootOf(id);
      expect(row.layout).toBe("customer_id");
      expect(row.previousRootEnc).not.toBeNull();
      expect(frozen).toMatchObject({ layout: "customer_id", ownerUserId: 42, segments: ["customers", "SYN-1001", "orders", ref] });
    }
    const page1 = await caller(admin).fileSync.earlierRoots({ limit: 1 });
    expect(page1.items).toHaveLength(1);
    expect(page1.items[0]).toMatchObject({ earlierPath: "Synthetic Customer-SYN-1001/ORDER-301", currentPath: "customers/SYN-1001/orders/ORDER-301" });
    const page2 = await caller(admin).fileSync.earlierRoots({ limit: 1, cursor: page1.nextCursor! });
    expect(page2.items[0]?.orderPublicId).toBe(b);
    expect(page2.nextCursor).toBeNull();
    const events = h.audit.events.filter((event) => event.eventName === ROOT_LAYOUT_SWITCH_EVENT);
    expect(events.map((event) => [event.outcome, event.safeCounts])).toEqual([
      ["attempted", { legacy_roots: 2 }], ["attempted", { legacy_roots: 2 }], ["completed", { switched: 2, skipped: 0 }]]);
    const exported = JSON.stringify([...h.audit.events, ...h.jobs.enqueued]);
    expect(exported).not.toContain("Synthetic Customer");
    expect(exported).not.toContain("SYN-1001");
    expect(await caller(admin).fileSync.rootLayoutStatus()).toEqual({ legacyRoots: 0, customerIdRoots: 2, switchedRoots: 2 });
  });

  it("skips erased, reserved or inactive owners and reassigned orders (R26: no path, root unchanged)", async () => {
    const erased = await seedLegacy("ORDER-401");
    customerRef = "erased:synthetic";
    await caller(admin).fileSync.switchRootLayout({ confirm: true, idempotencyKey: "e".repeat(20) });
    await h.jobs.runAll(ROOT_LAYOUT_SWITCH_JOB);
    expect((await rootOf(erased)).row.layout).toBe("legacy_name");
    customerRef = "CON";
    await caller(admin).fileSync.switchRootLayout({ confirm: true, idempotencyKey: "r".repeat(20) });
    await h.jobs.runAll(ROOT_LAYOUT_SWITCH_JOB);
    expect((await rootOf(erased)).row.layout).toBe("legacy_name");
    customerRef = "SYN-1001"; ownerStatus = "disabled";
    await caller(admin).fileSync.switchRootLayout({ confirm: true, idempotencyKey: "d".repeat(20) });
    await h.jobs.runAll(ROOT_LAYOUT_SWITCH_JOB);
    expect((await rootOf(erased)).row.layout).toBe("legacy_name");
    ownerStatus = "active";
    orderRows.set(erased, { ...orderRows.get(erased)!, ownerUserId: 43 });
    await caller(admin).fileSync.switchRootLayout({ confirm: true, idempotencyKey: "o".repeat(20) });
    await h.jobs.runAll(ROOT_LAYOUT_SWITCH_JOB);
    expect((await rootOf(erased)).row.layout).toBe("legacy_name");
    const completed = h.audit.events.filter((event) => event.eventName === ROOT_LAYOUT_SWITCH_EVENT && event.outcome === "completed");
    expect(completed.every((event) => JSON.stringify(event.safeCounts) === JSON.stringify({ switched: 0, skipped: 1 }))).toBe(true);
  });

  it("deletes every root bound to a purged customer, including reassigned orders and earlier roots, and nobody else's", async () => {
    const own = await seedLegacy("ORDER-501");
    const reassigned = await seedLegacy("ORDER-502");
    const other = await seedLegacy("ORDER-503", 43);
    await caller(admin).fileSync.switchRootLayout({ confirm: true, idempotencyKey: "p".repeat(20) });
    await h.jobs.runAll(ROOT_LAYOUT_SWITCH_JOB);
    expect((await rootOf(own)).row.previousRootEnc).not.toBeNull();
    // Reassigned to customer 43 after its root was frozen (the frozen root still names customer 42).
    await testDb.db.update(orders).set({ ownerUserId: 43 }).where(eq(orders.publicId, reassigned));
    const participant = (h.services.trash as unknown as { participants(): Array<{ module: string; purge: (entity: { kind: string; id: number }, run: unknown) => Promise<unknown> }> })
      .participants().find((p) => p.module === "storage-managed-roots");
    expect(participant).toBeDefined();
    const result = await participant!.purge({ kind: "customer", id: 42 }, unfencedPurgeRunForTests(ulid()));
    expect(result).toEqual({ deleted: { storageManagedOrderRoots: 2 } });
    const left = await testDb.db.select({ orderPublicId: roots.orderPublicId }).from(roots);
    expect(left.map((row) => row.orderPublicId)).toEqual([other]);
    expect(await participant!.purge({ kind: "customer", id: 42 }, unfencedPurgeRunForTests(ulid()))).toEqual({ deleted: { storageManagedOrderRoots: 0 } });
    expect(await participant!.purge({ kind: "order", id: 1 }, unfencedPurgeRunForTests(ulid()))).toEqual({ deleted: {} });
  });

  it("deletes the name-bearing legacy root on order purge even when receipt copies are retained", async () => {
    const id = await seedLegacy("ORDER-601");
    await testDb.db.insert(storageManagedFileCopies).values({ orderPublicId: id, sourcePublicId: ulid(), connectionPublicId: ulid(),
      destinationVersion: 1, role: "receipt", state: "copied", targetEnc: "synthetic" });
    const copies = createTrashCopies(h.deps, () => ({ remove: async () => {} }) as never);
    await expect(copies.purgeOrderCopies(1, id, unfencedPurgeRunForTests(ulid()))).resolves.toMatchObject({ receipts: 1 });
    expect(await testDb.db.select().from(roots).where(eq(roots.orderPublicId, id))).toEqual([]);
    expect(await testDb.db.select().from(storageManagedFileCopies)).toMatchObject([{ role: "receipt" }]);
  });

  it("reports whether a cloud copy may remain for the original or its derived audio (R29)", async () => {
    const orderId = ulid();
    const original = ulid();
    const derived = ulid();
    const state = (id: string) => testDb.db.transaction((tx) => storage.externalCopyState(id, tx));
    expect(await state(original)).toBe("false");
    await testDb.db.insert(storageFileCopies).values({ filePublicId: original, connectionPublicId: ulid(), destinationVersion: 1, state: "queued" });
    expect(await state(original)).toBe("false");
    await testDb.db.update(storageFileCopies).set({ state: "copying" });
    expect(await state(original)).toBe("unknown");
    await testDb.db.delete(storageFileCopies);
    await testDb.db.insert(orderFiles).values({ publicId: derived, logicalPublicId: derived, orderId: 1, orderPublicId: orderId,
      ownerUserId: 42, derivedFromPublicId: original, uploadedByUserId: 42, storageKey: "synthetic", displayNameEnc: "synthetic",
      category: "supporting", visibility: "customer_visible", byteSize: 1, sha256: "c".repeat(64), contentType: "audio/mpeg", extension: "mp3" });
    await testDb.db.insert(storageManagedFileCopies).values({ orderPublicId: orderId, sourcePublicId: derived, connectionPublicId: ulid(),
      destinationVersion: 1, role: "intakeDelivery", state: "unknown", targetEnc: "synthetic" });
    expect(await state(original)).toBe("unknown");
    await testDb.db.update(storageManagedFileCopies).set({ state: "copied" });
    expect(await state(original)).toBe("true");
  });

  it("lists files the customer removed while a cloud copy may remain, latest removal per file (R29)", async () => {
    const orderId = await seedLegacy("ORDER-701");
    const [order] = await testDb.db.select({ id: orders.id }).from(orders).where(eq(orders.publicId, orderId));
    const now = h.clock.now();
    const addRemoved = async (displayName: string, visibility: "customer_visible" | "staff_only", deleted = true, purged = false) => {
      const publicId = ulid();
      const [row] = await testDb.db.insert(orderFiles).values({ publicId, logicalPublicId: publicId, orderId: order!.id, orderPublicId: orderId,
        ownerUserId: 42, uploadedByUserId: 42, storageKey: `s-${publicId}`, category: "supporting", visibility, byteSize: 1,
        displayNameEnc: h.deps.crypto.encrypt(displayName, `order_files.display_name:${publicId}`), sha256: "e".repeat(64),
        contentType: "application/pdf", extension: "pdf", deletedAt: deleted ? now : null, purgedAt: purged ? now : null }).$returningId();
      return row!.id;
    };
    const remove = (fileId: number, retained: "true" | "false" | "unknown", at: Date) => testDb.db.insert(orderFileCustomerRemovals).values({
      publicId: ulid(), orderId: order!.id, fileId, actorUserId: 42, idempotencyKey: ulid(), externalCopyRetained: retained, removedBytes: 1, removedAt: at });
    const earlier = new Date(now.getTime() - 1000);
    await remove(await addRemoved("CopiedPlan.pdf", "customer_visible"), "true", now);
    const maybe = await addRemoved("MaybePlan.pdf", "customer_visible");
    await remove(maybe, "false", earlier);
    await remove(maybe, "unknown", now); // the latest removal decides
    const flipped = await addRemoved("LaterNotCopied.pdf", "customer_visible");
    await remove(flipped, "true", earlier);
    await remove(flipped, "false", now);
    await remove(await addRemoved("NeverCopied.pdf", "customer_visible"), "false", now);
    await remove(await addRemoved("Restored.pdf", "customer_visible", false), "true", now);
    await remove(await addRemoved("Purged.pdf", "customer_visible", true, true), "true", now);
    await remove(await addRemoved("StaffOnly.pdf", "staff_only"), "true", now);
    const list = (readAll: boolean) => testDb.db.transaction((tx) => listRemovedByCustomer(h.deps.crypto, tx, orderId, readAll));
    const rows = (await list(false)).map((row) => [row.fileName, row.copyRetained, row.reason]).sort();
    expect(rows).toEqual([
      ["CopiedPlan.pdf", "true", REMOVED_BY_CUSTOMER_AFTER_COPY_REASON],
      ["MaybePlan.pdf", "unknown", REMOVED_BY_CUSTOMER_COPY_MAY_EXIST_REASON],
    ]);
    expect((await list(true)).map((row) => row.fileName).sort()).toEqual(["CopiedPlan.pdf", "MaybePlan.pdf", "StaffOnly.pdf"]);
  });
});
