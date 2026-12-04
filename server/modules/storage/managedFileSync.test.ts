import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_STAGE_FILE_SYNC, DEFAULT_STAGE_FOLDERS } from "../../../shared/orderStageFileSync.js";
import type { OrderFolderPlanSource } from "../../../shared/orderFolderPlan.js";
import { createTestDeps, fakePrincipal, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { SessionPrincipal } from "../../core/types.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { jobAttempts, jobRuns } from "../jobs/schema.js";
import { users } from "../identity/schema.js";
import { orders } from "../orders/schema.js";
import type { OrderChangeListener } from "../orders/orderService.js";
import { createTrashRegistry, unfencedPurgeRunForTests } from "../trash/ports.js";
import { graphDriveDefinitions } from "./adapters/graphDrive.js";
import { FakeGraph } from "./adapters/graphDriveFake.js";
import { createStorageModule, type StorageModule } from "./index.js";
import { ENSURE_ORDER_FOLDERS_JOB } from "./orderFolders.js";
import { storageRouter } from "./router.js";
import { storageAssignments, storageConnections, storageCopyAttempts, storageFileCopies,
  storageManagedFileCopies, storageManagedOrderRoots, storageOrderFolderSets } from "./schema.js";

let testDb: TestDb;
let h: TestHarness;
let storage: StorageModule;
let graph: FakeGraph;
let admin: SessionPrincipal;
let orderId: string;
let customerId: string;
let name: string;
let plan: { key: string; folders: typeof DEFAULT_STAGE_FOLDERS; fileSync: Record<keyof typeof DEFAULT_STAGE_FILE_SYNC, string | null> };
const copyJob = "storage.copy_managed_order_file";
const emit = vi.fn();
const resolve = vi.fn();
const tables = { storageAssignments, storageConnections, storageCopyAttempts, storageFileCopies,
  storageManagedFileCopies, storageManagedOrderRoots, storageOrderFolderSets, jobAttempts, jobRuns, orders, users };
let files: Map<string, Awaited<ReturnType<TestHarness["services"]["files"]["getOrderFileCopySource"]>>>;

beforeAll(async () => { testDb = await createTestDb({ schema: tables }); });
afterAll(async () => { await testDb?.cleanup(); });
beforeEach(async () => {
  for (const table of Object.values(tables)) await testDb.db.delete(table);
  h = createTestDeps({ db: testDb.db });
  storage = createStorageModule(h.deps);
  h.services.storageConnections = storage;
  graph = new FakeGraph();
  storage.registerAdapter("sharepoint", graphDriveDefinitions(graph).sharepoint);
  admin = fakePrincipal({ role: "admin", stepUpAt: h.clock.now() });
  h.services.identity = {
    sessions: { assertCurrent: async (p: SessionPrincipal) => ({ role: p.role, pendingSteps: [], stepUpAt: p.stepUpAt }) },
    getUser: async () => ({ id: 42, publicId: customerId, status: "active", name }),
  } as unknown as TestHarness["services"]["identity"];
  h.services.orders = {
    stages: { async getOrderStageFileSync() { return plan; } },
    async assertCanReadOrder() { return {}; },
    async getOrderRefByPublicId(publicId: string) {
      return publicId === orderId ? { ownerUserId: 42, lockState: "none", reference: "ORDER-101", publicId } : null;
    },
  } as unknown as TestHarness["services"]["orders"];
  h.services.files = {
    async getOrderFileCopySource(id: string) { return files.get(id); },
    async listOrderFileCopyMetadata(_id: string, ids: string[]) {
      return ids.flatMap((id) => {
        const file = files.get(id);
        return file ? [{ filePublicId: id, displayName: file.displayName, sourceAvailable: true }] : [];
      });
    },
  } as unknown as TestHarness["services"]["files"];
  h.services.opsAlerts = { emit, resolve } as unknown as TestHarness["services"]["opsAlerts"];
  h.services.compliance = {
    receipts: { async getFileSyncPdf() { return Buffer.from("%PDF synthetic immutable receipt"); } },
  } as unknown as TestHarness["services"]["compliance"];
  emit.mockClear(); resolve.mockClear();
  files = new Map();
  name = "Synthetic Customer";
  customerId = ulid();
  orderId = ulid();
  await testDb.db.insert(users).values({ id: 42, publicId: customerId, emailEnc: "synthetic", emailIndex: "a".repeat(64), nameEnc: "synthetic", role: "customer" });
  await testDb.db.insert(orders).values({ publicId: orderId, reference: "ORDER-101", projectName: "Synthetic", ownerUserId: 42,
    workflowVersionId: 1, statusKey: "intake", subtotalMinor: 0, totalMinor: 0, currency: "USD" });
  plan = { key: "intake", folders: DEFAULT_STAGE_FOLDERS, fileSync: { ...DEFAULT_STAGE_FILE_SYNC } };
});

function caller(session: SessionPrincipal | null) {
  return createCallerFactory(storageRouter)({ services: h.services, session, request: newRequestContext("test"),
    transport: { issue() {}, clear() {} } });
}

describe("order folder provisioning with fake Graph", () => {
  let live: boolean;
  let source: OrderFolderPlanSource;
  let change: OrderChangeListener;
  let customerRoot: string;
  beforeEach(async () => {
    live = true;
    customerRoot = `Zeus Greene-${customerId}`;
    source = { format: 3, template: "{customer_ref}/{order_name}/{phase}", slots: [],
      phases: [{ key: "intake", label: "Intake", literal: false, statusKeys: ["intake"],
        folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio" }, fileSync: [] }] };
    h.services.trash = createTrashRegistry();
    Object.assign(h.services.identity, {
      getUser: async () => ({ id: 42, publicId: customerId, status: "active", name: "Zeus Greene", customerRef: "RPCUS-A1B2CJJG5" }),
    });
    Object.assign(h.services.orders, {
      registerChangeListener: (listener: OrderChangeListener) => { change = listener; },
      getOrderRefByPublicId: async () => live ? { ownerUserId: 42, reference: "SYN-ICE-QUEEN", name: "Ice Queen" } : null,
      getOrderFolderPlanSource: async () => source,
    });
    await storage.init?.();
  });
  const request = () => ({ orderPublicId: orderId });
  const run = () => h.jobs.runAll(ENSURE_ORDER_FOLDERS_JOB);
  const trigger = (kind: "created" | "updated" = "created") =>
    testDb.db.transaction((tx) => change({ kind, orderId: 1, orderPublicId: orderId }, tx));
  const ledger = async () => (await testDb.db.select().from(storageOrderFolderSets))[0];
  const routeA = async () => {
    const r = await createEnabled("Synthetic order files");
    await storage.assignments.set(admin, { purpose: "order_files", connectionPublicIds: [r.publicId] });
    return r;
  };

  it("provisions initial folders, reuses casing, and skips the same plan until the version changes", async () => {
    const r = await routeA();
    const drive = graph.libraryDrive;
    drive.items.set("existing", { id: "existing", parentId: drive.rootId, name: "rpcus-a1b2cjjg5", folder: true });
    await trigger();
    expect(await ledger()).toMatchObject({ state: "pending", folderCount: 2 });
    await run();
    expect(graph.findByPath(drive, ["RPCUS-A1B2CJJG5"])?.id).toBe("existing");
    expect(graph.findByPath(drive, ["RPCUS-A1B2CJJG5", "Ice Queen", "intake", "Docs"])?.folder).toBe(true);
    expect(graph.findByPath(drive, ["RPCUS-A1B2CJJG5", "Ice Queen", "intake", "Audio"])?.folder).toBe(true);
    const first = await ledger();
    expect(first).toMatchObject({ state: "created", attempts: 1 });
    const calls = graph.calls.length;
    await trigger("updated");
    expect(await run()).toEqual([]);
    expect(graph.calls).toHaveLength(calls);
    expect(await ledger()).toEqual(first);
    await testDb.db.update(storageConnections).set({ destinationVersion: 9 }).where(eq(storageConnections.publicId, r.publicId));
    await trigger("updated");
    await run();
    expect(await ledger()).toMatchObject({ state: "created", destinationVersion: 9 });
    expect(graph.calls.slice(calls).every(({ method }) => method === "GET")).toBe(true);
  });

  it("rechecks live custody before each remote folder creation, restores, and only purges local ledger rows", async () => {
    const r = await approve();
    source.phases[0]!.fileSync = [r.publicId];
    await trigger();
    const drive = graph.libraryDrive;
    const participant = h.services.trash.participants().find((p) => p.module === "storage-order-folders")!;
    const entity = { kind: "order" as const, id: 1, publicId: orderId, batchId: ulid() };
    const actor = { kind: "system", job: "test" } as const;
    const request = graph.request.bind(graph);
    const hook = vi.spyOn(graph, "request").mockImplementation(async (creds, req) => {
      if (req.method === "GET" && req.path.includes("Zeus")) {
        live = false;
        await testDb.db.transaction((tx) => participant.onTrashedInTx!(tx, entity, actor));
      }
      return request(creds, req);
    });
    const calls = graph.calls.length;
    await run();
    expect(graph.calls.slice(calls).every(({ method }) => method === "GET")).toBe(true);
    expect(await ledger()).toMatchObject({ state: "blocked", reasonCode: "ORDER_NOT_LIVE" });
    expect(emit).not.toHaveBeenCalled();
    await trigger("updated");
    expect(await run()).toEqual([]);
    live = true;
    hook.mockRestore();
    await testDb.db.transaction((tx) => participant.onRestoredInTx!(tx, entity, actor));
    await run();
    expect(graph.findByPath(drive, [customerRoot, "SYN-ICE-QUEEN", "intake", "Docs"])?.folder).toBe(true);
    expect(await participant.purge!(entity, unfencedPurgeRunForTests(ulid()))).toEqual({ deleted: { storageOrderFolderSets: 1 } });
    expect(await ledger()).toBeUndefined();
    expect(graph.calls.slice(calls).some((c) => c.method === "DELETE")).toBe(false);
  });

  it("bounds retries, raises a fixed terminal alert, and allows authorized repair", async () => {
    await routeA();
    await expect(caller(null).orderFolders.ensureNow(request())).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(caller(fakePrincipal({ role: "customer" })).orderFolders.ensureNow(request())).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller(fakePrincipal({ role: "customer" })).orderFolders.forOrder(request())).rejects.toMatchObject({ code: "FORBIDDEN" });
    h.rateLimiter.blocked.add("expensive");
    await expect(caller(admin).orderFolders.ensureNow(request())).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
    h.rateLimiter.blocked.clear();
    await trigger();
    graph.intercept(({ method }) => method === "POST"
      ? { status: 429, headers: { "retry-after": "999999" }, body: { message: "do not persist this provider text" } } : undefined);
    for (let attempt = 1; attempt < 5; attempt++) {
      await run();
      expect(await ledger()).toMatchObject({ state: "pending", reasonCode: "PROVIDER_RETRY", attempts: attempt });
      expect(h.jobs.enqueued[0]?.options?.runAt?.getTime()).toBe(h.clock.now().getTime() + 86_400_000);
    }
    await run();
    expect(await ledger()).toMatchObject({ state: "failed", reasonCode: "PROVIDER_FAILED", attempts: 5 });
    expect(emit).toHaveBeenCalledOnce();
    expect(emit.mock.calls[0]?.[0]).toMatchObject({ source: "file_sync", code: "PROVIDER_FAILED", orderPublicId: orderId });
    const observations = JSON.stringify([...h.audit.events, emit.mock.calls[0]?.[0], await ledger()]);
    expect(observations).not.toContain("do not persist this provider text");
    expect(observations).not.toContain("Ice Queen");
    expect(h.jobs.enqueued).toHaveLength(0);
    graph.clearInterceptors();
    await expect(caller(admin).orderFolders.ensureNow(request())).resolves.toEqual({ queued: true, destinations: 1 });
    await run();
    expect(await caller(admin).orderFolders.forOrder(request())).toMatchObject({ items: [{ state: "created", route: "order_files" }] });
    expect(resolve).toHaveBeenCalledOnce();
  });

  it("fails closed when the provider denies a write or the assigned destination is removed", async () => {
    const r = await routeA();
    await trigger();
    graph.intercept(({ method }) => method === "POST" ? { status: 403, headers: {}, body: {} } : undefined);
    await run();
    expect(await ledger()).toMatchObject({ state: "failed", reasonCode: "PROVIDER_FAILED", attempts: 1 });
    expect(h.jobs.enqueued).toHaveLength(0);
    await caller(admin).orderFolders.ensureNow(request());
    await storage.assignments.set(admin, { purpose: "order_files", connectionPublicIds: [] });
    const calls = graph.calls.length;
    await run();
    expect(graph.calls).toHaveLength(calls);
    expect(await ledger()).toMatchObject({ state: "blocked", reasonCode: "DESTINATION_INACTIVE", connectionPublicId: r.publicId });
  });

  it("does not combine an old assignment with a newly enabled connection across a concurrent change", async () => {
    const r = await routeA();
    await trigger();
    await testDb.db.update(storageConnections).set({ enabled: false }).where(eq(storageConnections.publicId, r.publicId));
    const acquire = testDb.pool.getConnection.bind(testDb.pool);
    let interleaved = false;
    const checkout = vi.spyOn(testDb.pool, "getConnection").mockImplementation(async () => {
      const reader = await acquire();
      const query = reader.query.bind(reader);
      reader.query = (async (...args: Parameters<typeof query>) => {
        const result = await Reflect.apply(query, reader, args);
        const options = args[0];
        const statement = typeof options === "string" ? options : options.sql;
        if (!interleaved && /^select\b/iu.test(statement) && statement.includes("`storage_assignments`")) {
          interleaved = true;
          const writer = await acquire();
          try {
            await writer.beginTransaction();
            await writer.query("UPDATE storage_assignments SET connection_public_ids = JSON_ARRAY() WHERE purpose = 'order_files'");
            await writer.query("UPDATE storage_connections SET enabled = true WHERE public_id = ?", [r.publicId]);
            await writer.commit();
          } finally {
            writer.release();
          }
        }
        return result;
      }) as typeof reader.query;
      return reader;
    });
    const calls = graph.calls.length;
    try { await run(); } finally { checkout.mockRestore(); }
    expect(interleaved).toBe(true);
    expect(graph.calls).toHaveLength(calls);
    expect(await ledger()).toMatchObject({ state: "blocked", reasonCode: "DESTINATION_INACTIVE" });
  });

  it("counts unique ancestors toward the 80-folder limit in the combined route plan", async () => {
    const r = await approve();
    await storage.assignments.set(admin, { purpose: "order_files", connectionPublicIds: [r.publicId] });
    source.template = "All/Orders/{phase}";
    source.slots = [{ statusKey: "intake", slotKey: "documents", kind: "documents", template: "Fallback" }];
    source.phases = Array.from({ length: 20 }, (_, i) => ({
      key: `phase-${String(i).padStart(2, "0")}`, label: "Phase", literal: false, statusKeys: [],
      folders: { documents: "{phase_key}/Deep/One/Two/Three/Docs", audio: "{phase_key}/Deep/One/Two/Three/Audio" },
      fileSync: [r.publicId],
    }));
    const calls = graph.calls.length;
    await trigger();
    await run();
    const writes = graph.calls.slice(calls).filter(({ method }) => method === "POST");
    expect(writes).toHaveLength(80);
    expect(graph.libraryDrive.items.size).toBe(81); // root + 80 provisioned folders
    expect(await ledger()).toMatchObject({ state: "created", skippedInvalid: expect.any(Number) });
    expect((await ledger())!.skippedInvalid).toBeGreaterThan(0);
    expect(await caller(admin).orderFolders.forOrder(request())).toMatchObject({ items: [{ route: "order_files", state: "created" }] });
  });

  it("isolates unexpected staging failures from the surrounding order transaction", async () => {
    await routeA();
    vi.spyOn(h.jobs, "enqueue").mockRejectedValueOnce(new Error("synthetic queue rejection"));
    await testDb.db.transaction(async (tx) => {
      await tx.update(orders).set({ projectName: "Ice Queen" }).where(eq(orders.publicId, orderId));
      await change({ kind: "updated", orderId: 1, orderPublicId: orderId }, tx);
    });
    expect((await testDb.db.select().from(orders))[0]?.projectName).toBe("Ice Queen");
    expect(await ledger()).toBeUndefined();
  });

  it("stages two new orders concurrently under default MySQL isolation on an empty folder ledger", async () => {
    await routeA();
    let planning = 0;
    let unblock!: () => void;
    const both = new Promise<void>((ready) => { unblock = ready; });
    h.services.orders.getOrderFolderPlanSource = async () => {
      if (++planning === 2) unblock();
      await both;
      return source;
    };
    const other = ulid();
    await Promise.all([trigger(), testDb.db.transaction((tx) => change({ kind: "created", orderId: 2, orderPublicId: other }, tx))]);
    expect(h.jobs.enqueued.map(({ payload }) => payload)).toEqual(expect.arrayContaining([{ orderPublicId: orderId }, { orderPublicId: other }]));
    expect(await testDb.db.select().from(storageOrderFolderSets)).toHaveLength(2);
  });

  it("reconciles from the current ledger rather than a repeatable-read snapshot", async () => {
    await routeA();
    await trigger();
    await run();
    const original = (await ledger())!;
    await testDb.db.transaction(async (tx) => {
      expect((await tx.select().from(storageOrderFolderSets))[0]?.planHash).toBe(original.planHash);
      await testDb.db.update(storageOrderFolderSets).set({ planHash: "0".repeat(64) });
      await change({ kind: "updated", orderId: 1, orderPublicId: orderId }, tx);
    });
    expect(await ledger()).toMatchObject({ state: "pending", planHash: original.planHash });
    expect(h.jobs.enqueued.map(({ payload }) => payload)).toEqual([{ orderPublicId: orderId }]);
  });

  it("locks order access before session revalidation during manual provisioning", async () => {
    const steps: string[] = [];
    const authorize = h.services.orders.assertCanReadOrder.bind(h.services.orders);
    const current = h.services.identity.sessions.assertCurrent.bind(h.services.identity.sessions);
    h.services.orders.assertCanReadOrder = async (principal, publicId, options) => {
      expect(options?.forUpdate).toBe(true);
      steps.push("order");
      return authorize(principal, publicId, options);
    };
    h.services.identity.sessions.assertCurrent = async (principal, tx) => {
      steps.push("session");
      return current(principal, tx);
    };
    await expect(caller(admin).orderFolders.ensureNow(request())).resolves.toEqual({ queued: false, destinations: 0 });
    expect(steps).toEqual(["order", "session"]);
  });

  it("does not recreate a removed configured destination root for provisioning, but leaves ordinary copies unchanged", async () => {
    const drive = graph.libraryDrive;
    drive.items.set("configured-root", { id: "configured-root", parentId: drive.rootId, name: "Configured Root", folder: true });
    const r = await createEnabled("Synthetic configured root", drive.id, "Configured Root");
    await storage.assignments.set(admin, { purpose: "order_files", connectionPublicIds: [r.publicId] });
    await trigger();
    drive.items.delete("configured-root");
    const calls = graph.calls.length;
    await run();
    expect(graph.calls.slice(calls).every(({ method }) => method === "GET")).toBe(true);
    expect(graph.findByPath(drive, ["Configured Root"])).toBeNull();
    expect(await ledger()).toMatchObject({ state: "failed", reasonCode: "PROVIDER_FAILED" });
    expect(emit).toHaveBeenCalledOnce();
    const file = await stage({ stageKey: null, statusKey: null });
    await h.jobs.runAll("storage.copy_order_file");
    expect(graph.findByPath(drive, ["Configured Root", "customers", "CUS-1", "orders", "ORDER-101", "unphased", `Synthetic - ${file}.pdf`]))
      .toMatchObject({ folder: false });
  });
});

async function createEnabled(label: string, driveId = graph.libraryDrive.id, rootFolderPath = "") {
  const r = await storage.connections.create(admin, { kind: "sharepoint", name: label, config: {
    tenantId: "33333333-3333-4333-8333-333333333333", clientId: "44444444-4444-4444-8444-444444444444",
    siteUrl: graph.site.webUrl, siteId: graph.site.id, driveId, driveName: label, rootFolderPath,
  }, credentials: { clientSecret: graph.validSecret } });
  const tested = await storage.connections.test(admin, { publicId: r.publicId, expectedVersion: r.version });
  return storage.connections.update(admin, { publicId: r.publicId, expectedVersion: tested.version, enabled: true });
}

async function approve(mode: "phase_files" | "receipts" = "phase_files", driveId?: string) {
  const r = await createEnabled("Synthetic destination", driveId);
  const input = { publicId: r.publicId, expectedVersion: r.version };
  expect(await storage.fileSync.testTarget(admin, input, "test-target")).toEqual({ ok: true, code: "OK" });
  await storage.fileSync.setTarget(admin, { ...input, mode, confirm: true }, "approve-target");
  return r;
}

async function stage(opts: Partial<Awaited<ReturnType<TestHarness["services"]["files"]["getOrderFileCopySource"]>>> = {}) {
  const filePublicId = ulid();
  const saved = await h.storage.put(h.storage.newKey("files"), Buffer.from("synthetic phase file"));
  files.set(filePublicId, { filePublicId, customerName: name, customerPublicId: customerId, customerReference: "CUS-1",
    orderPublicId: orderId, orderReference: "ORDER-101", orderName: "Synthetic order", ownerUserId: 42,
    visibility: "customer_visible", currentVersion: true, contentType: "application/pdf", displayName: "Synthetic.pdf", extension: "pdf",
    statusKey: "paid", stageKey: "intake", slotKey: null, derivative: false, conversionState: null, createdAt: h.clock.now(),
    storageKey: saved.key, size: saved.size, sha256: saved.sha256, ...opts });
  await testDb.db.transaction((tx) => storage.stageOrderFile(filePublicId, tx, { orderPublicId: orderId }));
  return filePublicId;
}

describe("managed Microsoft 365 file sync", () => {
  it("returns only Microsoft 365 aggregates without a session or contacting Graph", async () => {
    expect(await storage.fileSync.statusSummary()).toEqual({
      totalConnections: 0, enabledConnections: 0, approvedConnections: 0, writeTestedConnections: 0,
      readyConnections: 0, failingConnections: 0, blockedTransfers: 0, lastCheckedAt: null, lastSuccessAt: null,
    });
    await approve();
    await testDb.db.insert(storageConnections).values([
      { kind: "onedrive", publicId: ulid(), name: "Private OneDrive label", config: {} },
      { kind: "s3", publicId: ulid(), name: "Not Microsoft 365", config: {}, enabled: true },
    ]);
    const calls = graph.calls.length;
    const summary = await storage.fileSync.statusSummary();
    expect(summary).toEqual({
      totalConnections: 2, enabledConnections: 1, approvedConnections: 1, writeTestedConnections: 1,
      readyConnections: 1, failingConnections: 0, blockedTransfers: 0, lastCheckedAt: h.clock.now(), lastSuccessAt: null,
    });
    expect(graph.calls).toHaveLength(calls);
  });

  it("fails closed on read-only credentials, requires explicit approval and contains destination options", async () => {
    const r = await createEnabled("Read only");
    const input = { publicId: r.publicId, expectedVersion: r.version };
    graph.intercept((req) => req.path.endsWith("/createUploadSession") ? { status: 403, headers: {}, body: {} } : undefined);
    await expect(storage.fileSync.testTarget(admin, input, "test-target")).resolves.toEqual({ ok: false, code: "DESTINATION_DENIED" });
    await expect(storage.fileSync.setTarget(admin, { ...input, mode: "phase_files", confirm: true }, "approve-target"))
      .rejects.toMatchObject({ reasonCode: "STORAGE_WRITE_TEST_REQUIRED" });
    expect(await storage.fileSync.listTargets(admin)).toEqual([]);
    await expect(caller(null).fileSync.listTargets()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(caller(fakePrincipal({ role: "staff" })).fileSync.listTargets()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller(fakePrincipal({ role: "customer" })).fileSync.forOrder({ orderPublicId: orderId })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller(fakePrincipal({ role: "staff" })).fileSync.previewResync({ scope: "target", publicId: r.publicId }))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("deduplicates multiple roles, keeps staff and pending audio out of intake, and freezes the order hierarchy", async () => {
    const r = await approve();
    plan.fileSync = { originals: r.publicId, conversionStaging: r.publicId, intakeDelivery: r.publicId };
    expect(graph.sessions.size).toBe(0);
    expect([...graph.libraryDrive.items.values()].filter((i) => !i.folder)).toHaveLength(0);
    const audio = { contentType: "audio/webm", extension: "webm" };
    const original = await stage({ ...audio, conversionState: "converting" });
    name = "Renamed Customer";
    const derivative = await stage({ ...audio, derivative: true });
    const staff = await stage({ ...audio, derivative: true, visibility: "staff_only" });
    await testDb.db.transaction((tx) => storage.stageOrderFile(derivative, tx, { orderPublicId: orderId }));
    const intents = await testDb.db.select().from(storageManagedFileCopies);
    expect(intents.filter((row) => row.sourcePublicId === original).map((row) => row.role)).toEqual(["originals"]);
    expect(intents.filter((row) => row.sourcePublicId === derivative).map((row) => row.role).sort()).toEqual(["conversionStaging", "intakeDelivery"]);
    expect(intents.filter((row) => row.sourcePublicId === staff).map((row) => row.role)).toEqual(["originals"]);
    expect(JSON.stringify(intents)).not.toContain("Synthetic Customer");
    expect(h.jobs.enqueued).toHaveLength(4);
    const results = await h.jobs.runAll(copyJob);
    expect(results.every((r) => r.outcome === "completed")).toBe(true);
    expect(graph.findByPath(graph.libraryDrive, [`Synthetic Customer-${customerId}`, "ORDER-101", "intake", "Audio"])).not.toBeNull();
    expect(graph.findByPath(graph.libraryDrive, [`Renamed Customer-${customerId}`])).toBeNull();
    expect(await storage.fileSync.health(admin)).toEqual([expect.objectContaining({ lastSuccessAt: h.clock.now(), backlog: 0, blocked: 0 })]);
    expect(await storage.fileSync.statusSummary()).toMatchObject({
      totalConnections: 1, enabledConnections: 1, approvedConnections: 1, writeTestedConnections: 1,
      readyConnections: 1, failingConnections: 0, blockedTransfers: 0, lastSuccessAt: h.clock.now(),
    });
    expect(await storage.fileSync.forOrder(admin, { orderPublicId: orderId })).toMatchObject({ items: expect.arrayContaining([
      expect.objectContaining({ sourcePublicId: staff, role: "originals", state: "copied", fileName: "Synthetic.pdf" }),
    ]) });
  });

  it("never reuploads an unknown final chunk: operator resync and automated checks only inspect", async () => {
    const r = await approve();
    plan.fileSync.originals = r.publicId;
    const filePublicId = await stage();
    graph.intercept(({ kind, method }) => kind === "upload" && method === "PUT" ? "throw" : undefined);
    expect(await h.jobs.runAll(copyJob)).toMatchObject([{ outcome: "unknown" }]);
    expect(graph.calls.filter((call) => call.kind === "upload" && call.method === "PUT")).toHaveLength(1);
    expect(await h.jobs.runAll(copyJob)).toMatchObject([{ outcome: "unknown" }]);
    const scope = { scope: "file", orderPublicId: orderId, filePublicId } as const;
    const preview = await storage.fileSync.previewResync(admin, scope);
    expect(preview).toMatchObject({ count: 1, inspectOnly: 1 });
    await expect(storage.fileSync.resync(admin, { scope, previewToken: "a".repeat(64) }, "resync-test"))
      .rejects.toMatchObject({ reasonCode: "STORAGE_RESYNC_PREVIEW_STALE" });
    expect(await storage.fileSync.resync(admin, { scope, previewToken: preview.previewToken }, "resync-test")).toEqual({ queued: 1 });
    await h.jobs.runAll(copyJob);
    expect(graph.calls.filter((call) => call.kind === "upload" && call.method === "PUT")).toHaveLength(1);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ source: "file_sync", severity: "critical" }));
  });

  it("honors retry-after and blocks destination changes and files hidden before the next send", async () => {
    const r = await approve();
    plan.fileSync.intakeDelivery = r.publicId;
    const id = await stage();
    graph.intercept(({ kind, method }) => kind === "upload" && method === "PUT"
      ? { status: 429, headers: { "retry-after": "420" }, body: null } : undefined);
    await h.jobs.runAll(copyJob);
    expect(h.jobs.enqueued[0]?.options?.runAt).toEqual(new Date(h.clock.now().getTime() + 420_000));
    files.get(id)!.visibility = "staff_only";
    await h.jobs.runAll(copyJob);
    const [blocked] = await testDb.db.select().from(storageManagedFileCopies).where(eq(storageManagedFileCopies.sourcePublicId, id));
    expect(blocked).toMatchObject({ state: "blocked", reasonCode: "STORAGE_COPY_SOURCE_INACTIVE" });
    expect(await storage.fileSync.statusSummary()).toMatchObject({ failingConnections: 1, blockedTransfers: 1 });
    expect(graph.calls.filter((call) => call.kind === "upload" && call.method === "PUT")).toHaveLength(1);
    const current = await storage.connections.get(admin, { publicId: r.publicId });
    const rotated = await storage.connections.update(admin, { publicId: r.publicId, expectedVersion: current.version,
      credentials: { clientSecret: "new-synthetic-secret" } });
    expect(rotated.enabled).toBe(false);
    expect(await storage.fileSync.statusSummary()).toMatchObject({
      readyConnections: 0, failingConnections: 0, blockedTransfers: 1, lastCheckedAt: null,
    });
    expect(await storage.fileSync.listTargets(admin)).toEqual([]);
    expect(await storage.fileSync.previewResync(admin, { scope: "target", publicId: r.publicId })).toMatchObject({ count: 0 });
  });

  it("does not stage receipts without explicit restricted approval and hides receipts from staff", async () => {
    const publication = { orderPublicId: orderId, receiptPublicId: ulid() };
    await testDb.db.transaction((tx) => storage.stageReceiptPdf(publication, tx));
    expect(h.jobs.enqueued).toHaveLength(0);
    const restricted = graph.addDrive("Restricted receipts", "documentLibrary", "https://contoso.sharepoint.com/sites/Finance/Receipts");
    await approve("receipts", restricted.id);
    await testDb.db.transaction((tx) => storage.stageReceiptPdf(publication, tx));
    expect(await h.jobs.runAll(copyJob)).toMatchObject([{ outcome: "completed" }]);
    expect(await storage.fileSync.forOrder(admin, { orderPublicId: orderId })).toMatchObject({ items: [{ role: "receipt", state: "copied" }] });
    expect(await storage.fileSync.forOrder(fakePrincipal({ role: "staff" }), { orderPublicId: orderId })).toEqual({ items: [], nextCursor: null });
    expect([...restricted.items.values()].filter((item) => !item.folder)).toHaveLength(1);
  });
});
