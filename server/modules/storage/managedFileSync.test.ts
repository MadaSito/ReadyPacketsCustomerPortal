import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ROLE_CAPABILITIES, type Capability } from "../../../shared/capabilities.js";
import { DEFAULT_STAGE_FILE_SYNC, DEFAULT_STAGE_FOLDERS } from "../../../shared/orderStageFileSync.js";
import { folderPlanSourceOf, phaseOf, phaseFolderTemplateOf, resolveOrderFolderPlan, type FolderPlanDefinition, type OrderFolderPlanSource } from "../../../shared/orderFolderPlan.js";
import type { OrderFolderTemplateNode } from "../../../shared/orderFolderTemplate.js";
import { createTestDeps, fakePrincipal, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext, runWithRequestContext } from "../../core/requestContext.js";
import type { SessionPrincipal } from "../../core/types.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { buildEnvelope } from "../audit/envelope.js";
import { jobAttempts, jobRuns } from "../jobs/schema.js";
import { orderFiles } from "../files/schema.js";
import { createIdentityModule } from "../identity/index.js";
import { customerRefHistory, customerRefReservations, users } from "../identity/schema.js";
import { eraseCustomerRefsInTx } from "../identity/users.js";
import { orders } from "../orders/schema.js";
import type { OrderChangeListener } from "../orders/orderService.js";
import { createTrashRegistry, unfencedPurgeRunForTests } from "../trash/ports.js";
import { graphDriveDefinitions } from "./adapters/graphDrive.js";
import { FakeGraph } from "./adapters/graphDriveFake.js";
import { GraphTransportError } from "./adapters/graphDrivePort.js";
import {
  canQueueManualOrderFileCopy,
  COPY_TRASHED,
  COPY_UNSEALED_SKIPPED,
  ORDER_FILE_COPY_JOB,
} from "./fileCopies.js";
import { createStorageModule, type StorageModule } from "./index.js";
import {
  COPY_ERROR_IN_PROGRESS_REASON,
  COPY_ERROR_LOCATION_CHANGED_REASON,
  COPY_ERROR_REPLACED_REASON,
  COPY_ERROR_UNAVAILABLE_REASON,
  COPY_ERROR_UNKNOWN_JOB_M365_REASON,
  COPY_ERROR_UNKNOWN_JOB_REASON,
  COPY_ERROR_UNSEALED_REASON,
  COPY_ERROR_UNSEALED_STAFF_ONLY_REASON,
  COPY_ERROR_VISIBILITY_CHANGED_REASON,
  CUSTOMER_ID_NOT_FOLDER_SAFE_REASON,
  DESTINATION_CHANGED_ACTIONABLE_REASON,
  DESTINATION_DISABLED_REASON,
  FOLDERS_ONLY_REASON,
  NO_DESTINATION_REASON,
  UNSEALED_SKIPPED_ACTIONABLE_REASON,
  WAITING_CONVERSION_REASON,
} from "./orderCopies.js";
import { ENSURE_ORDER_FOLDERS_JOB } from "./orderFolders.js";
import { ENSURE_ORDER_FOLDERS_BULK_JOB } from "./orderFoldersBulk.js";
import { resolveOrderStorageCustomerRef } from "./orderCustomerRef.js";
import { storageRouter } from "./router.js";
import { storageAssignments, storageConnections, storageCopyAttempts, storageFileCopies,
  storageManagedFileCopies, storageManagedOrderRoots, storageOrderFolderRuns, storageOrderFolderSets, storageOrderFolderTemplates } from "./schema.js";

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
  storageManagedFileCopies, storageManagedOrderRoots, storageOrderFolderRuns, storageOrderFolderSets, storageOrderFolderTemplates,
  jobAttempts, jobRuns, customerRefHistory, customerRefReservations, orders, users };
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
  let liveOrders: { id: number; publicId: string; ref: string; live: boolean; open: boolean }[];
  beforeEach(async () => {
    live = true;
    liveOrders = [{ id: 1, publicId: orderId, ref: "SYN-ICE-QUEEN", live: true, open: true }];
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
      getOrderRefByPublicId: async (publicId: string) => {
        const order = liveOrders.find((row) => row.publicId === publicId && row.live);
        return live && order ? { id: order.id, publicId, ownerUserId: 42, reference: order.ref, name: "Ice Queen",
          workflowVersionId: 1, statusKey: order.open ? "open" : "closed" } : null;
      },
      orderMatchesFolderScope: async (order: { statusKey: string }, scope: "open" | "all") => scope === "all" || order.statusKey === "open",
      listOrderIdsForFolders: async ({ afterId, throughId = Infinity, limit, scope }: {
        afterId: number; throughId?: number; limit: number; scope: "open" | "all";
      }) => liveOrders.filter((row) => row.live && row.id > afterId && row.id <= throughId && (scope === "all" || row.open)).slice(0, limit),
      countOrderIdsForFolders: async () => ({
        all: liveOrders.filter((row) => row.live).length, open: liveOrders.filter((row) => row.live && row.open).length,
        upperOrderId: liveOrders.at(-1)?.id ?? 0,
      }),
      listWorkflowFolderSummaries: async () => [],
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
  const anchor = () => { source.template = "customers/{customer_ref}/orders/{order_ref}/{phase}"; };
  const folders = (label: string) => [{ name: label, children: [{ name: "Notes", children: [] }] }];
  const save = async (expectedVersion: number, names: OrderFolderTemplateNode[] = folders("Stage One"), extraConnectionPublicIds: string[] = []) => {
    const api = caller(admin).orderFolderTemplate;
    const connections = extraConnectionPublicIds.length ? (await api.get()).connections : [];
    return api.save({ expectedVersion, folders: names, extraConnectionPublicIds,
      expectedExtraDestinationVersions: extraConnectionPublicIds.map((connectionPublicId) => ({
        connectionPublicId, destinationVersion: connections.find(({ publicId }) => publicId === connectionPublicId)!.destinationVersion,
      })),
    });
  };
  const newOrder = (open = true) => {
    const id = liveOrders.length + 1;
    const row = { id, publicId: ulid(), ref: `SYN-ORDER-${id}`, live: true, open };
    liveOrders.push(row);
    return row;
  };
  const anotherDrive = (label: string) => {
    const drive = graph.addDrive(label, "documentLibrary", `${graph.site.webUrl}/${encodeURIComponent(label)}`);
    graph.site.drives.push(drive.id);
    return drive;
  };

  it("preserves the legacy hash with no template row or an empty template", async () => {
    await routeA();
    await trigger();
    await run();
    const original = await ledger();
    // Hash of the Increment 11 serialized paths for this route-A fixture.
    expect(original?.planHash).toBe("c1176eb8f75cfdce9e3375c2718e92408dce042a189d483e9f0876e2408ee96d");
    await testDb.db.insert(storageOrderFolderTemplates).values({
      version: 1, template: { folders: [] }, extraDestinations: [], folderCount: 0, createdByUserId: admin.userId,
    });
    await trigger("updated");
    expect(await run()).toEqual([]);
    expect(await ledger()).toEqual(original);
  });

  it("preserves the Increment 11 Straße/STRASSE paths and drops the caseless template duplicate", async () => {
    anchor();
    source.phases[0]!.folders = { documents: "Straße", audio: "STRASSE" };
    const r = await routeA();
    const mixed = { publicId: r.publicId, expectedVersion: r.version };
    expect(await storage.fileSync.testTarget(admin, mixed, "test-mixed")).toEqual({ ok: true, code: "OK" });
    await storage.fileSync.setTarget(admin, { ...mixed, mode: "phase_files", confirm: true }, "approve-mixed");
    source.phases[0]!.fileSync = [(await approve("phase_files", graph.libraryDrive.id)).publicId, r.publicId];
    const aRoot = ["customers", "RPCUS-A1B2CJJG5", "orders", "SYN-ICE-QUEEN"];
    // Increment 18 (R18/R19): one tree. Route B's managed root IS route A's order anchor, and route A creates no
    // folders for the managed phase, so both connections get the same two folders once.
    const expected = new Map([
      [r.publicId, [aRoot]],
      [source.phases[0]!.fileSync[0]!, [aRoot]],
    ]);
    await trigger();
    await run();
    const before = await testDb.db.select().from(storageOrderFolderSets);
    for (const [publicId, roots] of expected) {
      const paths = roots.flatMap((root) => ["Straße", "STRASSE"].map((leaf) => JSON.stringify([...root, leaf]))).sort();
      expect(before.find((row) => row.connectionPublicId === publicId)).toMatchObject({
        folderCount: paths.length, state: "created",
        planHash: createHash("sha256").update(JSON.stringify(paths)).digest("hex"),
      });
    }
    for (const root of [aRoot]) {
      expect(graph.findByPath(graph.libraryDrive, [...root, "Straße"])?.folder).toBe(true);
      expect(graph.findByPath(graph.libraryDrive, [...root, "STRASSE"])?.folder).toBe(true);
    }
    const calls = graph.calls.length;
    await save(0, [{ name: "Strasse", children: [] }]);
    await trigger("updated");
    expect(await run()).toEqual([]);
    expect(graph.calls).toHaveLength(calls);
    expect(await testDb.db.select().from(storageOrderFolderSets)).toEqual(before);
  });

  it("merges the template under route A, route B and an approved extra, caches each segment, and never deletes", async () => {
    anchor();
    await routeA();
    const b = anotherDrive("Phase Library");
    const extra = anotherDrive("Default Library");
    source.phases[0]!.fileSync = [(await approve("phase_files", b.id)).publicId];
    const r = await createEnabled("Default Library", extra.id);
    const aRoot = ["customers", "RPCUS-A1B2CJJG5", "orders", "SYN-ICE-QUEEN"];
    expect(await save(0, folders("Stage One"), [r.publicId])).toEqual({ version: 1, changed: true });
    expect(h.jobs.enqueued).toHaveLength(0);
    expect(await save(1, folders("Stage One"), [r.publicId])).toEqual({ version: 1, changed: false });
    await trigger();
    const calls = graph.calls.length;
    await run();
    // Increment 18 (R18/R19): route B shares the order anchor; route A, which receives files, no longer creates
    // intake/Docs and intake/Audio because the managed phase sends its files to route B (one tree for the files).
    // The folder-only extra library keeps the complete skeleton, managed phases included, as before increment 18.
    for (const [drive, root, below] of [[graph.libraryDrive, aRoot, 2], [b, aRoot, 5], [extra, aRoot, 5]] as const) {
      expect(graph.findByPath(drive, [...root, "Stage One", "Notes"])?.folder).toBe(true);
      expect(graph.findByPath(drive, [...root, "intake", "Docs"])?.folder ?? false).toBe(drive !== graph.libraryDrive);
      expect(graph.findByPath(drive, [...root, "intake", "Audio"])?.folder ?? false).toBe(drive !== graph.libraryDrive);
      const byDrive = graph.calls.slice(calls).filter(({ path }) => path.includes(encodeURIComponent(drive.id)));
      const lookups = byDrive.filter(({ method, path }) => method === "GET" && path.includes("/root"));
      const creates = root.length + below;
      expect(new Set(lookups.map(({ path }) => path)).size).toBe(creates + 1);
      expect(lookups).toHaveLength(2 * creates + 1); // a cached target lookup plus a live parent check for each write
      expect(byDrive.filter(({ method }) => method === "POST")).toHaveLength(creates);
    }
    const views = await caller(admin).orderFolders.forOrder(request());
    expect(views.items.map((row) => row.route).sort()).toEqual(["order_files", "order_folders", "phase_files"]);
    expect(views.items.every((row) => row.templateBase === "ok" && row.paths?.some((path) => path.endsWith("Stage One/Notes")))).toBe(true);
    expect((await caller(fakePrincipal({ role: "staff" })).orderFolders.forOrder(request())).items.every((row) => row.paths === null)).toBe(true);
    expect(await save(1, [], [r.publicId])).toEqual({ version: 2, changed: true });
    expect(h.jobs.enqueued).toHaveLength(0);
    await trigger("updated");
    expect(h.jobs.enqueued.filter((job) => job.type === ENSURE_ORDER_FOLDERS_JOB)).toHaveLength(1);
    await run();
    expect(graph.findByPath(extra, [...aRoot, "Stage One", "Notes"])?.folder).toBe(true);
    expect(graph.calls.slice(calls).some(({ method }) => method === "DELETE")).toBe(false);
    expect(JSON.stringify([...h.audit.events, ...h.jobs.enqueued, ...(await testDb.db.select().from(storageOrderFolderSets))]))
      .not.toContain("Stage One");
  });

  it("validates templates, rejects stale saves and enforces step-up on save/start but not reads/cancel", async () => {
    const stale = caller(fakePrincipal({ role: "admin", stepUpAt: null }));
    await expect(stale.orderFolderTemplate.get()).resolves.toMatchObject({ version: 0 });
    await expect(stale.orderFolderTemplate.workflowFolders()).resolves.toEqual([]);
    await expect(stale.orderFolderTemplate.save({ expectedVersion: 0, folders: [], extraConnectionPublicIds: [] }))
      .rejects.toMatchObject({ code: "FORBIDDEN", cause: { reasonCode: "STEP_UP_REQUIRED" } });
    await expect(stale.orderFolders.bulkStart({ scope: "open" })).rejects.toMatchObject({ code: "FORBIDDEN", cause: { reasonCode: "STEP_UP_REQUIRED" } });
    await expect(save(0, folders("desktop.ini"))).rejects.toMatchObject({ cause: { reasonCode: "ORDER_FOLDER_TEMPLATE_INVALID", details: { issues: ["0:NAME_RESERVED"] } } });
    const saves = await Promise.allSettled([save(0, folders("Stage One")), save(0, folders("Stage Two"))]);
    expect(saves.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(saves.find((result) => result.status === "rejected")).toMatchObject({ reason: { code: "CONFLICT", cause: { reasonCode: "ORDER_FOLDER_TEMPLATE_CHANGED" } } });
    const started = await caller(admin).orderFolders.bulkStart({ scope: "open" });
    await expect(stale.orderFolders.bulkStatus()).resolves.toEqual(started);
    await expect(stale.orderFolders.bulkCancel({ runPublicId: started.run!.publicId })).resolves.toEqual({ canceled: true });
  });

  it("shows a destination and generation together, and reapproves only the reviewed generation", async () => {
    const r = await createEnabled("Extra Library");
    const api = caller(admin).orderFolderTemplate;
    const old = (await api.get()).connections.find(({ publicId }) => publicId === r.publicId)!;
    expect(old.destinationSummary).toEqual({ lines: [
      { label: "Site", value: graph.site.webUrl },
      { label: "Library", value: "Extra Library" },
      { label: "Root folder", value: "Drive root" },
    ] });
    const input = {
      expectedVersion: 0, folders: folders("Stage One"), extraConnectionPublicIds: [r.publicId],
      expectedExtraDestinationVersions: [{ connectionPublicId: r.publicId, destinationVersion: old.destinationVersion }],
    };
    expect(await api.save(input)).toEqual({ version: 1, changed: true });
    const drive = graph.libraryDrive;
    drive.items.set("moved-root", { id: "moved-root", name: "New Root", parentId: drive.rootId, folder: true });
    const retargeted = await storage.connections.update(admin, {
      publicId: r.publicId, expectedVersion: r.version, config: {
        ...r.config, siteUrl: `${graph.site.webUrl}/Shared%20Documents/Forms/AllItems.aspx?token=synthetic-value#item`,
        driveName: "Retargeted Library", rootFolderPath: "New Root",
      },
      credentials: { clientSecret: graph.validSecret },
    });
    const changed = (await api.get()).connections.find(({ publicId }) => publicId === r.publicId)!;
    expect(changed).toMatchObject({
      enabled: false, selectable: false, needsReapproval: true, destinationVersion: old.destinationVersion + 1,
      destinationSummary: { lines: [
        { label: "Site", value: graph.site.webUrl },
        { label: "Library", value: "Retargeted Library" },
        { label: "Root folder", value: "New Root" },
      ] },
    });
    const tested = await storage.connections.test(admin, { publicId: r.publicId, expectedVersion: retargeted.version });
    await storage.connections.update(admin, { publicId: r.publicId, expectedVersion: tested.version, enabled: true });
    await expect(api.save({ ...input, expectedVersion: 1 })).rejects.toMatchObject({
      code: "CONFLICT", cause: { reasonCode: "ORDER_FOLDER_TEMPLATE_DESTINATION_CHANGED" },
    });
    const current = await api.get();
    expect(current).toMatchObject({ version: 1, connections: [{ publicId: r.publicId, needsReapproval: true }] });
    expect(current.connections[0]).toMatchObject({
      destinationVersion: changed.destinationVersion,
      destinationSummary: changed.destinationSummary,
    });
    expect(await save(1, folders("Stage One"), [r.publicId])).toEqual({ version: 2, changed: true });
    expect(await save(2, folders("Stage One"), [r.publicId])).toEqual({ version: 2, changed: false });
  });

  it("shows only the existing OneDrive display fields while omitting unselectable, unapproved destinations", async () => {
    const assigned = await routeA();
    storage.registerAdapter("onedrive", graphDriveDefinitions(graph).onedrive);
    const userPrincipalName = "ops@contoso.example.test";
    const driveId = graph.users.get(userPrincipalName)!;
    const one = await storage.connections.create(admin, { kind: "onedrive", name: "Synthetic OneDrive",
      config: { tenantId: "33333333-3333-4333-8333-333333333333", clientId: "44444444-4444-4444-8444-444444444444",
        userPrincipalName, driveId, driveName: "Synthetic Drive", rootFolderPath: "" },
      credentials: { clientSecret: graph.validSecret },
    });
    const tested = await storage.connections.test(admin, { publicId: one.publicId, expectedVersion: one.version });
    await storage.connections.update(admin, { publicId: one.publicId, expectedVersion: tested.version, enabled: true });
    const { connections } = await caller(admin).orderFolderTemplate.get();
    expect(connections.find(({ publicId }) => publicId === assigned.publicId)?.destinationSummary).toBeNull();
    expect(connections.find(({ publicId }) => publicId === one.publicId)?.destinationSummary).toEqual({ lines: [
      { label: "Account", value: userPrincipalName },
      { label: "Drive", value: "Synthetic Drive" },
      { label: "Root folder", value: "Drive root" },
    ] });
  });

  it.each([false, true])("rechecks a revoked extra approval before Graph (overlapping route B: %s)", async (overlap) => {
    anchor();
    const r = overlap ? await approve() : await createEnabled("Extra Library");
    if (overlap) source.phases[0]!.fileSync = [r.publicId];
    await save(0, folders("Stage One"), [r.publicId]);
    await trigger();
    await save(1);
    const calls = graph.calls.length;
    await run();
    if (overlap) {
      // Increment 18 (R18): route B still owns the same folders in the same tree, so revoking the extra approval does
      // not change this connection's plan; only route B's own folders are created.
      expect(await ledger()).toMatchObject({ state: "created" });
      expect(graph.findByPath(graph.libraryDrive, ["customers", "RPCUS-A1B2CJJG5", "orders", "SYN-ICE-QUEEN", "intake", "Docs"])?.folder).toBe(true);
      return;
    }
    expect(graph.calls).toHaveLength(calls);
    expect(await ledger()).toMatchObject({ state: "blocked", reasonCode: "DESTINATION_INACTIVE" });
  });

  it.each(["remote", "file", "too long"])("fails closed with an occupied or rejected location (%s)", async (kind) => {
    anchor();
    await routeA();
    await save(0);
    await trigger();
    graph.intercept(({ method, path }) => method === "GET" && path.endsWith("/root:/customers:")
      ? kind === "too long" ? { status: 400, headers: {}, body: { error: { code: "nameTooLong", message: "Stage One" } } }
        : { status: 200, headers: {}, body: kind === "remote" ? { id: "fake-shortcut", folder: {}, remoteItem: {} } : { id: "fake-file", file: {} } }
      : undefined);
    const calls = graph.calls.length;
    await run();
    expect(graph.calls.slice(calls).every(({ method }) => method === "GET")).toBe(true);
    expect(await ledger()).toMatchObject({ state: "failed", reasonCode: kind === "too long" ? "PROVIDER_PATH_TOO_LONG" : "PROVIDER_FAILED" });
    expect(JSON.stringify([await ledger(), h.audit.events, emit.mock.calls.map(([event]) => event)])).not.toContain("Stage One");
  });

  it("does not create under a cached parent moved outside the configured root", async () => {
    source.template = "{order_ref}/{phase}";
    const drive = graph.libraryDrive;
    drive.items.set("configured", { id: "configured", name: "Configured", parentId: drive.rootId, folder: true });
    drive.items.set("outside", { id: "outside", name: "Outside", parentId: drive.rootId, folder: true });
    const r = await createEnabled("Existing root", drive.id, "Configured");
    await storage.assignments.set(admin, { purpose: "order_files", connectionPublicIds: [r.publicId] });
    await trigger();
    const request = graph.request.bind(graph);
    const move = vi.spyOn(graph, "request").mockImplementation(async (creds, req) => {
      const result = await request(creds, req);
      if (req.method === "GET" && req.path.endsWith("/root:/Configured/SYN-ICE-QUEEN/intake/Docs:")) {
        expect(result.status).toBe(404);
        const intake = graph.findByPath(drive, ["Configured", "SYN-ICE-QUEEN", "intake"])!;
        intake.parentId = "outside";
      }
      return result;
    });
    await run();
    move.mockRestore();
    expect(graph.findByPath(drive, ["Outside", "intake", "Audio"])?.folder).toBe(true);
    expect(graph.findByPath(drive, ["Outside", "intake", "Docs"])).toBeNull();
    expect(await ledger()).toMatchObject({ state: "failed", reasonCode: "PROVIDER_FAILED" });
  });

  it("does not send a folder create after approval is revoked during the live parent lookup", async () => {
    anchor();
    const r = await createEnabled("Retired extra library");
    await save(0, folders("Stage One"), [r.publicId]);
    await trigger();
    const sent: string[] = [];
    graph.intercept(({ method, path }) => { if (method === "POST") sent.push(path); return undefined; });
    const request = graph.request.bind(graph);
    let rootReads = 0;
    const interleave = vi.spyOn(graph, "request").mockImplementation(async (creds, req) => {
      const result = await request(creds, req);
      if (req.method === "GET" && req.path.endsWith("/root") && ++rootReads === 2) await save(1);
      return result;
    });
    await run();
    interleave.mockRestore();
    expect(rootReads).toBe(2);
    expect(sent).toEqual([]);
    expect(graph.libraryDrive.items.size).toBe(1);
    expect(await ledger()).toMatchObject({ state: "blocked", reasonCode: "DESTINATION_INACTIVE" });
  });

  it("stages only out-of-date live orders within the starting scope and watermark, with a durable pace", async () => {
    anchor();
    await routeA();
    await trigger();
    await run();
    const two = newOrder();
    const three = newOrder();
    const trashed = newOrder();
    newOrder(false);
    const starts = await Promise.allSettled([
      caller(admin).orderFolders.bulkStart({ scope: "open" }), caller(admin).orderFolders.bulkStart({ scope: "open" }),
    ]);
    expect(starts.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(starts.find((result) => result.status === "rejected")).toMatchObject({ reason: { cause: { reasonCode: "ORDER_FOLDERS_BULK_RUNNING" } } });
    trashed.live = false;
    newOrder();
    await h.jobs.runAll(ENSURE_ORDER_FOLDERS_BULK_JOB);
    expect((await caller(admin).orderFolders.bulkStatus()).run).toMatchObject({ state: "completed", scanned: 3, staged: 2 });
    const queued = h.jobs.enqueued.filter((job) => job.type === ENSURE_ORDER_FOLDERS_JOB);
    expect(queued.map((job) => job.payload)).toEqual([two, three].map(({ publicId }) => ({ orderPublicId: publicId })));
    expect(queued.map((job) => job.options?.runAt?.getTime())).toEqual([h.clock.now().getTime(), h.clock.now().getTime() + 5_000]);
  });

  it("stops a run on save or cancel without touching a later run's identity", async () => {
    const a = caller(admin).orderFolders;
    const first = (await a.bulkStart({ scope: "all" })).run!;
    await save(0);
    await h.jobs.runAll(ENSURE_ORDER_FOLDERS_BULK_JOB);
    expect((await a.bulkStatus()).run).toMatchObject({ state: "canceled", reasonCode: "TEMPLATE_CHANGED", staged: 0 });
    const second = (await a.bulkStart({ scope: "all" })).run!;
    await expect(a.bulkCancel({ runPublicId: first.publicId })).resolves.toEqual({ canceled: false });
    await expect(a.bulkCancel({ runPublicId: second.publicId })).resolves.toEqual({ canceled: true });
    await h.jobs.runAll(ENSURE_ORDER_FOLDERS_BULK_JOB);
    expect((await a.bulkStatus()).run).toMatchObject({ state: "canceled", reasonCode: "ORDER_FOLDERS_BULK_CANCELED", staged: 0 });
  });

  it("pauses behind 31 pending destination rows and fails after six hours without progress", async () => {
    const a = caller(admin).orderFolders;
    const r = await routeA();
    await testDb.db.insert(storageOrderFolderSets).values(Array.from({ length: 31 }, () => ({
      orderPublicId: ulid(), connectionPublicId: r.publicId, destinationVersion: 1, planHash: "0".repeat(64),
      folderCount: 1, skippedInvalid: 0, state: "pending" as const,
    })));
    const initial = (await a.bulkStart({ scope: "all" })).run!;
    await h.jobs.runAll(ENSURE_ORDER_FOLDERS_BULK_JOB);
    expect((await a.bulkStatus()).run).toEqual(initial);
    expect(h.jobs.enqueued.map((entry) => [entry.type, entry.options?.runAt?.getTime()]))
      .toEqual([[ENSURE_ORDER_FOLDERS_BULK_JOB, h.clock.now().getTime() + 60_000]]);
    h.clock.advance(6 * 60 * 60_000);
    await h.jobs.runAll(ENSURE_ORDER_FOLDERS_BULK_JOB);
    expect((await a.bulkStatus()).run).toMatchObject({ state: "failed", reasonCode: "BULK_STALLED", scanned: 0, staged: 0 });
    expect(h.audit.events.find((event) => event.eventName === "storage.order_folders.bulk_failed"))
      .toMatchObject({ severity: "ERROR", reasonCode: "BULK_STALLED", safeCounts: { scanned: 0, staged: 0 } });
  });

  it("reconciles an exhausted bulk claim without interfering with queued retries", async () => {
    const a = caller(admin).orderFolders;
    await a.bulkStart({ scope: "all" });
    const { jobId } = h.jobs.enqueued[0]!;
    const watchdog = h.jobs.schedules.find((schedule) => schedule.type === "storage.check_order_folder_bulk")!;
    expect(watchdog.everyMs).toBe(60_000);
    await testDb.db.insert(jobRuns).values({
      publicId: jobId, type: ENSURE_ORDER_FOLDERS_BULK_JOB, state: "queued", maxAttempts: 3, attempt: 2,
      runAt: h.clock.now(), correlationId: "synthetic-bulk-correlation",
    });
    await h.jobs.enqueue(watchdog.type, {});
    await h.jobs.runAll(watchdog.type);
    expect((await a.bulkStatus()).run).toMatchObject({ state: "running" });
    await testDb.db.update(jobRuns).set({ state: "unknown", attempt: 3 }).where(eq(jobRuns.publicId, jobId));
    await h.jobs.enqueue(watchdog.type, {});
    await h.jobs.runAll(watchdog.type);
    expect((await a.bulkStatus()).run).toMatchObject({ state: "failed", reasonCode: "ORDER_FOLDERS_BULK_FAILED", scanned: 0, staged: 0 });
    expect(h.audit.events.find((event) => event.eventName === "storage.order_folders.bulk_failed"))
      .toMatchObject({ jobId, correlationId: "synthetic-bulk-correlation", reasonCode: "ORDER_FOLDERS_BULK_FAILED" });
  });

  it("does not grant an unanchored or truncated-reference order access to an extra library", async () => {
    const r = await createEnabled("Extra Library");
    await save(0, folders("Stage One"), [r.publicId]);
    await trigger();
    expect(h.jobs.enqueued).toHaveLength(0);
    expect((await caller(admin).orderFolders.forOrder(request())).items).toMatchObject([
      { route: "order_folders", paths: [], templateBase: "missing" },
    ]);
    anchor();
    liveOrders[0]!.ref = "R".repeat(49);
    await trigger("updated");
    expect(h.jobs.enqueued).toHaveLength(0);
    expect((await caller(admin).orderFolders.forOrder(request())).items[0]).toMatchObject({ paths: [], templateBase: "missing" });
  });

  it("drops order-less slot paths only on the extra library and excludes Forms there", async () => {
    anchor();
    await routeA();
    const extra = anotherDrive("Extra Library");
    const r = await createEnabled("Extra Library", extra.id);
    source.slots = [{ statusKey: "intake", slotKey: "photo", kind: "documents", template: "Shared/{phase}" }];
    await save(0, folders("Stage One"), [r.publicId]);
    await trigger();
    await run();
    expect(graph.findByPath(graph.libraryDrive, ["Shared", "intake", "Docs"])?.folder).toBe(true);
    expect(graph.findByPath(extra, ["Shared"])).toBeNull();
    expect(graph.findByPath(extra, ["customers", "RPCUS-A1B2CJJG5", "orders", "SYN-ICE-QUEEN", "Stage One"])?.folder).toBe(true);
    const extraView = async () => (await caller(admin).orderFolders.forOrder(request())).items.find((row) => row.route === "order_folders");
    expect(await extraView()).toMatchObject({ skippedInvalid: 1 });
    source.template = "Forms/{order_ref}/{phase}";
    expect(await extraView()).toMatchObject({ paths: [], skippedInvalid: 5 });
  });

  it("applies the 320-character template budget including the configured destination root", async () => {
    anchor();
    const configuredRoot = "R".repeat(90);
    const drive = graph.libraryDrive;
    drive.items.set("configured", { id: "configured", name: configuredRoot, parentId: drive.rootId, folder: true });
    const r = await createEnabled("Configured", drive.id, configuredRoot);
    await storage.assignments.set(admin, { purpose: "order_files", connectionPublicIds: [r.publicId] });
    const a = "A".repeat(75), b = "B".repeat(75), c = "C".repeat(75);
    await save(0, [{ name: a, children: [{ name: b, children: [{ name: c, children: [] }] }] }]);
    await trigger();
    await run();
    expect(await ledger()).toMatchObject({ state: "created", folderCount: 4, skippedInvalid: 1 });
    const root = [configuredRoot, "customers", "RPCUS-A1B2CJJG5", "orders", "SYN-ICE-QUEEN", a, b];
    expect(graph.findByPath(drive, root)?.folder).toBe(true);
    expect(graph.findByPath(drive, [...root, c])).toBeNull();
  });

  it("drops long workflow paths on an extra library without changing the existing order-file plan", async () => {
    anchor();
    const configuredRoot = "R".repeat(90);
    const extra = anotherDrive("Extra Library");
    extra.items.set("configured", { id: "configured", name: configuredRoot, parentId: extra.rootId, folder: true });
    const r = await createEnabled("Extra Library", extra.id, configuredRoot);
    const documentPath = ["A".repeat(78), "B".repeat(78), "C".repeat(78)];
    source.phases[0]!.folders = { documents: documentPath.join("/"), audio: "Audio" };
    await routeA();
    await trigger();
    await run();
    const original = await ledger();
    await save(0, [], [r.publicId]);
    await trigger("updated");
    await run();
    const aRoot = ["customers", "RPCUS-A1B2CJJG5", "orders", "SYN-ICE-QUEEN"];
    expect(await ledger()).toEqual(original);
    expect(graph.findByPath(graph.libraryDrive, [...aRoot, ...documentPath])?.folder).toBe(true);
    expect(graph.findByPath(extra, [configuredRoot, ...aRoot, "Audio"])?.folder).toBe(true);
    expect(graph.findByPath(extra, [configuredRoot, ...aRoot, ...documentPath])).toBeNull();
    expect((await caller(admin).orderFolders.forOrder(request())).items.find((row) => row.route === "order_folders"))
      .toMatchObject({ skippedInvalid: 1 });
  });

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
      if (req.method === "GET" && req.path.includes("customers")) {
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
    expect(graph.findByPath(drive, ["customers", "RPCUS-A1B2CJJG5", "orders", "SYN-ICE-QUEEN", "intake", "Docs"])?.folder).toBe(true);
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
      // Increment 18: the customer ID root has four segments (customers/<ID>/orders/<ref>), like route A.
      folders: { documents: "{phase_key}/Deep/One/Docs", audio: "{phase_key}/Deep/One/Audio" },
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
    const other = newOrder().publicId;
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
    expect(graph.findByPath(drive, ["Configured Root", "customers", "CUS-1", "orders", "ORDER-101", `Synthetic - ${file}.pdf`]))
      .toMatchObject({ folder: false });
    expect(graph.findByPath(drive, ["Configured Root", "customers", "CUS-1", "orders", "ORDER-101", "unphased"])).toBeNull();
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
    // Increment 18 (R17): customer ID layout, never the name.
    expect(graph.findByPath(graph.libraryDrive, ["customers", "CUS-1", "orders", "ORDER-101", "intake", "Audio"])).not.toBeNull();
    expect(graph.findByPath(graph.libraryDrive, [`Synthetic Customer-${customerId}`])).toBeNull();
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

describe("increment 15 order file routing and backfill with fake Graph", () => {
  const orderRef = "RP-A1B2-ZEUGRE-ICEQUEEN-001";
  const customerRef = "RPCUS-A1B2CJJG5";
  const orderRoot = ["customers", customerRef, "orders", orderRef];

  function wireWorkflow(definition: FolderPlanDefinition) {
    const source = folderPlanSourceOf(definition);
    let change: OrderChangeListener | undefined;
    h.services.trash = createTrashRegistry();
    Object.assign(h.services.identity, {
      getUser: async () => ({ id: 42, publicId: customerId, status: "active", name: "Zeus Greene", customerRef }),
    });
    Object.assign(h.services.orders, {
      registerChangeListener: (listener: OrderChangeListener) => { change = listener; },
      getOrderRefByPublicId: async (publicId: string) => publicId === orderId
        ? { id: 1, publicId, ownerUserId: 42, lockState: "none", reference: orderRef, name: "Ice Queen", workflowVersionId: 1, statusKey: "payment_received" }
        : null,
      getOrderFolderPlanSource: async () => source,
      getOrderFileFolderRouting: async (input: { statusKey: string; stageKey?: string | null; kind?: "documents" | "audio" }) => {
        const owner = phaseOf(source, { stageKey: input.stageKey ?? null, statusKey: input.statusKey });
        return {
          slotTemplate: null,
          workflowTemplate: definition.storageFolder ?? null,
          phaseLabel: owner?.label ?? null,
          phaseKey: owner?.key ?? null,
          phaseFolder: owner ? phaseFolderTemplateOf(source, owner.key, input.kind ?? "documents") : null,
          source,
        };
      },
    });
    return { source, getChange: () => change! };
  }

  async function addSourceFile(opts: Partial<Awaited<ReturnType<TestHarness["services"]["files"]["getOrderFileCopySource"]>>> = {}) {
    const filePublicId = ulid();
    const saved = await h.storage.put(h.storage.newKey("files"), Buffer.from("synthetic zeus greene order file"));
    files.set(filePublicId, {
      filePublicId, customerName: "Zeus Greene", customerPublicId: customerId, customerReference: customerRef,
      orderPublicId: orderId, orderReference: orderRef, orderName: "Ice Queen", ownerUserId: 42,
      visibility: "customer_visible", currentVersion: true, contentType: "application/pdf", displayName: "IntakePacket.pdf", extension: "pdf",
      statusKey: "payment_received", stageKey: null, slotKey: null, derivative: false, conversionState: null, createdAt: h.clock.now(),
      storageKey: saved.key, size: saved.size, sha256: saved.sha256, ...opts,
    });
    return filePublicId;
  }

  it("places PDFs, original recordings, converted audio, and unmapped files into the exact folders created for a derived 7-phase workflow (R1, R2, R3c, R3d)", async () => {
    const derivedSeven: FolderPlanDefinition = {
      phases: [
        { key: "p0", label: "Phase 0: New Order Payment Received" },
        { key: "p1", label: "Phase 1: Intake Questionnaire" },
        { key: "p2", label: "Phase 2: Document Review" },
        { key: "p3", label: "Phase 3: Drafting" },
        { key: "p4", label: "Phase 4: Quality Check" },
        { key: "p5", label: "Phase 5: Final Delivery" },
        { key: "p6", label: "Phase 6: Completed" },
      ],
      states: [
        { key: "payment_received", label: "Payment Received", customerLabel: "Payment Received", kind: "initial", phase: "p0" },
        { key: "questionnaire", label: "Questionnaire", customerLabel: "Questionnaire", kind: "active", phase: "p1" },
        { key: "doc_review", label: "Document Review", customerLabel: "Document Review", kind: "active", phase: "p2" },
        { key: "drafting", label: "Drafting", customerLabel: "Drafting", kind: "active", phase: "p3" },
        { key: "qa", label: "Quality Check", customerLabel: "Quality Check", kind: "active", phase: "p4" },
        { key: "delivery", label: "Final Delivery", customerLabel: "Final Delivery", kind: "active", phase: "p5" },
        { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal", phase: "p6" },
      ],
    };
    const { source, getChange } = wireWorkflow(derivedSeven);
    Object.assign(h.services.orders, { stages: { async getOrderStageFileSync() { return null; } } });
    await storage.init?.();
    const conn = await createEnabled("Synthetic SharePoint order files");
    await storage.assignments.set(admin, { purpose: "order_files", connectionPublicIds: [conn.publicId] });

    await testDb.db.transaction((tx) => getChange()({ kind: "created", orderId: 1, orderPublicId: orderId }, tx));
    await h.jobs.runAll(ENSURE_ORDER_FOLDERS_JOB);

    const expectedPlan = resolveOrderFolderPlan(source, {
      customer_ref: customerRef, order_ref: orderRef, order_name: "Ice Queen",
      customer_folder: `Zeus Greene-${customerId}`, order_number: orderRef,
    });
    expect(expectedPlan.orderFiles[0]).toEqual([...orderRoot, "Phase 0_ New Order Payment Received"]);
    for (const folderPath of expectedPlan.orderFiles) {
      expect(graph.findByPath(graph.libraryDrive, folderPath)).toMatchObject({ folder: true });
    }

    // PDF + pending original recording + converted WebM derivative in Phase 0, plus an unmapped-status file.
    const pdfId = await addSourceFile({ displayName: "ClientQuestionnaire.pdf", stageKey: null, statusKey: "payment_received" });
    const recOrigId = await addSourceFile({
      displayName: "VoiceNote (unconverted).wav", contentType: "audio/wav", extension: "wav",
      conversionState: "converting", stageKey: null, statusKey: "payment_received",
    });
    const recWebmId = await addSourceFile({
      displayName: "VoiceNote (WebM).webm", contentType: "audio/webm", extension: "webm",
      derivative: true, conversionState: null, stageKey: null, statusKey: "payment_received",
    });
    const rootFallbackId = await addSourceFile({ displayName: "LegacyNote.pdf", stageKey: null, statusKey: "retired_status" });

    for (const id of [pdfId, recOrigId, recWebmId, rootFallbackId]) {
      await testDb.db.transaction((tx) => storage.stageOrderFile(id, tx, { orderPublicId: orderId }));
    }
    const copyResults = await h.jobs.runAll("storage.copy_order_file");
    expect(copyResults.every((r) => r.outcome === "completed")).toBe(true);

    const phase0Folder = expectedPlan.orderFiles[0]!;
    expect(graph.findByPath(graph.libraryDrive, [...phase0Folder, `ClientQuestionnaire - ${pdfId}.pdf`])).toMatchObject({ folder: false });
    expect(graph.findByPath(graph.libraryDrive, [...phase0Folder, `VoiceNote (unconverted) - ${recOrigId}.wav`])).toMatchObject({ folder: false });
    expect(graph.findByPath(graph.libraryDrive, [...phase0Folder, `VoiceNote (WebM) - ${recWebmId}.webm`])).toMatchObject({ folder: false });
    // Unmapped status lands directly in the order folder root — never `unphased`.
    expect(graph.findByPath(graph.libraryDrive, [...orderRoot, `LegacyNote - ${rootFallbackId}.pdf`])).toMatchObject({ folder: false });
    expect(graph.findByPath(graph.libraryDrive, [...orderRoot, "unphased"])).toBeNull();
  });

  it("does not suppress Route A when a format-3 phase is 'Do not transfer' (R3a)", async () => {
    wireWorkflow({
      states: [{ key: "payment_received", label: "Payment Received", customerLabel: "Payment Received", kind: "initial" }],
      stages: [{ key: "intake", staffLabel: "Intake", statusKeys: ["payment_received"], folders: DEFAULT_STAGE_FOLDERS, fileSync: { ...DEFAULT_STAGE_FILE_SYNC } }],
    });
    plan = { key: "intake", folders: DEFAULT_STAGE_FOLDERS, fileSync: { originals: null, conversionStaging: null, intakeDelivery: null } };
    const conn = await createEnabled("Route A fallback");
    await storage.assignments.set(admin, { purpose: "order_files", connectionPublicIds: [conn.publicId] });

    const scopedPdf = await addSourceFile({ stageKey: "intake", statusKey: "payment_received" });
    await testDb.db.transaction((tx) => storage.stageOrderFile(scopedPdf, tx, { orderPublicId: orderId }));
    expect(await h.jobs.runAll("storage.copy_order_file")).toEqual([{ outcome: "completed", safeCounts: { files: 1, digestVerified: 1 } }]);
    expect(graph.findByPath(graph.libraryDrive, [...orderRoot, "intake", "Docs", `IntakePacket - ${scopedPdf}.pdf`])).toMatchObject({ folder: false });
  });

  it("refuses a reserved customer ID on Route A without building any path and shows a staff-visible reason (R26)", async () => {
    wireWorkflow({
      states: [{ key: "payment_received", label: "Payment Received", customerLabel: "Payment Received", kind: "initial" }],
      stages: [{ key: "intake", staffLabel: "Intake", statusKeys: ["payment_received"], folders: DEFAULT_STAGE_FOLDERS, fileSync: { ...DEFAULT_STAGE_FILE_SYNC } }],
    });
    Object.assign(h.services.identity, {
      getUser: async () => ({ id: 42, publicId: customerId, status: "active", name: "Zeus Greene", customerRef: "CON" }),
    });
    plan = { key: "intake", folders: DEFAULT_STAGE_FOLDERS, fileSync: { originals: null, conversionStaging: null, intakeDelivery: null } };
    const conn = await createEnabled("Route A reserved ID");
    await storage.assignments.set(admin, { purpose: "order_files", connectionPublicIds: [conn.publicId] });
    const pdf = await addSourceFile({ stageKey: "intake", statusKey: "payment_received", customerReference: "CON" });
    Object.assign(h.services.files, {
      listOrderFilesForSync: async () => [pdf].map((id) => {
        const f = files.get(id)!;
        return { filePublicId: id, displayName: f.displayName, contentType: f.contentType, statusKey: f.statusKey, slotKey: f.slotKey,
          stageKey: f.stageKey, conversionState: f.conversionState, sourceAvailable: true, createdAt: f.createdAt };
      }),
    });
    await testDb.db.transaction((tx) => storage.stageOrderFile(pdf, tx, { orderPublicId: orderId }));
    await h.jobs.runAll("storage.copy_order_file");
    // Nothing is written anywhere: no "CON" folder, no sanitised "_CON" folder and no partial path.
    expect([...graph.libraryDrive.items.values()].filter((i) => !i.folder)).toHaveLength(0);
    expect([...graph.libraryDrive.items.values()].some((i) => /CON/u.test(i.name))).toBe(false);
    const view = await caller(admin).copies.liveFiles({ orderPublicId: orderId });
    expect(view.items).toHaveLength(1);
    expect(view.items[0]).toMatchObject({ route: "order_files", reason: CUSTOMER_ID_NOT_FOLDER_SAFE_REASON });
  });

  it("never sends a Route A copy for a file the customer removed after it was queued, and leaves no copy in flight (R29 race)", async () => {
    wireWorkflow({
      states: [{ key: "payment_received", label: "Payment Received", customerLabel: "Payment Received", kind: "initial" }],
      stages: [{ key: "intake", staffLabel: "Intake", statusKeys: ["payment_received"], folders: DEFAULT_STAGE_FOLDERS, fileSync: { ...DEFAULT_STAGE_FILE_SYNC } }],
    });
    plan = { key: "intake", folders: DEFAULT_STAGE_FOLDERS, fileSync: { originals: null, conversionStaging: null, intakeDelivery: null } };
    const conn = await createEnabled("Route A removal race");
    await storage.assignments.set(admin, { purpose: "order_files", connectionPublicIds: [conn.publicId] });
    const pdf = await addSourceFile({ stageKey: "intake", statusKey: "payment_received" });
    await testDb.db.transaction((tx) => storage.stageOrderFile(pdf, tx, { orderPublicId: orderId }));
    // The customer removes the file before the worker runs: the prepare transaction re-reads the source under its lock.
    files.delete(pdf);
    Object.assign(h.services.files, {
      getOrderFileCopySource: async (id: string) => {
        const found = files.get(id);
        if (!found) {
          const { notFound } = await import("../../core/errors.js");
          throw notFound("STORAGE_COPY_SOURCE_INACTIVE");
        }
        return found;
      },
    });
    await h.jobs.runAll("storage.copy_order_file");
    expect([...graph.libraryDrive.items.values()].filter((i) => !i.folder)).toHaveLength(0);
    const [copy] = await testDb.db.select().from(storageFileCopies).where(eq(storageFileCopies.filePublicId, pdf));
    // Neither copied nor in flight, so externalCopyState reports "false" (covered in rootLayout.test.ts).
    expect(["copied", "copying"]).not.toContain(copy?.state);
  });

  it("routes unscoped files on Route B via statusKey and backfills previously skipped files via resync and automation (R2, R3b, R5)", async () => {
    const dest = await approve("phase_files");
    wireWorkflow({
      states: [{ key: "payment_received", label: "Payment Received", customerLabel: "Payment Received", kind: "initial" }],
      stages: [{
        key: "intake", staffLabel: "Intake", statusKeys: ["payment_received"], folders: DEFAULT_STAGE_FOLDERS,
        fileSync: { originals: dest.publicId, conversionStaging: null, intakeDelivery: dest.publicId },
      }],
    });
    plan = { key: "intake", folders: DEFAULT_STAGE_FOLDERS, fileSync: { originals: dest.publicId, conversionStaging: null, intakeDelivery: dest.publicId } };
    Object.assign(h.services.files, {
      listOrderFilesForSync: async () => [...files.values()].map((f) => ({
        filePublicId: f.filePublicId, displayName: f.displayName, contentType: f.contentType,
        statusKey: f.statusKey, slotKey: f.slotKey, stageKey: f.stageKey, conversionState: f.conversionState,
        sourceAvailable: true, createdAt: f.createdAt,
      })),
      listOrderFileCopyCandidates: async () => [...files.keys()],
    });

    // Unscoped upload staged at commit resolves `intake` from `payment_received` and copies to Route B.
    const unscopedLive = await addSourceFile({ stageKey: null, statusKey: "payment_received" });
    await testDb.db.transaction((tx) => storage.stageOrderFile(unscopedLive, tx, { orderPublicId: orderId }));
    expect((await h.jobs.runAll(copyJob)).every((r) => r.outcome === "completed")).toBe(true);
    const frozenFolder = [...orderRoot, "intake", "Docs"];
    expect(graph.findByPath(graph.libraryDrive, [...frozenFolder, `IntakePacket - originals - ${unscopedLive}.pdf`])).toMatchObject({ folder: false });
    expect(graph.findByPath(graph.libraryDrive, [...frozenFolder, `IntakePacket - intakeDelivery - ${unscopedLive}.pdf`])).toMatchObject({ folder: false });

    // A previously skipped unscoped file (no copy rows yet) is picked up by order-level resync (R5).
    const skippedResync = await addSourceFile({ displayName: "SkippedBeforeFix.pdf", stageKey: null, statusKey: "payment_received" });
    const preview = await storage.fileSync.previewResync(admin, { scope: "order", orderPublicId: orderId });
    expect(preview).toMatchObject({ count: 2, inspectOnly: 0 });
    expect(await storage.fileSync.resync(admin, { scope: { scope: "order", orderPublicId: orderId }, previewToken: preview.previewToken }, "resync-backfill"))
      .toEqual({ queued: 2 });
    expect((await h.jobs.runAll(copyJob)).every((r) => r.outcome === "completed")).toBe(true);
    expect(graph.findByPath(graph.libraryDrive, [...frozenFolder, `SkippedBeforeFix - originals - ${skippedResync}.pdf`])).toMatchObject({ folder: false });

    // Another previously skipped file is picked up by automation `storage.copy_order_files` (R5).
    const skippedAuto = await addSourceFile({ displayName: "AutomationBackfill.pdf", stageKey: null, statusKey: "payment_received" });
    expect(await storage.stageOrderFilesForAutomation({
      orderPublicId: orderId, signal: new AbortController().signal, assertStillOwned: async () => {}, correlationId: `automation:${ulid()}`,
    })).toEqual({ queued: 2 });
    expect((await h.jobs.runAll(copyJob)).every((r) => r.outcome === "completed")).toBe(true);
    expect(graph.findByPath(graph.libraryDrive, [...frozenFolder, `AutomationBackfill - intakeDelivery - ${skippedAuto}.pdf`])).toMatchObject({ folder: false });
  });

  it("binds resync backfill previews to exact ready intents, target digests, destination generation, and the 100-item cap (HIGH-1, MEDIUM)", async () => {
    const readyDest = await approve("phase_files");
    const secondDrive = graph.addDrive("Secondary library", "documentLibrary", "https://contoso.sharepoint.com/sites/Ops/Secondary");
    const unreadyDest = await approve("phase_files", secondDrive.id);
    // Disable second destination after approval so only `originals -> readyDest` is ready.
    const latestUnready = await storage.connections.get(admin, { publicId: unreadyDest.publicId });
    await storage.connections.update(admin, { publicId: unreadyDest.publicId, expectedVersion: latestUnready.version, enabled: false });

    wireWorkflow({
      states: [{ key: "payment_received", label: "Payment Received", customerLabel: "Payment Received", kind: "initial" }],
      stages: [{
        key: "intake", staffLabel: "Intake", statusKeys: ["payment_received"], folders: DEFAULT_STAGE_FOLDERS,
        fileSync: { originals: readyDest.publicId, conversionStaging: null, intakeDelivery: unreadyDest.publicId },
      }],
    });
    let docFolder = "{phase_key}/Docs";
    Object.assign(h.services.orders, {
      stages: {
        async getOrderStageFileSync() {
          return {
            key: "intake",
            folders: { documents: docFolder, audio: DEFAULT_STAGE_FOLDERS.audio },
            fileSync: { originals: readyDest.publicId, conversionStaging: null, intakeDelivery: unreadyDest.publicId },
          };
        },
      },
    });
    Object.assign(h.services.files, {
      listOrderFilesForSync: async () => [...files.values()].map((f) => ({
        filePublicId: f.filePublicId, displayName: f.displayName, contentType: f.contentType,
        statusKey: f.statusKey, slotKey: f.slotKey, stageKey: f.stageKey, conversionState: f.conversionState,
        sourceAvailable: true, createdAt: f.createdAt,
      })),
    });

    const f1 = await addSourceFile({ displayName: "BoundTarget.pdf", stageKey: null, statusKey: "payment_received" });
    const scope = { scope: "order", orderPublicId: orderId } as const;

    // Preview sees only the 1 ready intent (`originals`), never the disabled `intakeDelivery` target.
    const p1 = await storage.fileSync.previewResync(admin, scope);
    expect(p1).toMatchObject({ count: 1, more: false, inspectOnly: 0 });

    // Changing the resolved phase folder path under the same IDs invalidates the preview token.
    docFolder = "{phase_key}/RenamedDocs";
    await expect(storage.fileSync.resync(admin, { scope, previewToken: p1.previewToken }, "resync-path-changed"))
      .rejects.toMatchObject({ reasonCode: "STORAGE_RESYNC_PREVIEW_STALE" });

    // Rotating destination credentials / generation under the same publicId invalidates a fresh preview token.
    const p2 = await storage.fileSync.previewResync(admin, scope);
    const currentReady = await storage.connections.get(admin, { publicId: readyDest.publicId });
    const rotated = await storage.connections.update(admin, {
      publicId: readyDest.publicId, expectedVersion: currentReady.version, credentials: { clientSecret: graph.validSecret },
    });
    const tested = await storage.connections.test(admin, { publicId: readyDest.publicId, expectedVersion: rotated.version });
    const reenabled = await storage.connections.update(admin, { publicId: readyDest.publicId, expectedVersion: tested.version, enabled: true });
    await storage.fileSync.testTarget(admin, { publicId: readyDest.publicId, expectedVersion: reenabled.version }, "retest-ready");
    await storage.fileSync.setTarget(admin, {
      publicId: readyDest.publicId, expectedVersion: reenabled.version, mode: "phase_files", confirm: true,
    }, "reapprove-ready");
    await expect(storage.fileSync.resync(admin, { scope, previewToken: p2.previewToken }, "resync-gen-changed"))
      .rejects.toMatchObject({ reasonCode: "STORAGE_RESYNC_PREVIEW_STALE" });

    // Re-preview after reconfiguration stages ONLY `originals` on `readyDest` (never `unreadyDest`).
    const p3 = await storage.fileSync.previewResync(admin, scope);
    expect(await storage.fileSync.resync(admin, { scope, previewToken: p3.previewToken }, "resync-exact")).toEqual({ queued: 1 });
    const stagedRows = await testDb.db.select().from(storageManagedFileCopies).where(eq(storageManagedFileCopies.sourcePublicId, f1));
    expect(stagedRows.map((r) => [r.connectionPublicId, r.role])).toEqual([[readyDest.publicId, "originals"]]);
    await h.jobs.runAll(copyJob);

    // Cap test: 55 files x 2 ready roles = 110 missing intents -> preview & resync strictly cap at 100 (`more: true`).
    const reenabledSecond = await storage.connections.get(admin, { publicId: unreadyDest.publicId });
    await storage.connections.update(admin, { publicId: unreadyDest.publicId, expectedVersion: reenabledSecond.version, enabled: true });
    for (let i = 0; i < 55; i++) {
      await addSourceFile({ displayName: `Batch-${i}.pdf`, stageKey: null, statusKey: "payment_received" });
    }
    const cappedPreview = await storage.fileSync.previewResync(admin, scope);
    expect(cappedPreview).toMatchObject({ count: 100, more: true });
    expect(await storage.fileSync.resync(admin, { scope, previewToken: cappedPreview.previewToken }, "resync-cap"))
      .toEqual({ queued: 100 });
  });

  it("enforces currentVersion and customer_visible for automation-origin Route B copies at stage, worker, and retry (HIGH-2)", async () => {
    const dest = await approve("phase_files");
    wireWorkflow({
      states: [{ key: "payment_received", label: "Payment Received", customerLabel: "Payment Received", kind: "initial" }],
      stages: [{
        key: "intake", staffLabel: "Intake", statusKeys: ["payment_received"], folders: DEFAULT_STAGE_FOLDERS,
        fileSync: { originals: dest.publicId, conversionStaging: null, intakeDelivery: null },
      }],
    });
    plan = { key: "intake", folders: DEFAULT_STAGE_FOLDERS, fileSync: { originals: dest.publicId, conversionStaging: null, intakeDelivery: null } };

    const supersededAtStage = await addSourceFile({ displayName: "OldVersion.pdf", currentVersion: false, visibility: "customer_visible" });
    const staffOnlyAtStage = await addSourceFile({ displayName: "InternalNote.pdf", currentVersion: true, visibility: "staff_only" });
    const liveAtStage = await addSourceFile({ displayName: "CurrentPacket.pdf", currentVersion: true, visibility: "customer_visible" });
    Object.assign(h.services.files, {
      listOrderFileCopyCandidates: async () => [supersededAtStage, staffOnlyAtStage, liveAtStage],
    });

    // Stage time: only `liveAtStage` is staged by automation; superseded and staff_only files are refused.
    expect(await storage.stageOrderFilesForAutomation({
      orderPublicId: orderId, signal: new AbortController().signal, assertStillOwned: async () => {}, correlationId: `automation:${ulid()}`,
    })).toEqual({ queued: 1 });
    expect((await testDb.db.select().from(storageManagedFileCopies)).map((r) => r.sourcePublicId)).toEqual([liveAtStage]);

    // First attempt throttled (429), then the file is superseded (`currentVersion = false`) before retry/resync.
    let throttle = true;
    graph.intercept(({ kind, method }) => throttle && kind === "upload" && method === "PUT"
      ? { status: 429, headers: { "retry-after": "60" }, body: null } : undefined);
    await h.jobs.runAll(copyJob);
    throttle = false;
    files.get(liveAtStage)!.currentVersion = false;

    // Worker blocks the superseded automation-origin file without uploading any bytes.
    await h.jobs.runAll(copyJob);
    const [blocked] = await testDb.db.select().from(storageManagedFileCopies).where(eq(storageManagedFileCopies.sourcePublicId, liveAtStage));
    expect(blocked).toMatchObject({ state: "blocked", reasonCode: "STORAGE_COPY_SOURCE_INACTIVE" });
    expect([...graph.libraryDrive.items.values()].filter((i) => !i.folder)).toHaveLength(0);

    // Even a file-scoped operator resync with a non-automation correlationId preserves automation-origin currentVersion semantics.
    const fileScope = { scope: "file", orderPublicId: orderId, filePublicId: liveAtStage } as const;
    const retryPreview = await storage.fileSync.previewResync(admin, fileScope);
    expect(retryPreview.count).toBe(1);
    await storage.fileSync.resync(admin, { scope: fileScope, previewToken: retryPreview.previewToken }, "operator-resync-correlation");
    await h.jobs.runAll(copyJob);
    const [stillBlocked] = await testDb.db.select().from(storageManagedFileCopies).where(eq(storageManagedFileCopies.sourcePublicId, liveAtStage));
    expect(stillBlocked).toMatchObject({ state: "blocked", reasonCode: "STORAGE_COPY_SOURCE_INACTIVE" });
    expect([...graph.libraryDrive.items.values()].filter((i) => !i.folder)).toHaveLength(0);

    // Also verify visibility-change and trashed/unavailable source mid-flight (`beforeWrite`) block wire upload.
    const hiddenMidFlight = await addSourceFile({ displayName: "HiddenMidFlight.pdf", currentVersion: true, visibility: "customer_visible" });
    const trashedMidFlight = await addSourceFile({ displayName: "TrashedMidFlight.pdf", currentVersion: true, visibility: "customer_visible" });
    Object.assign(h.services.files, {
      listOrderFileCopyCandidates: async () => [hiddenMidFlight, trashedMidFlight],
    });
    expect(await storage.stageOrderFilesForAutomation({
      orderPublicId: orderId, signal: new AbortController().signal, assertStillOwned: async () => {}, correlationId: `automation:${ulid()}`,
    })).toEqual({ queued: 2 });
    files.get(hiddenMidFlight)!.visibility = "staff_only";
    files.delete(trashedMidFlight);
    Object.assign(h.services.files, {
      getOrderFileCopySource: async (id: string) => {
        const found = files.get(id);
        if (!found) {
          const { notFound } = await import("../../core/errors.js");
          throw notFound("STORAGE_COPY_SOURCE_INACTIVE");
        }
        return found;
      },
    });
    await h.jobs.runAll(copyJob);
    const midRows = await testDb.db.select().from(storageManagedFileCopies);
    expect(midRows.find((r) => r.sourcePublicId === hiddenMidFlight)).toMatchObject({ state: "blocked", reasonCode: "STORAGE_COPY_SOURCE_INACTIVE" });
    expect(midRows.find((r) => r.sourcePublicId === trashedMidFlight)).toMatchObject({ state: "blocked", reasonCode: "STORAGE_COPY_SOURCE_INACTIVE" });
    expect([...graph.libraryDrive.items.values()].filter((i) => !i.folder)).toHaveLength(0);
  });

  it("keeps a folders-only SharePoint connection free of file uploads while surfacing per-file attention state on the sync tab (R4, R6, R7)", async () => {
    const derivedWorkflow: FolderPlanDefinition = {
      phases: [{ key: "p0", label: "Phase 0: New Order Payment Received" }],
      states: [{ key: "payment_received", label: "Payment Received", customerLabel: "Payment Received", kind: "initial", phase: "p0" }],
    };
    const { getChange } = wireWorkflow(derivedWorkflow);
    Object.assign(h.services.orders, { stages: { async getOrderStageFileSync() { return null; } } });
    await storage.init?.();

    const foldersOnlyConn = await createEnabled("SharePoint Folders Only");
    const tplApi = caller(admin).orderFolderTemplate;
    const tplState = await tplApi.get();
    await tplApi.save({
      expectedVersion: tplState.version,
      folders: [],
      extraConnectionPublicIds: [foldersOnlyConn.publicId],
      expectedExtraDestinationVersions: [{
        connectionPublicId: foldersOnlyConn.publicId,
        destinationVersion: tplState.connections.find((c) => c.publicId === foldersOnlyConn.publicId)!.destinationVersion,
      }],
    });

    await testDb.db.transaction((tx) => getChange()({ kind: "created", orderId: 1, orderPublicId: orderId }, tx));
    await h.jobs.runAll(ENSURE_ORDER_FOLDERS_JOB);
    expect(graph.findByPath(graph.libraryDrive, [...orderRoot, "Phase 0_ New Order Payment Received"])).toMatchObject({ folder: true });

    const docId = await addSourceFile({ displayName: "ZeusIntake.pdf", stageKey: null, statusKey: "payment_received" });
    const noteId = await addSourceFile({ displayName: "IceQueenSpecs.pdf", stageKey: null, statusKey: "payment_received" });
    Object.assign(h.services.files, {
      listOrderFilesForSync: async () => [docId, noteId].map((id) => {
        const f = files.get(id)!;
        return {
          filePublicId: id, displayName: f.displayName, contentType: f.contentType,
          statusKey: f.statusKey, slotKey: f.slotKey, stageKey: f.stageKey,
          conversionState: f.conversionState, sourceAvailable: true, createdAt: f.createdAt,
        };
      }),
    });

    await testDb.db.transaction(async (tx) => {
      await storage.stageOrderFile(docId, tx, { orderPublicId: orderId });
      await storage.stageOrderFile(noteId, tx, { orderPublicId: orderId });
    });
    await h.jobs.runAll(ORDER_FILE_COPY_JOB);
    await h.jobs.runAll(copyJob);
    expect([...graph.libraryDrive.items.values()].filter((i) => !i.folder)).toHaveLength(0);

    const forOrderView = await caller(admin).copies.forOrder({ orderPublicId: orderId });
    expect(forOrderView.hasSharePoint).toBe(true);
    expect(forOrderView.hasAssignedConnection).toBe(false);

    const view = await caller(admin).copies.liveFiles({ orderPublicId: orderId });
    expect(view.hasSharePoint).toBe(true);
    expect(view.hasAssignedConnection).toBe(false);
    expect(view.summary).toEqual({
      totalFiles: 2,
      copiedFiles: 0,
      inProgressFiles: 0,
      attentionFiles: 2,
      foldersOnlyConnections: 1,
    });
    expect(view.items).toHaveLength(2);
    for (const row of view.items) {
      expect(row).toMatchObject({
        route: "order_folders",
        connectionPublicId: foldersOnlyConn.publicId,
        connectionName: "SharePoint Folders Only",
        state: "not_copied",
        reason: FOLDERS_ONLY_REASON,
        canRetry: false,
        canCopyNow: false,
      });
    }

    await expect(
      caller(admin).copies.copyNow({
        orderPublicId: orderId,
        filePublicId: docId,
        connectionPublicId: foldersOnlyConn.publicId,
        route: "order_files",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT", cause: { reasonCode: "COPY_RETRY_UNAVAILABLE" } });
    expect([...graph.libraryDrive.items.values()].filter((i) => !i.folder)).toHaveLength(0);
  });

  it("surfaces plain-language egress-preset and pending-conversion reasons, enforces files.manage on liveFiles/copyNow, and audits Retry / Copy now without hashing under locks (R4, R5, R6, R7)", async () => {
    const derivedWorkflow: FolderPlanDefinition = {
      phases: [{ key: "p0", label: "Phase 0: New Order Payment Received" }],
      states: [{ key: "payment_received", label: "Payment Received", customerLabel: "Payment Received", kind: "initial", phase: "p0" }],
    };
    const { getChange } = wireWorkflow(derivedWorkflow);
    Object.assign(h.services.orders, { stages: { async getOrderStageFileSync() { return null; } } });
    await storage.init?.();
    // Match real Graph transport (`supportsRawBody = false`) so every file upload uses an upload session (`kind: "upload"`).
    (graph as { supportsRawBody?: boolean }).supportsRawBody = false;

    // Unstaged file uploaded BEFORE SharePoint order_files destination was assigned ("Copy now" candidate).
    const preAssignedId = await addSourceFile({ displayName: "UploadedBeforeAssignment.pdf", stageKey: null, statusKey: "payment_received" });

    const conn = await createEnabled("SharePoint Order Files");
    await storage.assignments.set(admin, { purpose: "order_files", connectionPublicIds: [conn.publicId] });

    // File 1 succeeds while upload preset is allowed.
    const copiedId = await addSourceFile({ displayName: "SignedAgreement.pdf", stageKey: null, statusKey: "payment_received" });
    await testDb.db.transaction((tx) => storage.stageOrderFile(copiedId, tx, { orderPublicId: orderId }));
    await h.jobs.runAll(ORDER_FILE_COPY_JOB);

    // Block outbound upload hosts (simulating `microsoft_graph_upload` preset off while `microsoft_graph` API preset stays on).
    let uploadBlocked = true;
    graph.intercept(({ kind, method }) => {
      if (uploadBlocked && kind === "upload" && method === "PUT") {
        throw new GraphTransportError("EGRESS_DENIED", false);
      }
      return undefined;
    });

    // Folder creation over Graph API STILL succeeds while file upload is blocked (R6).
    await testDb.db.transaction((tx) => getChange()({ kind: "created", orderId: 1, orderPublicId: orderId }, tx));
    await h.jobs.runAll(ENSURE_ORDER_FOLDERS_JOB);
    expect(graph.findByPath(graph.libraryDrive, [...orderRoot, "Phase 0_ New Order Payment Received"])).toMatchObject({ folder: true });

    // File 2 fails with STORAGE_EGRESS_DENIED across retries.
    const blockedUploadId = await addSourceFile({ displayName: "BlockedByEgress.pdf", stageKey: null, statusKey: "payment_received" });
    await testDb.db.transaction((tx) => storage.stageOrderFile(blockedUploadId, tx, { orderPublicId: orderId }));
    const blockedJobId = h.jobs.enqueued.find((j) => j.type === ORDER_FILE_COPY_JOB)!.jobId;
    for (let i = 0; i < 6; i++) await h.jobs.runAll(ORDER_FILE_COPY_JOB);
    await testDb.db.insert(jobRuns).values({
      publicId: blockedJobId, type: ORDER_FILE_COPY_JOB, state: "failed", correlationId: "synthetic-egress",
      allowRetry: false, attempt: 6, maxAttempts: 6, runAt: h.clock.now(),
    });

    const liveIds = [copiedId, blockedUploadId, preAssignedId];
    Object.assign(h.services.files, {
      listOrderFilesForSync: async () => liveIds.map((id) => {
        const f = files.get(id)!;
        return {
          filePublicId: id, displayName: f.displayName, contentType: f.contentType,
          statusKey: f.statusKey, slotKey: f.slotKey, stageKey: f.stageKey,
          conversionState: f.conversionState, sourceAvailable: true, createdAt: f.createdAt,
        };
      }),
    });

    // Sync tab liveFiles reports "1 of 3 copied" (1 synced, 2 attention: 1 egress failure + 1 never copied) with zero paths/keys/tenant names.
    const beforeFix = await caller(admin).copies.liveFiles({ orderPublicId: orderId });
    expect(beforeFix.summary).toEqual({
      totalFiles: 3,
      copiedFiles: 1,
      inProgressFiles: 0,
      attentionFiles: 2,
      foldersOnlyConnections: 0,
    });
    const egressRow = beforeFix.items.find((r) => r.filePublicId === blockedUploadId);
    expect(egressRow).toMatchObject({
      state: "failed",
      reasonCode: "STORAGE_EGRESS_DENIED",
      canRetry: true,
      canCopyNow: false,
    });
    expect(egressRow?.reason).toBe(
      "Files can't be copied to Microsoft 365 because Microsoft 365 file uploads are switched off. An administrator can turn them on in Integrations → Outbound connections. Folders can still be created.",
    );

    const notCopiedRow = beforeFix.items.find((r) => r.filePublicId === preAssignedId);
    expect(notCopiedRow).toMatchObject({
      route: "order_files",
      connectionPublicId: conn.publicId,
      state: "not_copied",
      canRetry: false,
      canCopyNow: true,
    });
    const serializedLiveFiles = JSON.stringify(beforeFix);
    expect(serializedLiveFiles).not.toContain("targetPath");
    expect(serializedLiveFiles).not.toContain("storageKey");
    expect(serializedLiveFiles).not.toContain("contoso");
    expect(serializedLiveFiles).not.toContain("Phase 0_ New Order Payment Received/");

    // Router capability guards: 403 FORBIDDEN for customer sessions and for staff sessions without files.manage,
    // and legacy copies.forOrder (`orders.read_all`) withholds targetPath when files.manage is absent.
    const adminHistory = await caller(admin).copies.forOrder({ orderPublicId: orderId });
    expect(adminHistory.items.find((r) => r.filePublicId === copiedId)?.targetPath).toContain("Phase 0_ New Order Payment Received/");

    await expect(
      caller(fakePrincipal({ role: "customer" })).copies.liveFiles({ orderPublicId: orderId }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      caller(fakePrincipal({ role: "customer" })).copies.copyNow({
        orderPublicId: orderId, filePublicId: preAssignedId, connectionPublicId: conn.publicId, route: "order_files",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const staffSet = ROLE_CAPABILITIES.staff as Set<Capability>;
    const staffUser = fakePrincipal({ role: "staff" });
    staffSet.delete("files.manage");
    try {
      const restrictedHistory = await caller(staffUser).copies.forOrder({ orderPublicId: orderId });
      expect(restrictedHistory.items.length).toBeGreaterThan(0);
      expect(restrictedHistory.items.every((r) => r.targetPath === null)).toBe(true);
      await expect(
        caller(staffUser).copies.liveFiles({ orderPublicId: orderId }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        caller(staffUser).copies.copyNow({
          orderPublicId: orderId, filePublicId: preAssignedId, connectionPublicId: conn.publicId, route: "order_files",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      staffSet.add("files.manage");
    }

    // Superseded file version (`currentVersion: false`) is refused by Copy now.
    files.get(preAssignedId)!.currentVersion = false;
    await expect(
      caller(admin).copies.copyNow({
        orderPublicId: orderId, filePublicId: preAssignedId, connectionPublicId: conn.publicId, route: "order_files",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT", cause: { reasonCode: "COPY_RETRY_UNAVAILABLE" } });
    files.get(preAssignedId)!.currentVersion = true;

    // Re-enable upload preset: Retry the failed attempt + concurrent "Copy now" on exact target without full-object hashing (`storage.stat`) during admission.
    h.services.jobAdmin = { canReplaceFailedOutboxJob: async () => true } as unknown as TestHarness["services"]["jobAdmin"];
    uploadBlocked = false;
    const statSpy = vi.spyOn(h.storage, "stat");
    await expect(
      caller(admin).copies.retryOrderFile({ orderPublicId: orderId, publicId: egressRow!.attemptPublicId! }),
    ).resolves.toEqual({ queued: true });

    const [raceA, raceB] = await Promise.allSettled([
      caller(admin).copies.copyNow({
        orderPublicId: orderId, filePublicId: preAssignedId, connectionPublicId: conn.publicId, route: "order_files",
      }),
      caller(admin).copies.copyNow({
        orderPublicId: orderId, filePublicId: preAssignedId, connectionPublicId: conn.publicId, route: "order_files",
      }),
    ]);
    expect([raceA.status, raceB.status].sort()).toEqual(["fulfilled", "rejected"]);
    expect(statSpy).not.toHaveBeenCalled();
    statSpy.mockRestore();

    expect(
      h.audit.named("order.file.copy.retry_queued").map((e) => e.resource?.publicId),
    ).toEqual(expect.arrayContaining([blockedUploadId, preAssignedId]));

    await h.jobs.runAll(ORDER_FILE_COPY_JOB);
    const phaseDir = [...orderRoot, "Phase 0_ New Order Payment Received"];
    expect(graph.findByPath(graph.libraryDrive, [...phaseDir, `SignedAgreement - ${copiedId}.pdf`])?.folder).toBe(false);
    expect(graph.findByPath(graph.libraryDrive, [...phaseDir, `BlockedByEgress - ${blockedUploadId}.pdf`])?.folder).toBe(false);
    expect(graph.findByPath(graph.libraryDrive, [...phaseDir, `UploadedBeforeAssignment - ${preAssignedId}.pdf`])?.folder).toBe(false);

    const afterFix = await caller(admin).copies.liveFiles({ orderPublicId: orderId });
    expect(afterFix.summary).toEqual({
      totalFiles: 3,
      copiedFiles: 3,
      inProgressFiles: 0,
      attentionFiles: 0,
      foldersOnlyConnections: 0,
    });

    // Recording still converting surfaces "Waiting for audio conversion" and counts as in-progress, not copied.
    const convertingAudioId = await addSourceFile({
      displayName: "IntakeVoice (unconverted).wav", contentType: "audio/wav", extension: "wav",
      conversionState: "converting", stageKey: null, statusKey: "payment_received",
    });
    liveIds.push(convertingAudioId);
    await testDb.db.transaction((tx) => storage.stageOrderFile(convertingAudioId, tx, { orderPublicId: orderId }));
    await h.jobs.runAll(ORDER_FILE_COPY_JOB);
    const withConverting = await caller(admin).copies.liveFiles({ orderPublicId: orderId });
    expect(withConverting.summary).toEqual({
      totalFiles: 4,
      copiedFiles: 3,
      inProgressFiles: 1,
      attentionFiles: 0,
      foldersOnlyConnections: 0,
    });
    expect(withConverting.items.some((r) => r.filePublicId === convertingAudioId && r.state === "waiting_conversion" && r.reason === WAITING_CONVERSION_REASON)).toBe(true);
  });

  it("replaces trashed Route A copy intents with a distinct copyPublicId and fences stale pre-trash jobs from consuming Copy now (HIGH)", async () => {
    wireWorkflow({
      phases: [{ key: "p0", label: "Phase 0: New Order Payment Received" }],
      states: [{ key: "payment_received", label: "Payment Received", customerLabel: "Payment Received", kind: "initial", phase: "p0" }],
    });
    Object.assign(h.services.orders, { stages: { async getOrderStageFileSync() { return null; } } });
    await storage.init?.();

    const conn = await createEnabled("SharePoint Order Files");
    await storage.assignments.set(admin, { purpose: "order_files", connectionPublicIds: [conn.publicId] });

    const docId = await addSourceFile({ displayName: "RestoredOrderDoc.pdf", stageKey: null, statusKey: "payment_received" });
    await testDb.db.transaction((tx) => storage.stageOrderFile(docId, tx, { orderPublicId: orderId }));
    expect(h.jobs.enqueued).toHaveLength(1);
    const stalePreTrashJob = h.jobs.enqueued.shift()!;
    const [originalRow] = await testDb.db.select().from(storageFileCopies).where(eq(storageFileCopies.filePublicId, docId));
    expect(originalRow?.state).toBe("queued");

    // Simulate order trash marking untouched queued copy as skipped (`COPY_TRASHED`) without canceling the queued outbox job, followed by restore.
    await testDb.db.update(storageFileCopies)
      .set({ state: "skipped", reasonCode: COPY_TRASHED, finishedAt: h.clock.now(), updatedAt: h.clock.now() })
      .where(eq(storageFileCopies.id, originalRow!.id));

    await expect(
      caller(admin).copies.copyNow({
        orderPublicId: orderId, filePublicId: docId, connectionPublicId: conn.publicId, route: "order_files",
      }),
    ).resolves.toEqual({ queued: true });
    expect(h.jobs.enqueued).toHaveLength(1);
    const freshCopyNowJob = h.jobs.enqueued.shift()!;
    const [replacedRow] = await testDb.db.select().from(storageFileCopies).where(eq(storageFileCopies.filePublicId, docId));
    expect(replacedRow?.publicId).not.toBe(originalRow!.publicId);
    expect(replacedRow?.state).toBe("queued");

    // Wake the stale pre-trash job FIRST (with old correlationId): it must no-op without uploading or touching the fresh copy row.
    h.jobs.enqueued.push(stalePreTrashJob);
    expect(await h.jobs.runAll(ORDER_FILE_COPY_JOB)).toEqual([{ outcome: "completed" }]);
    expect([...graph.libraryDrive.items.values()].filter((i) => !i.folder)).toHaveLength(0);
    const [afterStaleJob] = await testDb.db.select().from(storageFileCopies).where(eq(storageFileCopies.filePublicId, docId));
    expect(afterStaleJob?.publicId).toBe(replacedRow!.publicId);
    expect(afterStaleJob?.state).toBe("queued");

    // Now run the fresh Copy now job: it uploads cleanly under the operator's request correlation.
    h.jobs.enqueued.push(freshCopyNowJob);
    expect(await h.jobs.runAll(ORDER_FILE_COPY_JOB)).toEqual([{ outcome: "completed", safeCounts: { files: 1, digestVerified: 1 } }]);
    expect(
      graph.findByPath(graph.libraryDrive, [...orderRoot, "Phase 0_ New Order Payment Received", `RestoredOrderDoc - ${docId}.pdf`])?.folder,
    ).toBe(false);
  });

  it("acquires source/order locks before copy FOR UPDATE everywhere and enforces current customer-visible version pre-wire on Copy now", async () => {
    wireWorkflow({
      phases: [{ key: "p0", label: "Phase 0: New Order Payment Received" }],
      states: [{ key: "payment_received", label: "Payment Received", customerLabel: "Payment Received", kind: "initial", phase: "p0" }],
    });
    Object.assign(h.services.orders, { stages: { async getOrderStageFileSync() { return null; } } });
    await storage.init?.();

    const conn = await createEnabled("SharePoint Order Files");
    const docOkId = await addSourceFile({ displayName: "LockOrderDoc.pdf", stageKey: null, statusKey: "payment_received" });
    const docSupersededId = await addSourceFile({ displayName: "SupersededPreWire.pdf", stageKey: null, statusKey: "payment_received" });
    await storage.assignments.set(admin, { purpose: "order_files", connectionPublicIds: [conn.publicId] });

    // Record lock acquisition order `(source -> copy_for_update)` inside every DB transaction.
    const txEvents = new WeakMap<object, ("source" | "copy_for_update")[]>();
    const recordedTxSequences: ("source" | "copy_for_update")[][] = [];
    const origGetSource = h.services.files.getOrderFileCopySource.bind(h.services.files);
    let supersedeOnNextPreWire = false;
    Object.assign(h.services.files, {
      getOrderFileCopySource: async (id: string, tx?: unknown) => {
        if (tx && typeof tx === "object") txEvents.get(tx)?.push("source");
        if (id === docSupersededId && supersedeOnNextPreWire) {
          files.get(docSupersededId)!.currentVersion = false;
        }
        return origGetSource(id, tx as never);
      },
    });

    const origTransaction = h.deps.db.transaction.bind(h.deps.db);
    const txSpy = vi.spyOn(h.deps.db, "transaction").mockImplementation((async (run: (tx: never) => Promise<unknown>, opts?: unknown) => {
      return origTransaction(async (tx) => {
        const seq: ("source" | "copy_for_update")[] = [];
        recordedTxSequences.push(seq);
        const origSelect = tx.select.bind(tx);
        const proxyTx = new Proxy(tx, {
          get(target, prop, receiver) {
            if (prop !== "select") return Reflect.get(target, prop, receiver);
            return (...selectArgs: Parameters<typeof origSelect>) => {
              const builder = origSelect(...selectArgs);
              const origFrom = builder.from.bind(builder);
              builder.from = ((table: unknown) => {
                const query = origFrom(table as never);
                if (table === storageFileCopies && typeof query.for === "function") {
                  const origFor = query.for.bind(query);
                  query.for = ((strength: unknown, ...rest: unknown[]) => {
                    const lockedQuery = origFor(strength as never, ...(rest as []));
                    if (strength === "update") {
                      const origThen = lockedQuery.then.bind(lockedQuery);
                      lockedQuery.then = ((onFulfilled?: unknown, onRejected?: unknown) => {
                        seq.push("copy_for_update");
                        return origThen(onFulfilled as never, onRejected as never);
                      }) as typeof lockedQuery.then;
                    }
                    return lockedQuery;
                  }) as typeof query.for;
                }
                return query;
              }) as typeof builder.from;
              return builder;
            };
          },
        });
        txEvents.set(proxyTx as object, seq);
        return run(proxyTx as never);
      }, opts as never);
    }) as typeof h.deps.db.transaction);

    try {
      // 1. Copy now + successful worker transfer: every transaction touching both acquires source/order BEFORE copy FOR UPDATE.
      await caller(admin).copies.copyNow({
        orderPublicId: orderId, filePublicId: docOkId, connectionPublicId: conn.publicId, route: "order_files",
      });
      expect(await h.jobs.runAll(ORDER_FILE_COPY_JOB)).toEqual([{ outcome: "completed", safeCounts: { files: 1, digestVerified: 1 } }]);

      const jointSequences = recordedTxSequences.filter((s) => s.includes("source") && s.includes("copy_for_update"));
      // Admission (`copyNow`), worker preflight, and worker `beforeWrite` (`assertSourceCurrent`) must all acquire source -> copy_for_update.
      expect(jointSequences.length).toBeGreaterThanOrEqual(3);
      for (const seq of jointSequences) {
        expect(seq.indexOf("source")).toBeLessThan(seq.indexOf("copy_for_update"));
      }
      for (const seq of recordedTxSequences) {
        const copyIdx = seq.indexOf("copy_for_update");
        const lastSourceIdx = seq.lastIndexOf("source");
        if (copyIdx !== -1 && lastSourceIdx !== -1) {
          expect(lastSourceIdx).toBeLessThan(copyIdx);
        }
      }

      // 2. Manual Copy now enforces "current customer-visible version only" pre-wire too, marking superseded rows skipped with plain-language reason.
      await caller(admin).copies.copyNow({
        orderPublicId: orderId, filePublicId: docSupersededId, connectionPublicId: conn.publicId, route: "order_files",
      });
      recordedTxSequences.length = 0;
      // Let admission pass, then flip `currentVersion = false` during worker execution so pre-wire catches it.
      let sourceReads = 0;
      Object.assign(h.services.files, {
        getOrderFileCopySource: async (id: string, tx?: unknown) => {
          if (tx && typeof tx === "object") txEvents.get(tx)?.push("source");
          if (id === docSupersededId) {
            sourceReads += 1;
            if (sourceReads >= 2) files.get(docSupersededId)!.currentVersion = false;
          }
          return origGetSource(id, tx as never);
        },
      });
      supersedeOnNextPreWire = false;

      expect(await h.jobs.runAll(ORDER_FILE_COPY_JOB)).toEqual([{ outcome: "completed", safeCounts: { skipped: 1 } }]);
      expect(
        graph.findByPath(graph.libraryDrive, [...orderRoot, "Phase 0_ New Order Payment Received", `SupersededPreWire - ${docSupersededId}.pdf`]),
      ).toBeNull();
      const [supersededCopy] = await testDb.db.select().from(storageFileCopies).where(eq(storageFileCopies.filePublicId, docSupersededId));
      expect(supersededCopy).toMatchObject({ state: "skipped", reasonCode: "STORAGE_COPY_SOURCE_INACTIVE" });
      // Failure write (`catch`) must NOT acquire late source/order locks.
      expect(recordedTxSequences.at(-1)).toEqual(["copy_for_update"]);

      const history = await caller(admin).copies.forOrder({ orderPublicId: orderId });
      const supersededAttempt = history.items.find((r) => r.filePublicId === docSupersededId);
      expect(supersededAttempt).toMatchObject({
        state: "not_written",
        errorCode: "STORAGE_COPY_SOURCE_INACTIVE",
        reason: "This file was replaced or deleted, so it is no longer copied.",
      });
    } finally {
      txSpy.mockRestore();
    }

    // Restore unmodified getOrderFileCopySource after the pre-wire supersession hook.
    Object.assign(h.services.files, { getOrderFileCopySource: origGetSource });

    // 3. Route A replacement-job chain: Copy now fails retryably (`STORAGE_EGRESS_DENIED`) -> Route A Retry (`retryOrderFile`) -> newer version uploaded -> worker skips.
    (graph as { supportsRawBody?: boolean }).supportsRawBody = false;
    let blockUpload = true;
    let blockCreateUploadSession = false;
    graph.intercept(({ kind, method, path }) => {
      if (blockCreateUploadSession && method === "POST" && path.includes("createUploadSession")) {
        throw new GraphTransportError("EGRESS_DENIED", false);
      }
      if (blockUpload && kind === "upload" && method === "PUT") {
        throw new GraphTransportError("EGRESS_DENIED", false);
      }
      return undefined;
    });
    const retryChainFileId = await addSourceFile({ displayName: "RetryChainDoc.pdf", stageKey: null, statusKey: "payment_received" });
    await caller(admin).copies.copyNow({
      orderPublicId: orderId, filePublicId: retryChainFileId, connectionPublicId: conn.publicId, route: "order_files",
    });
    const copyNowJobId = h.jobs.enqueued.find((j) => j.type === ORDER_FILE_COPY_JOB)!.jobId;
    for (let i = 0; i < 6; i++) await h.jobs.runAll(ORDER_FILE_COPY_JOB);
    await testDb.db.insert(jobRuns).values({
      publicId: copyNowJobId, type: ORDER_FILE_COPY_JOB, state: "failed", correlationId: "copy-now-req",
      allowRetry: false, attempt: 6, maxAttempts: 6, runAt: h.clock.now(),
    });
    h.services.jobAdmin = { canReplaceFailedOutboxJob: async () => true } as unknown as TestHarness["services"]["jobAdmin"];
    blockUpload = false;
    const failedAttempt = (await caller(admin).copies.forOrder({ orderPublicId: orderId })).items.find(
      (r) => r.filePublicId === retryChainFileId && r.errorCode === "STORAGE_EGRESS_DENIED",
    );
    expect(failedAttempt).toBeDefined();
    await caller(admin).copies.retryOrderFile({ orderPublicId: orderId, publicId: failedAttempt!.publicId });
    // Newer version uploaded after Route A Retry was queued -> replacement worker still skips!
    files.get(retryChainFileId)!.currentVersion = false;
    expect(await h.jobs.runAll(ORDER_FILE_COPY_JOB)).toEqual([{ outcome: "completed", safeCounts: { skipped: 1 } }]);
    expect(
      graph.findByPath(graph.libraryDrive, [...orderRoot, "Phase 0_ New Order Payment Received", `RetryChainDoc - ${retryChainFileId}.pdf`]),
    ).toBeNull();
    const [retryChainCopy] = await testDb.db.select().from(storageFileCopies).where(eq(storageFileCopies.filePublicId, retryChainFileId));
    expect(retryChainCopy).toMatchObject({ state: "skipped", reasonCode: "STORAGE_COPY_SOURCE_INACTIVE" });

    // 4. Upload-time automatic job remains exempt (`uploadOrigin: true` at the single upload enqueue site).
    const uploadTimeId = await addSourceFile({ displayName: "OriginalUploadDoc.pdf", stageKey: null, statusKey: "payment_received" });
    await testDb.db.transaction((tx) => storage.stageOrderFile(uploadTimeId, tx, { orderPublicId: orderId }));
    files.get(uploadTimeId)!.currentVersion = false;
    expect(await h.jobs.runAll(ORDER_FILE_COPY_JOB)).toEqual([{ outcome: "completed", safeCounts: { files: 1, digestVerified: 1 } }]);
    expect(
      graph.findByPath(graph.libraryDrive, [...orderRoot, "Phase 0_ New Order Payment Received", `OriginalUploadDoc - ${uploadTimeId}.pdf`])?.folder,
    ).toBe(false);

    // 5. Route B (`phase_files`) preexisting unsealed failed/blocked row -> Copy now -> generic resync replaces job -> newer version uploaded -> worker still gated!
    const secondDrive = graph.addDrive("Phase Sync library", "documentLibrary", "https://contoso.sharepoint.com/sites/Ops/PhaseSync");
    const managedConn = await approve("phase_files", secondDrive.id);
    const stagePlan = {
      key: "p0",
      folders: DEFAULT_STAGE_FOLDERS,
      fileSync: { originals: managedConn.publicId, conversionStaging: null, intakeDelivery: null },
    };
    Object.assign(h.services.orders, {
      stages: { async getOrderStageFileSync({ stageKey }: { stageKey: string }) { return stageKey === "p0" ? stagePlan : null; } },
    });
    Object.assign(h.services.files, {
      getOrderFileCopySource: origGetSource,
      listOrderFilesForSync: async () => [],
      listOrderFileCopyCandidates: async () => [],
    });

    // Step 5a: upload-time automatic staging creates an unsealed Route B row, which stops under blocked upload.
    blockCreateUploadSession = true;
    const managedUnsealedId = await addSourceFile({ displayName: "ManagedPreexistingUnsealed.pdf", stageKey: "p0", statusKey: "payment_received" });
    await testDb.db.transaction((tx) => storage.stageOrderFile(managedUnsealedId, tx, { orderPublicId: orderId }));
    const initialUploadManagedJobId = h.jobs.enqueued.find((j) => j.type === copyJob)!.jobId;
    expect(await h.jobs.runAll(copyJob)).toEqual([
      { outcome: "failed", reasonCode: "STORAGE_FILE_SYNC_EGRESS_DENIED", retryable: false },
    ]);
    await testDb.db.insert(jobRuns).values({
      publicId: initialUploadManagedJobId, type: copyJob, state: "failed", correlationId: "upload-initial",
      allowRetry: false, attempt: 1, maxAttempts: 1, runAt: h.clock.now(),
    });

    // Step 5b: Copy now queues a retry on that preexisting unsealed row; let it stop once too so generic resync can replace the job.
    await caller(admin).copies.copyNow({
      orderPublicId: orderId,
      filePublicId: managedUnsealedId,
      connectionPublicId: managedConn.publicId,
      route: "phase_files",
      role: "originals",
    });
    const copyNowManagedJobId = h.jobs.enqueued.find((j) => j.type === copyJob)!.jobId;
    expect(await h.jobs.runAll(copyJob)).toEqual([
      { outcome: "failed", reasonCode: "STORAGE_FILE_SYNC_EGRESS_DENIED", retryable: false },
    ]);
    await testDb.db.insert(jobRuns).values({
      publicId: copyNowManagedJobId, type: copyJob, state: "failed", correlationId: "copy-now-managed",
      allowRetry: false, attempt: 1, maxAttempts: 1, runAt: h.clock.now(),
    });

    // Step 5c: Generic resync replaces the job on the preexisting unsealed row; newer version is uploaded before worker runs -> still gated!
    blockCreateUploadSession = false;
    const resyncScope = { scope: "file" as const, orderPublicId: orderId, filePublicId: managedUnsealedId };
    const preview = await storage.fileSync.previewResync(admin, resyncScope);
    expect(preview.count).toBe(1);
    expect(await storage.fileSync.resync(admin, { scope: resyncScope, previewToken: preview.previewToken }, "generic-resync")).toEqual({ queued: 1 });
    files.get(managedUnsealedId)!.currentVersion = false;
    expect(await h.jobs.runAll(copyJob)).toEqual([
      { outcome: "failed", reasonCode: "STORAGE_COPY_SOURCE_INACTIVE", retryable: false },
    ]);
    const managedView = await caller(admin).fileSync.forOrder({ orderPublicId: orderId });
    expect(managedView.items.find((r) => r.sourcePublicId === managedUnsealedId)).toMatchObject({
      state: "blocked",
      reasonCode: "STORAGE_COPY_SOURCE_INACTIVE",
      reason: "This file was replaced or deleted, so it is no longer copied.",
    });
  });

  it("enforces staff-only upload parity, files.read_all authorization, no Route A fallback when managed owns phase, and blocks tightened visibility", async () => {
    wireWorkflow({
      phases: [
        { key: "p0", label: "Phase 0: New Order Payment Received" },
        { key: "p1", label: "Phase 1: Production" },
        { key: "p2", label: "Phase 2: Intake Only" },
      ],
      states: [
        { key: "payment_received", label: "Payment Received", customerLabel: "Payment Received", kind: "initial", phase: "p0" },
        { key: "production", label: "Production", customerLabel: "Production", kind: "active", phase: "p1" },
        { key: "intake_only", label: "Intake Only", customerLabel: "Intake Only", kind: "active", phase: "p2" },
      ],
    });
    const phaseDrive = graph.addDrive("Phase Originals", "documentLibrary", "https://contoso.sharepoint.com/sites/Ops/PhaseOriginals");
    const intakeDrive = graph.addDrive("Phase Intake", "documentLibrary", "https://contoso.sharepoint.com/sites/Ops/PhaseIntake");
    const originalsConn = await approve("phase_files", phaseDrive.id);
    const intakeConn = await approve("phase_files", intakeDrive.id);
    const routeAConn = await createEnabled("SharePoint Route A");
    await storage.assignments.set(admin, { purpose: "order_files", connectionPublicIds: [routeAConn.publicId] });

    Object.assign(h.services.orders, {
      stages: {
        async getOrderStageFileSync({ stageKey }: { stageKey: string }) {
          if (stageKey === "p1") {
            return {
              key: "p1",
              folders: DEFAULT_STAGE_FOLDERS,
              fileSync: { originals: originalsConn.publicId, conversionStaging: null, intakeDelivery: intakeConn.publicId },
            };
          }
          if (stageKey === "p2") {
            return {
              key: "p2",
              folders: DEFAULT_STAGE_FOLDERS,
              fileSync: { originals: null, conversionStaging: null, intakeDelivery: intakeConn.publicId },
            };
          }
          return { key: stageKey, folders: DEFAULT_STAGE_FOLDERS, fileSync: { ...DEFAULT_STAGE_FILE_SYNC } };
        },
      },
    });
    await storage.init?.();

    const staffNoteRouteA = await addSourceFile({
      displayName: "Ice Queen internal note.pdf",
      stageKey: "p0",
      statusKey: "payment_received",
      visibility: "staff_only",
    });
    const staffNoteManaged = await addSourceFile({
      displayName: "Production internal note.pdf",
      stageKey: "p1",
      statusKey: "production",
      visibility: "staff_only",
    });
    const staffNoteIntakeOnlyPhase = await addSourceFile({
      displayName: "Intake phase internal note.pdf",
      stageKey: "p2",
      statusKey: "intake_only",
      visibility: "staff_only",
    });
    const tightenedDoc = await addSourceFile({
      displayName: "CustomerDocLaterTightened.pdf",
      stageKey: "p0",
      statusKey: "payment_received",
      visibility: "customer_visible",
    });

    const syncList = [staffNoteRouteA, staffNoteManaged, staffNoteIntakeOnlyPhase, tightenedDoc].map((id) => ({
      filePublicId: id,
      displayName: files.get(id)!.displayName,
      contentType: files.get(id)!.contentType,
      statusKey: files.get(id)!.statusKey ?? null,
      slotKey: files.get(id)!.slotKey ?? null,
      stageKey: files.get(id)!.stageKey ?? null,
      conversionState: null,
      sourceAvailable: true,
      createdAt: h.clock.now(),
    }));
    Object.assign(h.services.files, {
      listOrderFilesForSync: async () => syncList.map((f) => ({ ...f })),
      listOrderFileCopyCandidates: async () => [tightenedDoc],
    });

    // 1. Direct unit check on shared predicate without `files.read_all`: staff-only is denied, customer-visible is allowed.
    expect(canQueueManualOrderFileCopy({
      action: "copy_now",
      hasFilesManage: true,
      hasFilesReadAll: false,
      sourceAvailable: true,
      currentVersion: true,
      liveOwnerUserId: 101,
      visibility: "staff_only",
      existingTargetMeta: { status: "absent" },
      priorAutomationOrigin: false,
      hasBlockingJob: false,
      route: "order_files",
      role: null,
      managedOwnsPhase: false,
      allowedManagedRoles: [],
      targetAssigned: true,
      connectionReady: true,
      targetPathValid: true,
      rowStateActionable: true,
    })).toBe(false);

    // 2. End-to-end check: a staff principal with `files.manage` + `orders.read_all` WITHOUT `files.read_all` cannot see or copy staff-only files.
    const staffUser = fakePrincipal({ role: "staff", userId: 402 });
    const staffCapSet = ROLE_CAPABILITIES.staff as Set<Capability>;
    staffCapSet.delete("files.read_all");
    try {
      const restrictedInventory = await caller(staffUser).copies.liveFiles({ orderPublicId: orderId });
      expect(restrictedInventory.items.map((i) => i.filePublicId)).toEqual([tightenedDoc]);
      await expect(caller(staffUser).copies.copyNow({
        orderPublicId: orderId,
        filePublicId: staffNoteRouteA,
        connectionPublicId: routeAConn.publicId,
        route: "order_files",
      })).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      staffCapSet.add("files.read_all");
    }

    // 3. With `files.manage` + `files.read_all`:
    //    - Route A (`p0`, Do not transfer): staff-only file is Copy-now-able to `order_files`.
    //    - Route B (`p1`, originals + intakeDelivery): staff-only file ONLY exposes `originals`, never `intakeDelivery`.
    //    - Managed phase `p2` (`originals: null, intakeDelivery: intakeConn`): managed owns phase -> `route: "unassigned"`, `canCopyNow: false`, NO fallback to Route A!
    const adminInventory = await caller(admin).copies.liveFiles({ orderPublicId: orderId });
    expect(adminInventory.items.filter((i) => i.filePublicId === staffNoteRouteA)).toMatchObject([
      { route: "order_files", connectionPublicId: routeAConn.publicId, canCopyNow: true, canRetry: false },
    ]);
    expect(adminInventory.items.filter((i) => i.filePublicId === staffNoteManaged)).toMatchObject([
      { route: "phase_files", role: "originals", connectionPublicId: originalsConn.publicId, canCopyNow: true, canRetry: false },
    ]);
    expect(adminInventory.items.filter((i) => i.filePublicId === staffNoteIntakeOnlyPhase)).toMatchObject([
      { route: "unassigned", role: null, connectionPublicId: null, state: "not_copied", reason: NO_DESTINATION_REASON, canCopyNow: false, canRetry: false },
    ]);

    // Reject staff-only Copy now to `intakeDelivery` AND reject fallback to Route A when managed routing owns `p2`.
    await expect(caller(admin).copies.copyNow({
      orderPublicId: orderId,
      filePublicId: staffNoteManaged,
      connectionPublicId: intakeConn.publicId,
      route: "phase_files",
      role: "intakeDelivery",
    })).rejects.toMatchObject({ code: "CONFLICT", message: COPY_ERROR_LOCATION_CHANGED_REASON });
    await expect(caller(admin).copies.copyNow({
      orderPublicId: orderId,
      filePublicId: staffNoteIntakeOnlyPhase,
      connectionPublicId: routeAConn.publicId,
      route: "order_files",
    })).rejects.toMatchObject({ code: "CONFLICT", message: COPY_ERROR_LOCATION_CHANGED_REASON });

    // Accept staff-only Copy now on Route A (`order_files`) and Route B (`originals`), delivering to upload-equivalent folders!
    expect(await caller(admin).copies.copyNow({
      orderPublicId: orderId,
      filePublicId: staffNoteRouteA,
      connectionPublicId: routeAConn.publicId,
      route: "order_files",
    })).toEqual({ queued: true });
    expect(await h.jobs.runAll(ORDER_FILE_COPY_JOB)).toEqual([{ outcome: "completed", safeCounts: { files: 1, digestVerified: 1 } }]);
    expect(
      graph.findByPath(graph.libraryDrive, [...orderRoot, "Phase 0_ New Order Payment Received", `Ice Queen internal note - ${staffNoteRouteA}.pdf`])?.folder,
    ).toBe(false);

    // Let Route B `originals` fail once first to verify bulk resync/automation skip staff-only, while per-file Retry succeeds!
    let blockManagedOriginals = true;
    graph.intercept(({ method }) => {
      if (blockManagedOriginals && method === "POST") throw new GraphTransportError("EGRESS_DENIED", false);
      return undefined;
    });
    expect(await caller(admin).copies.copyNow({
      orderPublicId: orderId,
      filePublicId: staffNoteManaged,
      connectionPublicId: originalsConn.publicId,
      route: "phase_files",
      role: "originals",
    })).toEqual({ queued: true });
    const failedManagedJobId = h.jobs.enqueued.find((j) => j.type === copyJob)!.jobId;
    expect(await h.jobs.runAll(copyJob)).toEqual([
      { outcome: "failed", reasonCode: "STORAGE_FILE_SYNC_EGRESS_DENIED", retryable: false },
    ]);
    await testDb.db.insert(jobRuns).values({
      publicId: failedManagedJobId, type: copyJob, state: "failed", correlationId: "staff-managed-1",
      allowRetry: false, attempt: 1, maxAttempts: 1, runAt: h.clock.now(),
    });
    blockManagedOriginals = false;

    // Bulk `previewResync` / `resync` and `stageOrderFilesForAutomation` must NOT touch `staff_only` rows!
    const orderPreview = await storage.fileSync.previewResync(admin, { scope: "order", orderPublicId: orderId });
    expect(orderPreview.count).toBe(0);
    const autoManaged = await storage.fileSync.stageFileForAutomation(staffNoteManaged, orderId, testDb.db as never, {
      correlationId: "automation:01J00000000000000000000001",
    });
    expect(autoManaged).toEqual({ handled: true, queued: 0 });

    // Explicit per-file Retry (via `copyNow` on `originals`) succeeds!
    const retryInv = await caller(admin).copies.liveFiles({ orderPublicId: orderId });
    expect(retryInv.items.find((i) => i.filePublicId === staffNoteManaged)).toMatchObject({
      state: "failed",
      canRetry: true,
      canCopyNow: false,
    });
    expect(await caller(admin).copies.copyNow({
      orderPublicId: orderId,
      filePublicId: staffNoteManaged,
      connectionPublicId: originalsConn.publicId,
      route: "phase_files",
      role: "originals",
    })).toEqual({ queued: true });
    expect(await h.jobs.runAll(copyJob)).toMatchObject([{ outcome: "completed" }]);
    const expectedManagedFolder = [...orderRoot, "p1", "Docs"];
    expect(
      graph.findByPath(phaseDrive, [...expectedManagedFolder, `Production internal note - originals - ${staffNoteManaged}.pdf`])?.folder,
    ).toBe(false);
    // Upload-time parity check: an upload-time `staff_only` file on `p1` lands in the exact same folder and `originals` role, never `intakeDelivery`.
    const staffUploadParity = await addSourceFile({
      displayName: "UploadParityNote.pdf",
      stageKey: "p1",
      statusKey: "production",
      visibility: "staff_only",
    });
    await testDb.db.transaction((tx) => storage.stageOrderFile(staffUploadParity, tx, { orderPublicId: orderId }));
    expect(await h.jobs.runAll(copyJob)).toMatchObject([{ outcome: "completed" }]);
    expect(
      graph.findByPath(phaseDrive, [...expectedManagedFolder, `UploadParityNote - originals - ${staffUploadParity}.pdf`])?.folder,
    ).toBe(false);
    expect([...intakeDrive.items.values()].filter((i) => !i.folder)).toHaveLength(0);

    // 4. Visibility tightening (`customer_visible -> staff_only`) blocks prior customer-visible intent at worker preflight AND manual Retry!
    expect(await caller(admin).copies.copyNow({
      orderPublicId: orderId,
      filePublicId: tightenedDoc,
      connectionPublicId: routeAConn.publicId,
      route: "order_files",
    })).toEqual({ queued: true });
    files.get(tightenedDoc)!.visibility = "staff_only";
    expect(await h.jobs.runAll(ORDER_FILE_COPY_JOB)).toEqual([{ outcome: "completed", safeCounts: { skipped: 1 } }]);
    const afterTightenInv = await caller(admin).copies.liveFiles({ orderPublicId: orderId });
    expect(afterTightenInv.items.find((i) => i.filePublicId === tightenedDoc)).toMatchObject({
      state: "failed",
      reasonCode: "STORAGE_COPY_SOURCE_INACTIVE",
      canRetry: false,
      canCopyNow: false,
    });
    await expect(caller(admin).copies.copyNow({
      orderPublicId: orderId,
      filePublicId: tightenedDoc,
      connectionPublicId: routeAConn.publicId,
      route: "order_files",
    })).rejects.toMatchObject({ code: "CONFLICT", message: COPY_ERROR_VISIBILITY_CHANGED_REASON });
  });

  it("reports specific connection cause codes/sentences, plain-language 409 messages, and guarantees every actionable liveFiles row is accepted by copyNow/retryOrderFile", async () => {
    wireWorkflow({
      phases: [
        { key: "p0", label: "Phase 0: New Order Payment Received" },
        { key: "p1", label: "Phase 1: Production" },
      ],
      states: [
        { key: "payment_received", label: "Payment Received", customerLabel: "Payment Received", kind: "initial", phase: "p0" },
        { key: "production", label: "Production", customerLabel: "Production", kind: "active", phase: "p1" },
      ],
    });
    Object.assign(h.services.orders, { stages: { async getOrderStageFileSync() { return null; } } });
    await storage.init?.();

    // 1. Connection enabled in DB (`enabled = true`), not connected to Microsoft 365 (`oauthConnected = false, credentialsEnc = null`).
    const unconnectedSharePoint = await createEnabled("Unconnected SharePoint");
    await testDb.db.update(storageConnections)
      .set({ enabled: true, oauthConnected: false, credentialsEnc: null })
      .where(eq(storageConnections.publicId, unconnectedSharePoint.publicId));
    await storage.assignments.set(admin, { purpose: "order_files", connectionPublicIds: [unconnectedSharePoint.publicId] });

    const customerDoc = await addSourceFile({ displayName: "OrderSummary.pdf", stageKey: null, statusKey: "payment_received", visibility: "customer_visible" });
    const staffDoc = await addSourceFile({ displayName: "Ice Queen internal note.pdf", stageKey: null, statusKey: "payment_received", visibility: "staff_only" });
    const supersededDoc = await addSourceFile({ displayName: "OldDraft.pdf", stageKey: null, statusKey: "payment_received", visibility: "customer_visible" });
    const convertingAudio = await addSourceFile({
      displayName: "IntakeVoice.m4a", contentType: "audio/mp4", extension: "m4a",
      stageKey: null, statusKey: "payment_received", visibility: "customer_visible",
    });

    const syncList = [
      { id: customerDoc, conversionState: null as string | null },
      { id: staffDoc, conversionState: null },
      { id: supersededDoc, conversionState: null },
      { id: convertingAudio, conversionState: "converting" },
    ];
    Object.assign(h.services.files, {
      listOrderFilesForSync: async () => syncList.map(({ id, conversionState }) => ({
        filePublicId: id,
        displayName: files.get(id)!.displayName,
        contentType: files.get(id)!.contentType,
        statusKey: files.get(id)!.statusKey ?? null,
        slotKey: null,
        stageKey: null,
        conversionState,
        sourceAvailable: true,
        createdAt: h.clock.now(),
      })),
    });

    // Stage upload-time attempt against the unconnected SharePoint connection -> skips with `STORAGE_ASSIGNMENT_INACTIVE`,
    // which `liveFiles` classifies specifically as `STORAGE_CONNECTION_NOT_CONNECTED`!
    await testDb.db.transaction((tx) => storage.stageOrderFile(customerDoc, tx, { orderPublicId: orderId }));
    expect(await h.jobs.runAll(ORDER_FILE_COPY_JOB)).toEqual([{ outcome: "completed", safeCounts: { skipped: 1 } }]);

    const notConnectedInv = await caller(admin).copies.liveFiles({ orderPublicId: orderId });
    expect(notConnectedInv.items.find((i) => i.filePublicId === customerDoc)).toMatchObject({
      state: "failed",
      reasonCode: "STORAGE_CONNECTION_NOT_CONNECTED",
      reason: "This storage location is not connected to Microsoft 365. Connect it under Storage connections, then reload this page to copy the file.",
      canCopyNow: false,
      canRetry: false,
    });
    expect(notConnectedInv.items.find((i) => i.filePublicId === staffDoc)).toMatchObject({
      state: "not_copied",
      reasonCode: "STORAGE_CONNECTION_NOT_CONNECTED",
      reason: "This storage location is not connected to Microsoft 365. Connect it under Storage connections, then reload this page to copy the file.",
      canCopyNow: false,
      canRetry: false,
    });
    await expect(caller(admin).copies.copyNow({
      orderPublicId: orderId,
      filePublicId: customerDoc,
      connectionPublicId: unconnectedSharePoint.publicId,
      route: "order_files",
    })).rejects.toMatchObject({
      code: "CONFLICT",
      message: "This storage location is not connected to Microsoft 365. Connect it under Storage connections, then reload this page to copy the file.",
    });

    // 2. Unassigned connection: remove `unconnectedSharePoint` from `order_files` -> historical attempt shows `STORAGE_CONNECTION_UNASSIGNED`.
    await storage.assignments.set(admin, { purpose: "order_files", connectionPublicIds: [] });
    const unassignedInv = await caller(admin).copies.liveFiles({ orderPublicId: orderId });
    expect(unassignedInv.items.find((i) => i.filePublicId === customerDoc)).toMatchObject({
      state: "failed",
      reasonCode: "STORAGE_CONNECTION_UNASSIGNED",
      reason: "This storage location is no longer assigned to order files. An administrator can assign one under Storage connections.",
      canCopyNow: false,
      canRetry: false,
    });

    // 3. Disabled connection (`enabled = false`, valid credentials): shows `STORAGE_CONNECTION_DISABLED`.
    const connectedSharePoint = await createEnabled("Connected SharePoint");
    await testDb.db.update(storageConnections)
      .set({ enabled: false })
      .where(eq(storageConnections.publicId, connectedSharePoint.publicId));
    await storage.assignments.set(admin, { purpose: "order_files", connectionPublicIds: [connectedSharePoint.publicId] });

    const disabledInv = await caller(admin).copies.liveFiles({ orderPublicId: orderId });
    expect(disabledInv.items.find((i) => i.filePublicId === customerDoc)).toMatchObject({
      state: "not_copied",
      reasonCode: "STORAGE_CONNECTION_DISABLED",
      reason: DESTINATION_DISABLED_REASON,
      canCopyNow: false,
    });
    await expect(caller(admin).copies.copyNow({
      orderPublicId: orderId,
      filePublicId: customerDoc,
      connectionPublicId: connectedSharePoint.publicId,
      route: "order_files",
    })).rejects.toMatchObject({
      code: "CONFLICT",
      message: DESTINATION_DISABLED_REASON,
    });

    // 4. Changed since upload (`STORAGE_DESTINATION_CHANGED`): stage upload attempt while connection has old generation, then bump `destinationVersion` & re-enable!
    await testDb.db.update(storageConnections)
      .set({ enabled: true })
      .where(eq(storageConnections.publicId, connectedSharePoint.publicId));
    await testDb.db.transaction((tx) => storage.stageOrderFile(customerDoc, tx, { orderPublicId: orderId }));
    // Bump destinationVersion before the upload job runs so the worker records `STORAGE_ASSIGNMENT_INACTIVE` with old generation.
    await testDb.db.update(storageConnections)
      .set({ destinationVersion: 2 })
      .where(eq(storageConnections.publicId, connectedSharePoint.publicId));
    expect(await h.jobs.runAll(ORDER_FILE_COPY_JOB)).toEqual([{ outcome: "completed", safeCounts: { skipped: 1 } }]);

    const changedInv = await caller(admin).copies.liveFiles({ orderPublicId: orderId });
    expect(changedInv.items.find((i) => i.filePublicId === customerDoc)).toMatchObject({
      state: "failed",
      reasonCode: "STORAGE_DESTINATION_CHANGED",
      reason: DESTINATION_CHANGED_ACTIONABLE_REASON,
      canCopyNow: true,
      canRetry: false,
    });

    // 5. Plain-language 409 messages (`replaced`, `unavailable`, `in_progress`, `location_changed`) + SHARED PREDICATE INVARIANT across mixed order!
    files.get(supersededDoc)!.currentVersion = false;
    await expect(caller(admin).copies.copyNow({
      orderPublicId: orderId,
      filePublicId: supersededDoc,
      connectionPublicId: connectedSharePoint.publicId,
      route: "order_files",
    })).rejects.toMatchObject({ code: "CONFLICT", message: COPY_ERROR_REPLACED_REASON });

    await expect(caller(admin).copies.copyNow({
      orderPublicId: orderId,
      filePublicId: ulid(),
      connectionPublicId: connectedSharePoint.publicId,
      route: "order_files",
    })).rejects.toMatchObject({ code: "CONFLICT", message: COPY_ERROR_UNAVAILABLE_REASON });

    await expect(caller(admin).copies.copyNow({
      orderPublicId: orderId,
      filePublicId: customerDoc,
      connectionPublicId: unconnectedSharePoint.publicId,
      route: "order_files",
    })).rejects.toMatchObject({ code: "CONFLICT", message: COPY_ERROR_LOCATION_CHANGED_REASON });

    // Now configure Phase 1 on Route B too so `liveFiles` mixes Route A (`p0`) and Route B (`p1`) rows, and verify the invariant:
    // EVERY row `liveFiles` marks `canCopyNow: true` is accepted by `copyNow`, and EVERY non-actionable row is refused!
    const phaseDrive = graph.addDrive("Phase 1 Managed", "documentLibrary", "https://contoso.sharepoint.com/sites/Ops/Phase1Managed");
    const phaseConn = await approve("phase_files", phaseDrive.id);
    Object.assign(h.services.orders, {
      stages: {
        async getOrderStageFileSync({ stageKey }: { stageKey: string }) {
          if (stageKey === "p1") {
            return {
              key: "p1",
              folders: DEFAULT_STAGE_FOLDERS,
              fileSync: { originals: phaseConn.publicId, conversionStaging: null, intakeDelivery: phaseConn.publicId },
            };
          }
          return null;
        },
      },
    });
    const managedStaffDoc = await addSourceFile({
      displayName: "Phase1StaffNote.pdf", stageKey: "p1", statusKey: "production", visibility: "staff_only",
    });
    syncList.push({ id: managedStaffDoc, conversionState: null });

    const mixedInventory = await caller(admin).copies.liveFiles({ orderPublicId: orderId });
    const actionableRows = mixedInventory.items.filter((row) => row.canCopyNow || row.canRetry);
    expect(actionableRows.length).toBeGreaterThanOrEqual(4); // customerDoc, staffDoc, convertingAudio original, managedStaffDoc originals
    expect(mixedInventory.items.find((r) => r.filePublicId === supersededDoc)?.canCopyNow).toBe(false);

    for (const row of actionableRows) {
      if (row.canCopyNow && row.connectionPublicId && (row.route === "order_files" || row.route === "phase_files")) {
        const res = await caller(admin).copies.copyNow({
          orderPublicId: orderId,
          filePublicId: row.filePublicId,
          connectionPublicId: row.connectionPublicId,
          route: row.route,
          role: row.role,
        });
        expect(res).toEqual({ queued: true });
      }
    }

    // Calling `copyNow` a second time while the first job is still queued returns the plain-language `in_progress` 409!
    await expect(caller(admin).copies.copyNow({
      orderPublicId: orderId,
      filePublicId: customerDoc,
      connectionPublicId: connectedSharePoint.publicId,
      route: "order_files",
    })).rejects.toMatchObject({ code: "CONFLICT", message: COPY_ERROR_IN_PROGRESS_REASON });
  });

  it("binds copy visibility at creation, refuses tightened/unsealed/automation-origin staff-only restarts, and preserves upload-origin only on automatic transport retries", async () => {
    wireWorkflow({
      phases: [
        { key: "p0", label: "Phase 0: New Order Payment Received" },
        { key: "p1", label: "Phase 1: Production" },
      ],
      states: [
        { key: "payment_received", label: "Payment Received", customerLabel: "Payment Received", kind: "initial", phase: "p0" },
        { key: "production", label: "Production", customerLabel: "Production", kind: "active", phase: "p1" },
      ],
    });
    const phaseDrive = graph.addDrive("Managed Originals", "documentLibrary", "https://contoso.sharepoint.com/sites/Ops/ManagedOriginals");
    const phaseConn = await approve("phase_files", phaseDrive.id);
    Object.assign(h.services.orders, {
      stages: {
        async getOrderStageFileSync({ stageKey }: { stageKey: string }) {
          if (stageKey === "p1") {
            return {
              key: "p1",
              folders: DEFAULT_STAGE_FOLDERS,
              fileSync: { originals: phaseConn.publicId, conversionStaging: null, intakeDelivery: null },
            };
          }
          return null;
        },
      },
    });
    await storage.init?.();

    const routeAConn = await createEnabled("SharePoint Route A");
    await storage.assignments.set(admin, {
      purpose: "order_files",
      connectionPublicIds: [routeAConn.publicId],
    });

    // (1a) Upload-staged Route A customer_visible intent skipped by pre-wire visibility fence MUST NOT be re-stamped as staff_only by Copy now!
    const uploadTightened = await addSourceFile({
      displayName: "UploadTightened.pdf", stageKey: "p0", statusKey: "payment_received", visibility: "customer_visible",
    });
    const syncEntries = [{ id: uploadTightened }];
    Object.assign(h.services.files, {
      listOrderFilesForSync: async () => syncEntries.map(({ id }) => {
        const src = files.get(id)!;
        return {
          filePublicId: id, displayName: src.displayName, contentType: src.contentType,
          statusKey: src.statusKey, slotKey: src.slotKey ?? null, stageKey: src.stageKey ?? null,
          conversionState: src.conversionState ?? null, sourceAvailable: true, createdAt: src.createdAt,
        };
      }),
    });

    await testDb.db.transaction((tx) => storage.stageOrderFile(uploadTightened, tx, { orderPublicId: orderId }));
    const [sealedAtStage] = await testDb.db.select().from(storageFileCopies)
      .where(eq(storageFileCopies.filePublicId, uploadTightened));
    expect(sealedAtStage?.targetEnc).toBeTruthy();

    files.get(uploadTightened)!.visibility = "staff_only";
    expect(await h.jobs.runAll(ORDER_FILE_COPY_JOB)).toEqual([{ outcome: "completed", safeCounts: { skipped: 1 } }]);

    const invTightened = await caller(admin).copies.liveFiles({ orderPublicId: orderId });
    expect(invTightened.items.find((i) => i.filePublicId === uploadTightened)).toMatchObject({
      state: "failed",
      reasonCode: "STORAGE_COPY_SOURCE_INACTIVE",
      canRetry: false,
      canCopyNow: false,
    });
    await expect(caller(admin).copies.copyNow({
      orderPublicId: orderId,
      filePublicId: uploadTightened,
      connectionPublicId: routeAConn.publicId,
      route: "order_files",
    })).rejects.toMatchObject({ code: "CONFLICT", message: COPY_ERROR_VISIBILITY_CHANGED_REASON });
    const [afterRefusal] = await testDb.db.select().from(storageFileCopies)
      .where(eq(storageFileCopies.filePublicId, uploadTightened));
    expect(afterRefusal?.publicId).toBe(sealedAtStage?.publicId);
    expect(afterRefusal?.state).toBe("skipped");

    // (1b) Legacy Retry & Copy now on unsealed history (`targetEnc: null` or old encrypted target missing `visibility`) refuse with COPY_ERROR_UNSEALED_REASON!
    const unsealedFailed = await addSourceFile({
      displayName: "UnsealedFailed.pdf", stageKey: "p0", statusKey: "payment_received", visibility: "customer_visible",
    });
    const unsealedSkipped = await addSourceFile({
      displayName: "UnsealedSkipped.pdf", stageKey: "p0", statusKey: "payment_received", visibility: "customer_visible",
    });
    const legacyTargetWithoutVis = await addSourceFile({
      displayName: "LegacyMissingVis.pdf", stageKey: "p0", statusKey: "payment_received", visibility: "customer_visible",
    });
    syncEntries.push({ id: unsealedFailed }, { id: unsealedSkipped }, { id: legacyTargetWithoutVis });

    h.services.jobAdmin = { canReplaceFailedOutboxJob: async () => true } as unknown as TestHarness["services"]["jobAdmin"];
    (graph as { supportsRawBody?: boolean }).supportsRawBody = false;
    let blockTransport = true;
    graph.intercept(({ kind, method }) => {
      if (blockTransport && kind === "upload" && method === "PUT") {
        throw new GraphTransportError("EGRESS_DENIED", false);
      }
      return undefined;
    });
    const prevEnqCount = h.jobs.enqueued.length;
    await testDb.db.transaction((tx) => storage.stageOrderFile(unsealedFailed, tx, { orderPublicId: orderId }));
    await testDb.db.transaction((tx) => storage.stageOrderFile(legacyTargetWithoutVis, tx, { orderPublicId: orderId }));
    const unsealedJobIds = h.jobs.enqueued.slice(prevEnqCount).filter((j) => j.type === ORDER_FILE_COPY_JOB).map((j) => j.jobId);
    for (let i = 0; i < 6; i++) await h.jobs.runAll(ORDER_FILE_COPY_JOB);
    for (const jid of unsealedJobIds) {
      await testDb.db.insert(jobRuns).values({
        publicId: jid, type: ORDER_FILE_COPY_JOB, state: "failed", correlationId: "upload-unsealed",
        allowRetry: false, attempt: 6, maxAttempts: 6, runAt: h.clock.now(),
      });
    }
    blockTransport = false;

    // Stage `unsealedSkipped` while `routeAConn` is temporarily disabled so the worker skips it cleanly, then strip `targetEnc`.
    await testDb.db.transaction((tx) => storage.stageOrderFile(unsealedSkipped, tx, { orderPublicId: orderId }));
    await testDb.db.update(storageConnections).set({ enabled: false }).where(eq(storageConnections.publicId, routeAConn.publicId));
    expect(await h.jobs.runAll(ORDER_FILE_COPY_JOB)).toHaveLength(1);
    await testDb.db.update(storageConnections).set({ enabled: true }).where(eq(storageConnections.publicId, routeAConn.publicId));

    // Strip `targetEnc` on `unsealedFailed` & `unsealedSkipped`, and strip `visibility` inside `targetEnc` on `legacyTargetWithoutVis`.
    await testDb.db.update(storageFileCopies).set({ targetEnc: null }).where(eq(storageFileCopies.filePublicId, unsealedFailed));
    await testDb.db.update(storageFileCopies).set({ targetEnc: null }).where(eq(storageFileCopies.filePublicId, unsealedSkipped));
    const [legacyCopy] = await testDb.db.select().from(storageFileCopies).where(eq(storageFileCopies.filePublicId, legacyTargetWithoutVis));
    await testDb.db.update(storageFileCopies).set({
      targetEnc: h.deps.crypto.encrypt(
        JSON.stringify({ path: ["customers", customerRef, "orders", orderRef], name: `Legacy - ${legacyTargetWithoutVis}.pdf`, ownerUserId: 42 }),
        `storage_file_copies.target_enc:${legacyCopy!.publicId}`,
      ),
    }).where(eq(storageFileCopies.id, legacyCopy!.id));

    const unsealedStaffSkipped = await addSourceFile({
      displayName: "UnsealedStaffSkipped.pdf", stageKey: "p0", statusKey: "payment_received", visibility: "staff_only",
    });
    syncEntries.push({ id: unsealedStaffSkipped });
    await testDb.db.transaction((tx) => storage.stageOrderFile(unsealedStaffSkipped, tx, { orderPublicId: orderId }));
    await testDb.db.update(storageConnections).set({ enabled: false }).where(eq(storageConnections.publicId, routeAConn.publicId));
    expect(await h.jobs.runAll(ORDER_FILE_COPY_JOB)).toHaveLength(1);
    await testDb.db.update(storageConnections).set({ enabled: true }).where(eq(storageConnections.publicId, routeAConn.publicId));
    await testDb.db.update(storageFileCopies).set({ targetEnc: null }).where(eq(storageFileCopies.filePublicId, unsealedStaffSkipped));

    const forOrderView = await caller(admin).copies.forOrder({ orderPublicId: orderId });
    const unsealedFailedAttempt = forOrderView.items.find((i) => i.filePublicId === unsealedFailed)!;
    const legacyMissingVisAttempt = forOrderView.items.find((i) => i.filePublicId === legacyTargetWithoutVis)!;
    expect(unsealedFailedAttempt.canRetry).toBe(false);
    expect(legacyMissingVisAttempt.canRetry).toBe(false);

    const invUnsealed = await caller(admin).copies.liveFiles({ orderPublicId: orderId });
    for (const id of [unsealedFailed, unsealedSkipped, legacyTargetWithoutVis]) {
      expect(invUnsealed.items.find((i) => i.filePublicId === id)).toMatchObject({ canRetry: false, canCopyNow: true });
    }
    expect(invUnsealed.items.find((i) => i.filePublicId === unsealedStaffSkipped)).toMatchObject({
      canRetry: false,
      canCopyNow: false,
      reason: COPY_ERROR_UNSEALED_STAFF_ONLY_REASON,
    });

    await expect(caller(admin).copies.retryOrderFile({
      orderPublicId: orderId,
      publicId: unsealedFailedAttempt.publicId,
    })).rejects.toMatchObject({ code: "CONFLICT", message: COPY_ERROR_UNSEALED_REASON });
    await expect(caller(admin).copies.retryOrderFile({
      orderPublicId: orderId,
      publicId: legacyMissingVisAttempt.publicId,
    })).rejects.toMatchObject({ code: "CONFLICT", message: COPY_ERROR_UNSEALED_REASON });
    await expect(caller(admin).copies.copyNow({
      orderPublicId: orderId,
      filePublicId: unsealedStaffSkipped,
      connectionPublicId: routeAConn.publicId,
      route: "order_files",
    })).rejects.toMatchObject({ code: "CONFLICT", message: COPY_ERROR_UNSEALED_STAFF_ONLY_REASON });

    // Customer-visible legacy unsealed row is accepted by `copyNow` as a fresh sealed intent (`new copyPublicId`).
    const [oldUnsealedSkippedCopy] = await testDb.db.select().from(storageFileCopies)
      .where(eq(storageFileCopies.filePublicId, unsealedSkipped));
    expect(await caller(admin).copies.copyNow({
      orderPublicId: orderId,
      filePublicId: unsealedSkipped,
      connectionPublicId: routeAConn.publicId,
      route: "order_files",
    })).toEqual({ queued: true });
    expect(await h.jobs.runAll(ORDER_FILE_COPY_JOB)).toEqual([{ outcome: "completed", safeCounts: { files: 1, digestVerified: 1 } }]);
    const [freshSealedSkippedCopy] = await testDb.db.select().from(storageFileCopies)
      .where(eq(storageFileCopies.filePublicId, unsealedSkipped));
    expect(freshSealedSkippedCopy!.publicId).not.toBe(oldUnsealedSkippedCopy!.publicId);
    expect(freshSealedSkippedCopy!.targetEnc).not.toBeNull();
    expect(freshSealedSkippedCopy!.state).toBe("copied");

    // (1c) Automation-origin failure: keep automation correlation on customer-visible retry, and NEVER retarget as staff-only!
    const autoTightenedRouteA = await addSourceFile({
      displayName: "AutoTightenedA.pdf", stageKey: "p0", statusKey: "payment_received", visibility: "customer_visible",
    });
    const autoCustomerRouteA = await addSourceFile({
      displayName: "AutoCustomerA.pdf", stageKey: "p0", statusKey: "payment_received", visibility: "customer_visible",
    });
    const autoTightenedRouteB = await addSourceFile({
      displayName: "AutoTightenedB.pdf", stageKey: "p1", statusKey: "production", visibility: "customer_visible",
    });
    syncEntries.push({ id: autoTightenedRouteA }, { id: autoCustomerRouteA }, { id: autoTightenedRouteB });
    Object.assign(h.services.files, {
      listOrderFileCopyCandidates: async () => [autoTightenedRouteA, autoCustomerRouteA, autoTightenedRouteB],
    });

    const autoCorr = "automation:01J00000000000000000000099";
    blockTransport = true;
    const prevAutoEnq = h.jobs.enqueued.length;
    expect(await storage.stageOrderFilesForAutomation({
      orderPublicId: orderId, signal: new AbortController().signal, assertStillOwned: async () => {}, correlationId: autoCorr,
    })).toEqual({ queued: 3 });
    const autoEnqueued = h.jobs.enqueued.slice(prevAutoEnq);
    const autoRouteAJobIds = autoEnqueued.filter((j) => j.type === ORDER_FILE_COPY_JOB).map((j) => j.jobId);
    const autoRouteBJobId = autoEnqueued.find((j) => j.type === copyJob)!.jobId;
    for (let i = 0; i < 6; i++) await h.jobs.runAll(ORDER_FILE_COPY_JOB);
    await h.jobs.runAll(copyJob);
    for (const jid of autoRouteAJobIds) {
      await testDb.db.insert(jobRuns).values({
        publicId: jid, type: ORDER_FILE_COPY_JOB, state: "failed", correlationId: autoCorr,
        allowRetry: false, attempt: 6, maxAttempts: 6, runAt: h.clock.now(),
      });
    }
    await testDb.db.insert(jobRuns).values({
      publicId: autoRouteBJobId, type: copyJob, state: "failed", correlationId: autoCorr,
      allowRetry: false, attempt: 1, maxAttempts: 1, runAt: h.clock.now(),
    });
    blockTransport = false;

    files.get(autoTightenedRouteA)!.visibility = "staff_only";
    files.get(autoTightenedRouteB)!.visibility = "staff_only";

    const autoForOrder = await caller(admin).copies.forOrder({ orderPublicId: orderId });
    const autoTightenedAtt = autoForOrder.items.find((i) => i.filePublicId === autoTightenedRouteA)!;
    const autoCustomerAtt = autoForOrder.items.find((i) => i.filePublicId === autoCustomerRouteA)!;
    expect(autoTightenedAtt.canRetry).toBe(false);
    expect(autoCustomerAtt.canRetry).toBe(true);

    await expect(caller(admin).copies.retryOrderFile({
      orderPublicId: orderId,
      publicId: autoTightenedAtt.publicId,
    })).rejects.toMatchObject({ code: "CONFLICT", message: COPY_ERROR_VISIBILITY_CHANGED_REASON });
    await expect(caller(admin).copies.copyNow({
      orderPublicId: orderId,
      filePublicId: autoTightenedRouteB,
      connectionPublicId: phaseConn.publicId,
      route: "phase_files",
      role: "originals",
    })).rejects.toMatchObject({ code: "CONFLICT", message: COPY_ERROR_VISIBILITY_CHANGED_REASON });

    // Customer-visible automation retry succeeds AND keeps `automation:...` correlationId intact!
    expect(await caller(admin).copies.retryOrderFile({
      orderPublicId: orderId,
      publicId: autoCustomerAtt.publicId,
    })).toEqual({ queued: true });
    const retriedAutoJob = h.jobs.enqueued.findLast((j) => j.type === ORDER_FILE_COPY_JOB);
    expect(retriedAutoJob?.options?.correlationId).toBe(autoCorr);
    expect(await h.jobs.runAll(ORDER_FILE_COPY_JOB)).toEqual([{ outcome: "completed", safeCounts: { files: 1, digestVerified: 1 } }]);

    // (3) Upload-time exemption covers automatic transport retries of the upload-time job ONLY; staff replacement loses it.
    const uploadChainDoc = await addSourceFile({
      displayName: "UploadChain.pdf", stageKey: "p1", statusKey: "production", visibility: "customer_visible",
    });
    let rateLimitOnce = true;
    graph.intercept(({ kind, method }) => {
      if (rateLimitOnce && kind === "upload" && method === "PUT") {
        rateLimitOnce = false;
        return { status: 429, headers: { "retry-after": "1" }, body: null };
      }
      return undefined;
    });
    await testDb.db.transaction((tx) => storage.stageOrderFile(uploadChainDoc, tx, { orderPublicId: orderId }));
    // Attempt 1 hits 429; managedFileSync.ts:294 automatically re-enqueues the transport retry preserving `uploadOrigin: true`.
    await h.jobs.runAll(copyJob);
    expect(h.jobs.enqueued.findLast((j) => j.type === copyJob)?.payload).toMatchObject({ uploadOrigin: true });
    files.get(uploadChainDoc)!.currentVersion = false;
    // Run the genuine automatically re-enqueued retry job after supersession -> succeeds!
    expect(await h.jobs.runAll(copyJob)).toEqual([{ outcome: "completed", safeCounts: { files: 1 } }]);
    const [copiedUploadChainRow] = await testDb.db.select().from(storageManagedFileCopies)
      .where(eq(storageManagedFileCopies.sourcePublicId, uploadChainDoc));
    expect(copiedUploadChainRow).toMatchObject({ state: "copied" });

    // Contrast: a staff Copy now intent (`uploadOrigin: false`) superseded before execution is blocked (`STORAGE_COPY_SOURCE_INACTIVE`).
    const staffChainDoc = await addSourceFile({
      displayName: "StaffChain.pdf", stageKey: "p1", statusKey: "production", visibility: "customer_visible",
    });
    syncEntries.push({ id: staffChainDoc });
    expect(await caller(admin).copies.copyNow({
      orderPublicId: orderId,
      filePublicId: staffChainDoc,
      connectionPublicId: phaseConn.publicId,
      route: "phase_files",
      role: "originals",
    })).toEqual({ queued: true });
    files.get(staffChainDoc)!.currentVersion = false;
    expect(await h.jobs.runAll(copyJob)).toEqual([
      { outcome: "failed", reasonCode: "STORAGE_COPY_SOURCE_INACTIVE", retryable: false },
    ]);
    const [blockedStaffRow] = await testDb.db.select().from(storageManagedFileCopies)
      .where(eq(storageManagedFileCopies.sourcePublicId, staffChainDoc));
    expect(blockedStaffRow).toMatchObject({ state: "blocked", reasonCode: "STORAGE_COPY_SOURCE_INACTIVE" });
  });

  it("enforces shared-predicate input parity across liveFiles, copyNow, and retryOrderFile for historical active/unknown jobs, corrupt vs absent vs unsealed targets, and the full actionability matrix", async () => {
    wireWorkflow({
      phases: [
        { key: "p0", label: "Phase 0: New Order Payment Received" },
        { key: "p1", label: "Phase 1: Production" },
      ],
      states: [
        { key: "payment_received", label: "Payment Received", customerLabel: "Payment Received", kind: "initial", phase: "p0" },
        { key: "production", label: "Production", customerLabel: "Production", kind: "active", phase: "p1" },
      ],
    });
    const phaseDrive = graph.addDrive("Parity Managed", "documentLibrary", "https://contoso.sharepoint.com/sites/Ops/ParityManaged");
    const phaseConn = await approve("phase_files", phaseDrive.id);
    Object.assign(h.services.orders, {
      stages: {
        async getOrderStageFileSync({ stageKey }: { stageKey: string }) {
          if (stageKey === "p1") {
            return {
              key: "p1",
              folders: DEFAULT_STAGE_FOLDERS,
              fileSync: { originals: phaseConn.publicId, conversionStaging: null, intakeDelivery: null },
            };
          }
          return null;
        },
      },
    });
    await storage.init?.();

    const routeAConn = await createEnabled("SharePoint Parity Route A");
    await storage.assignments.set(admin, {
      purpose: "order_files",
      connectionPublicIds: [routeAConn.publicId],
    });

    const freshCustomerA = await addSourceFile({ displayName: "FreshCustomerA.pdf", stageKey: "p0", visibility: "customer_visible" });
    const freshStaffB = await addSourceFile({ displayName: "FreshStaffB.pdf", stageKey: "p1", statusKey: "production", visibility: "staff_only" });
    const sealedFailedA = await addSourceFile({ displayName: "SealedFailedA.pdf", stageKey: "p0", visibility: "customer_visible" });
    const sealedSkippedA = await addSourceFile({ displayName: "SealedSkippedA.pdf", stageKey: "p0", visibility: "customer_visible" });
    const corruptSkippedA = await addSourceFile({ displayName: "CorruptSkippedA.pdf", stageKey: "p0", visibility: "customer_visible" });
    const corruptFailedA = await addSourceFile({ displayName: "CorruptFailedA.pdf", stageKey: "p0", visibility: "customer_visible" });
    const unsealedCustomerSkippedA = await addSourceFile({ displayName: "UnsealedCustomerSkippedA.pdf", stageKey: "p0", visibility: "customer_visible" });
    const unsealedStaffSkippedA = await addSourceFile({ displayName: "UnsealedStaffSkippedA.pdf", stageKey: "p0", visibility: "staff_only" });
    const histRunningSkippedA = await addSourceFile({ displayName: "HistRunningSkippedA.pdf", stageKey: "p0", visibility: "customer_visible" });
    const histUnknownFailedA = await addSourceFile({ displayName: "HistUnknownFailedA.pdf", stageKey: "p0", visibility: "customer_visible" });
    const tightenedSkippedA = await addSourceFile({ displayName: "TightenedSkippedA.pdf", stageKey: "p0", visibility: "customer_visible" });

    const matrixIds = [
      freshCustomerA, freshStaffB, sealedFailedA, sealedSkippedA, corruptSkippedA,
      corruptFailedA, unsealedCustomerSkippedA, unsealedStaffSkippedA, histRunningSkippedA, histUnknownFailedA, tightenedSkippedA,
    ];
    Object.assign(h.services.files, {
      listOrderFilesForSync: async () => matrixIds.map((id) => {
        const src = files.get(id)!;
        return {
          filePublicId: id, displayName: src.displayName, contentType: src.contentType,
          statusKey: src.statusKey, slotKey: src.slotKey ?? null, stageKey: src.stageKey ?? null,
          conversionState: src.conversionState ?? null, sourceAvailable: true, createdAt: src.createdAt,
        };
      }),
    });

    // Insert historical older attempts FIRST (`lower attempt.id` AND earlier `createdAt`) with `running` and `unknown` job states
    // so the subsequent latest attempts have `completed` / `failed` job states while older history still has `running` / `unknown`!
    const pastTime = new Date(h.clock.now().getTime() - 60_000);
    const oldRunningJobId = ulid();
    await testDb.db.insert(jobRuns).values({
      publicId: oldRunningJobId, type: ORDER_FILE_COPY_JOB, state: "running", correlationId: "hist-running-1",
      allowRetry: false, attempt: 1, maxAttempts: 1, runAt: pastTime,
    });
    await testDb.db.insert(storageCopyAttempts).values({
      publicId: ulid(), kind: "order_file", sourcePublicId: histRunningSkippedA,
      connectionPublicId: routeAConn.publicId, jobPublicId: oldRunningJobId,
      orderPublicId: orderId, attempt: 1, state: "queued", createdAt: pastTime,
    });

    const oldUnknownJobId = ulid();
    await testDb.db.insert(jobRuns).values({
      publicId: oldUnknownJobId, type: ORDER_FILE_COPY_JOB, state: "unknown", correlationId: "hist-unknown-1",
      allowRetry: false, attempt: 1, maxAttempts: 1, runAt: pastTime,
    });
    await testDb.db.insert(storageCopyAttempts).values({
      publicId: ulid(), kind: "order_file", sourcePublicId: histUnknownFailedA,
      connectionPublicId: routeAConn.publicId, jobPublicId: oldUnknownJobId,
      orderPublicId: orderId, attempt: 1, state: "failed", errorCode: "STORAGE_WRITE_FAILED", createdAt: pastTime,
    });

    // Stage failed rows via real worker transport failure first so `targetEnc` is genuinely sealed.
    h.services.jobAdmin = { canReplaceFailedOutboxJob: async () => true } as unknown as TestHarness["services"]["jobAdmin"];
    (graph as { supportsRawBody?: boolean }).supportsRawBody = false;
    let failPost = true;
    graph.intercept(({ kind, method }) => {
      if (failPost && kind === "upload" && method === "PUT") {
        throw new GraphTransportError("EGRESS_DENIED", false);
      }
      return undefined;
    });
    const prevParityEnq = h.jobs.enqueued.length;
    for (const id of [sealedFailedA, corruptFailedA, histUnknownFailedA]) {
      await testDb.db.transaction((tx) => storage.stageOrderFile(id, tx, { orderPublicId: orderId }));
    }
    const failedJobIds = h.jobs.enqueued.slice(prevParityEnq).filter((j) => j.type === ORDER_FILE_COPY_JOB).map((j) => j.jobId);
    for (let i = 0; i < 6; i++) await h.jobs.runAll(ORDER_FILE_COPY_JOB);
    for (const jid of failedJobIds) {
      await testDb.db.insert(jobRuns).values({
        publicId: jid, type: ORDER_FILE_COPY_JOB, state: "failed", correlationId: "parity-failed",
        allowRetry: false, attempt: 6, maxAttempts: 6, runAt: h.clock.now(),
      });
    }
    failPost = false;

    // Stage skipped rows by temporarily disabling `routeAConn` during worker execution!
    for (const id of [sealedSkippedA, corruptSkippedA, unsealedCustomerSkippedA, unsealedStaffSkippedA, histRunningSkippedA, tightenedSkippedA]) {
      await testDb.db.transaction((tx) => storage.stageOrderFile(id, tx, { orderPublicId: orderId }));
    }
    await testDb.db.update(storageConnections).set({ enabled: false }).where(eq(storageConnections.publicId, routeAConn.publicId));
    files.get(tightenedSkippedA)!.visibility = "staff_only";
    expect(await h.jobs.runAll(ORDER_FILE_COPY_JOB)).toHaveLength(6);
    await testDb.db.update(storageConnections).set({ enabled: true }).where(eq(storageConnections.publicId, routeAConn.publicId));

    // Mutate `corruptSkippedA`, `corruptFailedA`, `unsealedCustomerSkippedA`, and `unsealedStaffSkippedA` targetEnc values.
    for (const id of [corruptSkippedA, corruptFailedA]) {
      await testDb.db.update(storageFileCopies).set({ targetEnc: "corrupt-ciphertext" }).where(eq(storageFileCopies.filePublicId, id));
    }
    for (const id of [unsealedCustomerSkippedA, unsealedStaffSkippedA]) {
      await testDb.db.update(storageFileCopies).set({ targetEnc: null }).where(eq(storageFileCopies.filePublicId, id));
    }

    const parityView = await caller(admin).copies.liveFiles({ orderPublicId: orderId });
    expect(parityView.items).toHaveLength(11);

    const byFile = new Map(parityView.items.map((r) => [r.filePublicId, r]));
    expect(byFile.get(freshCustomerA)).toMatchObject({ canCopyNow: true, canRetry: false });
    expect(byFile.get(freshStaffB)).toMatchObject({ canCopyNow: true, canRetry: false });
    expect(byFile.get(sealedFailedA)).toMatchObject({ canCopyNow: false, canRetry: true });
    expect(byFile.get(sealedSkippedA)).toMatchObject({ canCopyNow: true, canRetry: false });
    expect(byFile.get(unsealedCustomerSkippedA)).toMatchObject({ canCopyNow: true, canRetry: false });
    for (const nonActionable of [corruptSkippedA, corruptFailedA, unsealedStaffSkippedA, histRunningSkippedA, histUnknownFailedA, tightenedSkippedA]) {
      expect(byFile.get(nonActionable)).toMatchObject({ canCopyNow: false, canRetry: false });
    }
    expect(byFile.get(unsealedStaffSkippedA)?.reason).toBe(COPY_ERROR_UNSEALED_STAFF_ONLY_REASON);
    expect(byFile.get(histUnknownFailedA)?.reason).toBe(COPY_ERROR_UNKNOWN_JOB_M365_REASON);

    // Specific cause checks distinguishing corrupt vs unsealed staff-only vs historical running vs historical unknown vs tightened visibility:
    await expect(caller(admin).copies.copyNow({
      orderPublicId: orderId, filePublicId: corruptSkippedA, connectionPublicId: routeAConn.publicId, route: "order_files",
    })).rejects.toMatchObject({ code: "CONFLICT", message: COPY_ERROR_LOCATION_CHANGED_REASON });
    await expect(caller(admin).copies.retryOrderFile({
      orderPublicId: orderId, publicId: byFile.get(corruptFailedA)!.attemptPublicId!,
    })).rejects.toMatchObject({ code: "CONFLICT", message: COPY_ERROR_LOCATION_CHANGED_REASON });
    await expect(caller(admin).copies.copyNow({
      orderPublicId: orderId, filePublicId: unsealedStaffSkippedA, connectionPublicId: routeAConn.publicId, route: "order_files",
    })).rejects.toMatchObject({ code: "CONFLICT", message: COPY_ERROR_UNSEALED_STAFF_ONLY_REASON });
    await expect(caller(admin).copies.copyNow({
      orderPublicId: orderId, filePublicId: histRunningSkippedA, connectionPublicId: routeAConn.publicId, route: "order_files",
    })).rejects.toMatchObject({ code: "CONFLICT", message: COPY_ERROR_IN_PROGRESS_REASON });
    await expect(caller(admin).copies.retryOrderFile({
      orderPublicId: orderId, publicId: byFile.get(histUnknownFailedA)!.attemptPublicId!,
    })).rejects.toMatchObject({ code: "CONFLICT", message: COPY_ERROR_UNKNOWN_JOB_REASON });

    // Property assertion across ALL 11 rows in `parityView`:
    // Every row `liveFiles` marks actionable (`canCopyNow` or `canRetry`) MUST be accepted by `copyNow` / `retryOrderFile`,
    // every row `liveFiles` marks non-actionable MUST be rejected with CONFLICT, AND `reason` mentions `Copy now` iff `canCopyNow`!
    for (const row of parityView.items) {
      expect(/copy now/iu.test(row.reason ?? "")).toBe(row.canCopyNow);
      if (row.canCopyNow) {
        expect(await caller(admin).copies.copyNow({
          orderPublicId: orderId,
          filePublicId: row.filePublicId,
          connectionPublicId: row.connectionPublicId!,
          route: row.route as "order_files" | "phase_files",
          role: row.role,
        })).toEqual({ queued: true });
      } else if (row.canRetry) {
        if (row.route === "order_files" && row.attemptPublicId) {
          expect(await caller(admin).copies.retryOrderFile({
            orderPublicId: orderId,
            publicId: row.attemptPublicId,
          })).toEqual({ queued: true });
        } else {
          expect(await caller(admin).copies.copyNow({
            orderPublicId: orderId,
            filePublicId: row.filePublicId,
            connectionPublicId: row.connectionPublicId!,
            route: row.route as "order_files" | "phase_files",
            role: row.role,
          })).toEqual({ queued: true });
        }
      } else if (row.connectionPublicId && (row.route === "order_files" || row.route === "phase_files")) {
        await expect(caller(admin).copies.copyNow({
          orderPublicId: orderId,
          filePublicId: row.filePublicId,
          connectionPublicId: row.connectionPublicId,
          route: row.route,
          role: row.role,
        })).rejects.toMatchObject({ code: "CONFLICT" });
      }
    }
  });

  it("reproduces the live-QA 10-file pre-release unsealed + destination_version 1 -> 2 upgrade scenario and enforces fresh sealed Copy now vs staff-only fallback", async () => {
    wireWorkflow({
      phases: [{ key: "p0", label: "Phase 0: New Order Payment Received" }],
      states: [{ key: "payment_received", label: "Payment Received", customerLabel: "Payment Received", kind: "initial", phase: "p0" }],
    });
    const qaDrive = graph.addDrive("QA Order Files", "documentLibrary", "https://contoso.sharepoint.com/sites/Ops/QAOrderFiles");
    graph.site.drives.push(qaDrive.id);
    await storage.init?.();

    // Create SharePoint connection WITHOUT credentials first (`destination_version = 1`), assigned to `order_files`.
    const conn = await storage.connections.create(admin, {
      kind: "sharepoint",
      name: "SharePoint QA Live",
      config: {
        tenantId: "33333333-3333-4333-8333-333333333333",
        clientId: "44444444-4444-4444-8444-444444444444",
        siteUrl: graph.site.webUrl,
        siteId: graph.site.id,
        driveId: qaDrive.id,
        driveName: "SharePoint QA Live",
        rootFolderPath: "",
      },
    });
    await testDb.db.update(storageConnections)
      .set({ enabled: true, oauthConnected: false, credentialsEnc: null })
      .where(eq(storageConnections.publicId, conn.publicId));
    await storage.assignments.set(admin, {
      purpose: "order_files",
      connectionPublicIds: [conn.publicId],
    });

    // 10 pre-release unsealed files (8 customer-visible, 2 staff-only) + 1 sealed staff-only file from destination_version = 1.
    const customerFileIds: string[] = [];
    for (let i = 1; i <= 8; i++) {
      customerFileIds.push(await addSourceFile({
        displayName: `ZeusGreene-Packet-${i}.pdf`,
        stageKey: "p0",
        statusKey: "payment_received",
        visibility: "customer_visible",
      }));
    }
    const legacyStaffIds = [
      await addSourceFile({ displayName: "ZeusGreene-InternalNote-1.pdf", stageKey: "p0", statusKey: "payment_received", visibility: "staff_only" }),
      await addSourceFile({ displayName: "ZeusGreene-InternalNote-2.pdf", stageKey: "p0", statusKey: "payment_received", visibility: "staff_only" }),
    ];
    const sealedStaffId = await addSourceFile({
      displayName: "ZeusGreene-SealedStaff.pdf", stageKey: "p0", statusKey: "payment_received", visibility: "staff_only",
    });
    const allIds = [...customerFileIds, ...legacyStaffIds, sealedStaffId];
    Object.assign(h.services.files, {
      listOrderFilesForSync: async () => allIds.map((id) => {
        const src = files.get(id)!;
        return {
          filePublicId: id, displayName: src.displayName, contentType: src.contentType,
          statusKey: src.statusKey, slotKey: null, stageKey: src.stageKey ?? null,
          conversionState: null, sourceAvailable: true, createdAt: src.createdAt,
        };
      }),
    });

    // Simulate pre-release failed copy rows (`destination_version = 1`, `state = "failed"`, `targetEnc = null`) on the 10 legacy files,
    // and a sealed failed row (`destination_version = 1`, `state = "failed"`) on `sealedStaffId`.
    const oldCopyIds = new Map<string, string>();
    const oldAttemptIds = new Map<string, string>();
    for (const id of allIds) {
      const copyPubId = ulid();
      const jobPubId = ulid();
      const attPubId = ulid();
      oldCopyIds.set(id, copyPubId);
      oldAttemptIds.set(id, attPubId);
      const sealedTarget = id === sealedStaffId
        ? h.deps.crypto.encrypt(
            JSON.stringify({
              path: ["Zeus Greene - 01J00000000000000000000042", "RP-A1B2-ZEUGRE-ICEQUEEN-001", "Phase 0 - New Order Payment Received"],
              name: `${files.get(id)!.displayName.replace(/\.pdf$/u, "")} - ${id}.pdf`,
              ownerUserId: 42,
              visibility: "staff_only",
            }),
            `storage_file_copies.target_enc:${copyPubId}`,
          )
        : null;
      await testDb.db.insert(jobRuns).values({
        publicId: jobPubId, type: ORDER_FILE_COPY_JOB, state: "failed", correlationId: `legacy-${id}`,
        allowRetry: false, attempt: 1, maxAttempts: 1, runAt: h.clock.now(),
      });
      await testDb.db.insert(storageFileCopies).values({
        publicId: copyPubId, filePublicId: id, connectionPublicId: conn.publicId, destinationVersion: 1,
        state: "failed", attempts: 1, reasonCode: "STORAGE_ASSIGNMENT_INACTIVE", targetEnc: sealedTarget,
        createdAt: h.clock.now(), updatedAt: h.clock.now(), finishedAt: h.clock.now(),
      });
      await testDb.db.insert(storageCopyAttempts).values({
        publicId: attPubId, kind: "order_file", sourcePublicId: id, orderPublicId: orderId,
        connectionPublicId: conn.publicId, jobPublicId: jobPubId, attempt: 1,
        state: "failed", errorCode: "STORAGE_ASSIGNMENT_INACTIVE",
        createdAt: h.clock.now(), finishedAt: h.clock.now(),
      });
    }

    // Phase 1 (before credentials): every row shows not-connected WITHOUT "Copy now", and no action is offered.
    const beforeCreds = await caller(admin).copies.liveFiles({ orderPublicId: orderId });
    expect(beforeCreds.items).toHaveLength(11);
    for (const row of beforeCreds.items) {
      expect(row).toMatchObject({
        state: "failed",
        reasonCode: "STORAGE_CONNECTION_NOT_CONNECTED",
        reason: "This storage location is not connected to Microsoft 365. Connect it under Storage connections, then reload this page to copy the file.",
        canCopyNow: false,
        canRetry: false,
      });
      expect(/copy now/iu.test(row.reason ?? "")).toBe(false);
    }

    // Phase 2: Save credentials & enable connection (`destination_version` advances 1 -> 2), matching the admin wizard!
    const currentConn = await storage.connections.get(admin, { publicId: conn.publicId });
    const withSecret = await storage.connections.update(admin, {
      publicId: conn.publicId,
      expectedVersion: currentConn.version,
      credentials: { clientSecret: graph.validSecret },
    });
    const testedConn = await storage.connections.test(admin, {
      publicId: conn.publicId,
      expectedVersion: withSecret.version,
    });
    const reenabledConn = await storage.connections.update(admin, {
      publicId: conn.publicId,
      expectedVersion: testedConn.version,
      enabled: true,
    });
    expect(reenabledConn.enabled).toBe(true);
    const [dbConnAfterSave] = await testDb.db.select().from(storageConnections).where(eq(storageConnections.publicId, conn.publicId));
    expect(dbConnAfterSave!.destinationVersion).toBe(2);

    const afterCreds = await caller(admin).copies.liveFiles({ orderPublicId: orderId });
    expect(afterCreds.items).toHaveLength(11);
    for (const row of afterCreds.items) {
      expect(/copy now/iu.test(row.reason ?? "")).toBe(row.canCopyNow);
    }

    // All 8 legacy unsealed customer-visible rows + the 1 sealed staff-only row MUST offer Copy now!
    for (const actionableId of [...customerFileIds, sealedStaffId]) {
      const row = afterCreds.items.find((i) => i.filePublicId === actionableId)!;
      expect(row).toMatchObject({
        state: "failed",
        reasonCode: "STORAGE_DESTINATION_CHANGED",
        reason: DESTINATION_CHANGED_ACTIONABLE_REASON,
        canCopyNow: true,
        canRetry: false,
      });
      expect(await caller(admin).copies.copyNow({
        orderPublicId: orderId,
        filePublicId: actionableId,
        connectionPublicId: conn.publicId,
        route: "order_files",
      })).toEqual({ queued: true });
    }

    // Both legacy unsealed staff-only rows MUST NOT be actionable and MUST show the exact ruled fallback reason!
    for (const staffId of legacyStaffIds) {
      const row = afterCreds.items.find((i) => i.filePublicId === staffId)!;
      expect(row).toMatchObject({
        state: "failed",
        canCopyNow: false,
        canRetry: false,
        reason: COPY_ERROR_UNSEALED_STAFF_ONLY_REASON,
      });
      await expect(caller(admin).copies.copyNow({
        orderPublicId: orderId,
        filePublicId: staffId,
        connectionPublicId: conn.publicId,
        route: "order_files",
      })).rejects.toMatchObject({
        code: "CONFLICT",
        message: COPY_ERROR_UNSEALED_STAFF_ONLY_REASON,
      });
    }

    // Run queued Copy now jobs -> all 9 actionable files copy to SharePoint with fresh sealed copy IDs at destination_version = 2,
    // while old v1 attempts remain preserved in `storage_copy_attempts` history!
    const runResults = await h.jobs.runAll(ORDER_FILE_COPY_JOB);
    expect(runResults).toHaveLength(9);
    expect(runResults.every((r) => r.outcome === "completed" && r.safeCounts?.files === 1)).toBe(true);

    for (const actionableId of [...customerFileIds, sealedStaffId]) {
      const [freshCopy] = await testDb.db.select().from(storageFileCopies).where(eq(storageFileCopies.filePublicId, actionableId));
      expect(freshCopy!.publicId).not.toBe(oldCopyIds.get(actionableId));
      expect(freshCopy!.destinationVersion).toBe(2);
      expect(freshCopy!.state).toBe("copied");
      expect(freshCopy!.targetEnc).not.toBeNull();
      const [preservedOldAttempt] = await testDb.db.select().from(storageCopyAttempts)
        .where(eq(storageCopyAttempts.publicId, oldAttemptIds.get(actionableId)!));
      expect(preservedOldAttempt).toMatchObject({
        publicId: oldAttemptIds.get(actionableId),
        state: "failed",
        errorCode: "STORAGE_ASSIGNMENT_INACTIVE",
      });
    }
  });

  it("unblocks unknown jobs once acknowledged in Admin -> Jobs or once destination_version advances, and upholds the Copy now reason invariant across the full state matrix with zero read-path row locks", async () => {
    wireWorkflow({
      phases: [
        { key: "p0", label: "Phase 0: New Order Payment Received" },
        { key: "p1", label: "Phase 1: Production" },
      ],
      states: [
        { key: "payment_received", label: "Payment Received", customerLabel: "Payment Received", kind: "initial", phase: "p0" },
        { key: "production", label: "Production", customerLabel: "Production", kind: "active", phase: "p1" },
      ],
    });
    const phaseDrive = graph.addDrive("Unknown Matrix Managed", "documentLibrary", "https://contoso.sharepoint.com/sites/Ops/UnknownMatrixManaged");
    const phaseConn = await approve("phase_files", phaseDrive.id);
    Object.assign(h.services.orders, {
      stages: {
        async getOrderStageFileSync({ stageKey }: { stageKey: string }) {
          if (stageKey === "p1") {
            return {
              key: "p1",
              folders: DEFAULT_STAGE_FOLDERS,
              fileSync: { originals: phaseConn.publicId, conversionStaging: null, intakeDelivery: phaseConn.publicId },
            };
          }
          return null;
        },
      },
    });
    await storage.init?.();
    const routeAConn = await createEnabled("SharePoint Matrix Route A");
    await storage.assignments.set(admin, {
      purpose: "order_files",
      connectionPublicIds: [routeAConn.publicId],
    });

    // (d) Unknown job lifecycle on Route A (acknowledged path + destination_version bump path) and Route B (acknowledged path).
    const unknownAckRouteA = await addSourceFile({ displayName: "UnknownAckA.pdf", stageKey: "p0", visibility: "customer_visible" });
    const unknownDestBumpA = await addSourceFile({ displayName: "UnknownBumpA.pdf", stageKey: "p0", visibility: "customer_visible" });
    const unknownAckRouteB = await addSourceFile({ displayName: "UnknownAckB.pdf", stageKey: "p1", statusKey: "production", visibility: "customer_visible" });
    const unsealedWorkerSkipped = await addSourceFile({ displayName: "UnsealedWorkerSkipped.pdf", stageKey: "p0", visibility: "customer_visible" });
    const egressBlockedA = await addSourceFile({ displayName: "EgressBlockedA.pdf", stageKey: "p0", visibility: "customer_visible" });
    const integrityMismatchA = await addSourceFile({ displayName: "IntegrityMismatchA.pdf", stageKey: "p0", visibility: "customer_visible" });
    const convertingAudioA = await addSourceFile({
      displayName: "Interview.webm", contentType: "audio/webm", stageKey: "p0", visibility: "customer_visible", conversionState: "converting",
    });
    const failedAudioA = await addSourceFile({
      displayName: "BrokenAudio.webm", contentType: "audio/webm", stageKey: "p0", visibility: "customer_visible", conversionState: "failed",
    });

    const trackedIds = [
      unknownAckRouteA, unknownDestBumpA, unknownAckRouteB, unsealedWorkerSkipped,
      egressBlockedA, integrityMismatchA, convertingAudioA, failedAudioA,
    ];
    Object.assign(h.services.files, {
      listOrderFilesForSync: async () => trackedIds.map((id) => {
        const src = files.get(id)!;
        return {
          filePublicId: id, displayName: src.displayName, contentType: src.contentType,
          statusKey: src.statusKey, slotKey: null, stageKey: src.stageKey ?? null,
          conversionState: src.conversionState ?? null, sourceAvailable: true, createdAt: src.createdAt,
        };
      }),
    });

    // Seed unknown jobs on `unknownAckRouteA` & `unknownDestBumpA` (Route A) and `unknownAckRouteB` (Route B).
    const unknownJobIdAckA = ulid();
    const unknownJobIdBumpA = ulid();
    for (const [fileId, jobId] of [[unknownAckRouteA, unknownJobIdAckA], [unknownDestBumpA, unknownJobIdBumpA]] as const) {
      const copyPubId = ulid();
      await testDb.db.insert(jobRuns).values({
        publicId: jobId, type: ORDER_FILE_COPY_JOB, state: "unknown", correlationId: `unk-${fileId}`,
        allowRetry: false, attempt: 1, maxAttempts: 1, runAt: h.clock.now(),
      });
      await testDb.db.insert(storageFileCopies).values({
        publicId: copyPubId, filePublicId: fileId, connectionPublicId: routeAConn.publicId, destinationVersion: 1,
        state: "failed", attempts: 1, reasonCode: "STORAGE_COPY_UNCERTAIN", targetEnc: null,
        createdAt: h.clock.now(), updatedAt: h.clock.now(), finishedAt: h.clock.now(),
      });
      await testDb.db.insert(storageCopyAttempts).values({
        publicId: ulid(), kind: "order_file", sourcePublicId: fileId, orderPublicId: orderId,
        connectionPublicId: routeAConn.publicId, jobPublicId: jobId, attempt: 1,
        state: "failed", errorCode: "STORAGE_COPY_UNCERTAIN",
        createdAt: h.clock.now(), finishedAt: h.clock.now(),
      });
    }

    const unknownJobIdAckB = ulid();
    const managedCopyPubIdB = ulid();
    await testDb.db.insert(jobRuns).values({
      publicId: unknownJobIdAckB, type: copyJob, state: "unknown", correlationId: `unk-${unknownAckRouteB}`,
      allowRetry: false, attempt: 1, maxAttempts: 1, runAt: h.clock.now(),
    });
    await testDb.db.insert(storageManagedFileCopies).values({
      publicId: managedCopyPubIdB, orderPublicId: orderId, sourcePublicId: unknownAckRouteB,
      connectionPublicId: phaseConn.publicId, destinationVersion: 1, role: "originals",
      state: "unknown", reasonCode: "STORAGE_FILE_SYNC_UNCERTAIN", jobPublicId: unknownJobIdAckB,
      targetEnc: h.deps.crypto.encrypt(
        JSON.stringify({
          path: ["Zeus Greene - 01J00000000000000000000042", "RP-A1B2-ZEUGRE-ICEQUEEN-001", "Phase 1 - Production"],
          name: `UnknownAckB - ${unknownAckRouteB}.pdf`,
          ownerUserId: 42,
          visibility: "customer_visible",
        }),
        `storage_managed_file_copies.target_enc:${managedCopyPubIdB}`,
      ),
      createdAt: h.clock.now(), updatedAt: h.clock.now(),
    });

    // Seed `unsealedWorkerSkipped` via actual worker upgrade gate (`COPY_UNSEALED_SKIPPED`) while temporarily superseded, then restore `currentVersion = true`!
    h.jobs.enqueued.length = 0;
    await testDb.db.transaction((tx) => storage.stageOrderFile(unsealedWorkerSkipped, tx, { orderPublicId: orderId }));
    const [unsealedWorkerRow] = await testDb.db.select().from(storageFileCopies).where(eq(storageFileCopies.filePublicId, unsealedWorkerSkipped));
    await testDb.db.update(storageFileCopies).set({ targetEnc: null }).where(eq(storageFileCopies.id, unsealedWorkerRow!.id));
    h.jobs.enqueued[0]!.payload = { copyPublicId: unsealedWorkerRow!.publicId };
    files.get(unsealedWorkerSkipped)!.currentVersion = false;
    expect(await h.jobs.runAll(ORDER_FILE_COPY_JOB)).toEqual([{ outcome: "completed", safeCounts: { skipped: 1 } }]);
    files.get(unsealedWorkerSkipped)!.currentVersion = true;

    // Seed `egressBlockedA` (unsealed failed with `STORAGE_EGRESS_DENIED` -> Copy now actionable) and `integrityMismatchA` (`STORAGE_INTEGRITY_MISMATCH` -> NOT definitively unwritten -> non-actionable).
    for (const [fileId, code] of [[egressBlockedA, "STORAGE_EGRESS_DENIED"], [integrityMismatchA, "STORAGE_INTEGRITY_MISMATCH"]] as const) {
      const jobId = ulid();
      await testDb.db.insert(jobRuns).values({
        publicId: jobId, type: ORDER_FILE_COPY_JOB, state: "failed", correlationId: `seed-${fileId}`,
        allowRetry: false, attempt: 1, maxAttempts: 1, runAt: h.clock.now(),
      });
      await testDb.db.insert(storageFileCopies).values({
        publicId: ulid(), filePublicId: fileId, connectionPublicId: routeAConn.publicId, destinationVersion: 1,
        state: "failed", attempts: 1, reasonCode: code, targetEnc: null,
        createdAt: h.clock.now(), updatedAt: h.clock.now(), finishedAt: h.clock.now(),
      });
      await testDb.db.insert(storageCopyAttempts).values({
        publicId: ulid(), kind: "order_file", sourcePublicId: fileId, orderPublicId: orderId,
        connectionPublicId: routeAConn.publicId, jobPublicId: jobId, attempt: 1,
        state: "failed", errorCode: code, createdAt: h.clock.now(), finishedAt: h.clock.now(),
      });
    }

    // Step 1: While unknown jobs are unreconciled at destinationVersion = 1, they suppress Copy now & Retry with plain reason.
    const view1 = await caller(admin).copies.liveFiles({ orderPublicId: orderId });
    for (const row of view1.items) {
      expect(/copy now/iu.test(row.reason ?? "")).toBe(row.canCopyNow);
      expect(/egress|preset/iu.test(row.reason ?? "")).toBe(false);
      if (!row.canCopyNow && !row.canRetry && row.state !== "synced" && row.state !== "in_progress") {
        expect((row.reason ?? "").length).toBeGreaterThan(15);
      }
    }
    expect(view1.items.find((r) => r.filePublicId === unknownAckRouteA)).toMatchObject({
      canCopyNow: false, canRetry: false, reason: COPY_ERROR_UNKNOWN_JOB_M365_REASON,
    });
    expect(view1.items.find((r) => r.filePublicId === unknownAckRouteB && r.role === "originals")).toMatchObject({
      canCopyNow: false, canRetry: false, reason: COPY_ERROR_UNKNOWN_JOB_M365_REASON,
    });
    expect(view1.items.find((r) => r.filePublicId === unsealedWorkerSkipped)).toMatchObject({
      canCopyNow: true, canRetry: false, reasonCode: COPY_UNSEALED_SKIPPED, reason: UNSEALED_SKIPPED_ACTIONABLE_REASON,
    });
    expect(view1.items.find((r) => r.filePublicId === egressBlockedA)).toMatchObject({
      canCopyNow: true, canRetry: false,
    });
    expect(view1.items.find((r) => r.filePublicId === integrityMismatchA)).toMatchObject({
      canCopyNow: false, canRetry: false,
    });

    // Also verify staff without `files.manage` (`auditor` with `orders.read_all` only) NEVER sees "Copy now" in any reason!
    const readOnlyStaff = fakePrincipal({ userId: 77, role: "auditor" as SessionPrincipal["role"] });
    if (ROLE_CAPABILITIES[readOnlyStaff.role]?.has("orders.read_all") && !ROLE_CAPABILITIES[readOnlyStaff.role]?.has("files.manage")) {
      const readOnlyView = await caller(readOnlyStaff).copies.liveFiles({ orderPublicId: orderId }).catch(() => null);
      if (readOnlyView) {
        for (const row of readOnlyView.items) {
          expect(/copy now/iu.test(row.reason ?? "")).toBe(row.canCopyNow);
        }
      }
    }

    // Step 2: Reconcile `unknownJobIdAckA` and `unknownJobIdAckB` (`reconciledAt = clock.now()`), leaving `unknownJobIdBumpA` unreconciled.
    await testDb.db.update(jobRuns)
      .set({ reconciledAt: h.clock.now() })
      .where(eq(jobRuns.publicId, unknownJobIdAckA));
    await testDb.db.update(jobRuns)
      .set({ reconciledAt: h.clock.now() })
      .where(eq(jobRuns.publicId, unknownJobIdAckB));

    const view2 = await caller(admin).copies.liveFiles({ orderPublicId: orderId });
    for (const row of view2.items) {
      expect(/copy now/iu.test(row.reason ?? "")).toBe(row.canCopyNow);
    }
    expect(view2.items.find((r) => r.filePublicId === unknownAckRouteA)).toMatchObject({ canCopyNow: true, canRetry: false });
    expect(view2.items.find((r) => r.filePublicId === unknownAckRouteB && r.role === "originals")).toMatchObject({ canCopyNow: true, canRetry: false });
    expect(view2.items.find((r) => r.filePublicId === unknownDestBumpA)).toMatchObject({
      canCopyNow: false, canRetry: false, reason: COPY_ERROR_UNKNOWN_JOB_M365_REASON,
    });

    expect(await caller(admin).copies.copyNow({
      orderPublicId: orderId, filePublicId: unknownAckRouteA, connectionPublicId: routeAConn.publicId, route: "order_files",
    })).toEqual({ queued: true });
    expect(await caller(admin).copies.copyNow({
      orderPublicId: orderId, filePublicId: unknownAckRouteB, connectionPublicId: phaseConn.publicId, route: "phase_files", role: "originals",
    })).toEqual({ queued: true });

    // Step 3: Bump `routeAConn.destinationVersion` 1 -> 2 at the same frozen clock instant after `unknownJobIdBumpA` finished -> unblocks `unknownDestBumpA`!
    await testDb.db.update(storageConnections)
      .set({ destinationVersion: 2 })
      .where(eq(storageConnections.publicId, routeAConn.publicId));

    const view3 = await caller(admin).copies.liveFiles({ orderPublicId: orderId });
    for (const row of view3.items) {
      expect(/copy now/iu.test(row.reason ?? "")).toBe(row.canCopyNow);
    }
    expect(view3.items.find((r) => r.filePublicId === unknownDestBumpA)).toMatchObject({
      canCopyNow: true, canRetry: false, reasonCode: "STORAGE_DESTINATION_CHANGED", reason: DESTINATION_CHANGED_ACTIONABLE_REASON,
    });
    expect(await caller(admin).copies.copyNow({
      orderPublicId: orderId, filePublicId: unknownDestBumpA, connectionPublicId: routeAConn.publicId, route: "order_files",
    })).toEqual({ queued: true });

    // Step 4: Verify against a real `order_files` MySQL schema that read-only `copies.forOrder` and `copies.liveFiles`
    // use batched lock-free projections and invoke `getOrderFileCopySource` ZERO times!
    const lockFreeDb = await createTestDb({ schema: { ...tables, orderFiles } });
    try {
      const lfH = createTestDeps({ db: lockFreeDb.db });
      const lfStorage = createStorageModule(lfH.deps);
      lfH.services.storageConnections = lfStorage;
      lfStorage.registerAdapter("sharepoint", graphDriveDefinitions(graph).sharepoint);
      const getSourceSpy = vi.fn(async () => {
        throw new Error("getOrderFileCopySource MUST NOT be called on lock-free read paths");
      });
      const lfCustomerId = ulid();
      const lfOrderId = ulid();
      const lfFileId = ulid();
      await lockFreeDb.db.insert(users).values({
        id: 42, publicId: lfCustomerId, emailEnc: "synthetic", emailIndex: "b".repeat(64), nameEnc: "synthetic", role: "customer",
      });
      await lockFreeDb.db.insert(orders).values({
        id: 1, publicId: lfOrderId, reference: orderRef, projectName: "Ice Queen", ownerUserId: 42,
        workflowVersionId: 1, statusKey: "payment_received", subtotalMinor: 0, totalMinor: 0, currency: "USD",
      });
      await lockFreeDb.db.insert(orderFiles).values({
        publicId: lfFileId, logicalPublicId: lfFileId, orderId: 1, orderPublicId: lfOrderId, ownerUserId: 42,
        statusKey: "payment_received", stageKey: "p0", uploadedByUserId: 42, storageKey: "files/lf-1",
        displayNameEnc: "synthetic", category: "supporting", visibility: "customer_visible",
        byteSize: 128, sha256: "0".repeat(64), contentType: "application/pdf", extension: "pdf", version: 1,
      });
      const lfSource = folderPlanSourceOf({
        phases: [{ key: "p0", label: "Phase 0: New Order Payment Received" }],
        states: [{ key: "payment_received", label: "Payment Received", customerLabel: "Payment Received", kind: "initial", phase: "p0" }],
      });
      lfH.services.identity = {
        sessions: { assertCurrent: async (p: SessionPrincipal) => ({ role: p.role, pendingSteps: [], stepUpAt: p.stepUpAt }) },
        getUser: async () => ({ id: 42, publicId: lfCustomerId, status: "active", name: "Zeus Greene", customerRef }),
      } as unknown as TestHarness["services"]["identity"];
      lfH.services.orders = {
        stages: { async getOrderStageFileSync() { return null; } },
        registerChangeListener() {},
        async assertCanReadOrder() { return {}; },
        async getOrderRefByPublicId(pubId: string) {
          return pubId === lfOrderId
            ? { id: 1, publicId: lfOrderId, ownerUserId: 42, lockState: "none", reference: orderRef, name: "Ice Queen", workflowVersionId: 1, statusKey: "payment_received" }
            : null;
        },
        async getOrderFolderPlanSource() { return lfSource; },
        async getOrderFileFolderRouting() {
          const owner = phaseOf(lfSource, { stageKey: "p0", statusKey: "payment_received" });
          return {
            slotTemplate: null, workflowTemplate: null,
            phaseLabel: owner?.label ?? null, phaseKey: owner?.key ?? null,
            phaseFolder: owner ? phaseFolderTemplateOf(lfSource, owner.key, "documents") : null,
            source: lfSource,
          };
        },
      } as unknown as TestHarness["services"]["orders"];
      lfH.services.files = {
        getOrderFileCopySource: getSourceSpy,
        async listOrderFileCopyMetadata(_oid: string, ids: string[]) {
          return ids.map((id) => ({ filePublicId: id, displayName: "ZeusPacket.pdf", sourceAvailable: true }));
        },
        async listOrderFilesForSync() {
          return [{
            filePublicId: lfFileId, displayName: "ZeusPacket.pdf", contentType: "application/pdf",
            statusKey: "payment_received", slotKey: null, stageKey: "p0",
            conversionState: null, sourceAvailable: true, createdAt: lfH.clock.now(),
          }];
        },
      } as unknown as TestHarness["services"]["files"];
      lfH.services.trash = createTrashRegistry();
      await lfStorage.init?.();
      const lfAdmin = fakePrincipal({ role: "admin", stepUpAt: lfH.clock.now() });
      const lfConn = await lfStorage.connections.create(lfAdmin, {
        kind: "sharepoint",
        name: "Lock-free SharePoint",
        config: {
          tenantId: "33333333-3333-4333-8333-333333333333",
          clientId: "44444444-4444-4444-8444-444444444444",
          siteUrl: graph.site.webUrl,
          siteId: graph.site.id,
          driveId: graph.libraryDrive.id,
          driveName: "Lock-free SharePoint",
          rootFolderPath: "",
        },
        credentials: { clientSecret: graph.validSecret },
      });
      const lfTested = await lfStorage.connections.test(lfAdmin, { publicId: lfConn.publicId, expectedVersion: lfConn.version });
      await lfStorage.connections.update(lfAdmin, { publicId: lfConn.publicId, expectedVersion: lfTested.version, enabled: true });
      await lfStorage.assignments.set(lfAdmin, { purpose: "order_files", connectionPublicIds: [lfConn.publicId] });
      const lfJobId = ulid();
      await lockFreeDb.db.insert(jobRuns).values({
        publicId: lfJobId, type: ORDER_FILE_COPY_JOB, state: "failed", correlationId: "lf-1",
        allowRetry: false, attempt: 1, maxAttempts: 1, runAt: lfH.clock.now(),
      });
      await lockFreeDb.db.insert(storageFileCopies).values({
        publicId: ulid(), filePublicId: lfFileId, connectionPublicId: lfConn.publicId, destinationVersion: 1,
        state: "failed", attempts: 1, reasonCode: "STORAGE_ASSIGNMENT_INACTIVE", targetEnc: null,
        createdAt: lfH.clock.now(), updatedAt: lfH.clock.now(), finishedAt: lfH.clock.now(),
      });
      await lockFreeDb.db.insert(storageCopyAttempts).values({
        publicId: ulid(), kind: "order_file", sourcePublicId: lfFileId, orderPublicId: lfOrderId,
        connectionPublicId: lfConn.publicId, jobPublicId: lfJobId, attempt: 1,
        state: "failed", errorCode: "STORAGE_ASSIGNMENT_INACTIVE", createdAt: lfH.clock.now(), finishedAt: lfH.clock.now(),
      });
      const lfCaller = createCallerFactory(storageRouter)({
        services: lfH.services, session: lfAdmin, request: newRequestContext("test"),
        transport: { issue() {}, clear() {} },
      });
      const lfForOrder = await lfCaller.copies.forOrder({ orderPublicId: lfOrderId });
      expect(lfForOrder.items).toHaveLength(1);
      const lfLive = await lfCaller.copies.liveFiles({ orderPublicId: lfOrderId });
      expect(lfLive.items).toHaveLength(1);
      expect(lfLive.items[0]).toMatchObject({ filePublicId: lfFileId, canCopyNow: true, canRetry: false });
      expect(getSourceSpy).not.toHaveBeenCalled();
    } finally {
      await lockFreeDb.cleanup();
    }
  });

  it("records durable intent_replaced audit crosslink atomically on Route B and Route A replacements and seals exact generation watermarks without clock advance", async () => {
    const orderRef = "RP-A1B2-ZEUGRE-ICEQUEEN-001";
    wireWorkflow({
      phases: [
        { key: "p0", label: "Phase 0: New Order Payment Received" },
        { key: "p1", label: "Phase 1: Production" },
      ],
      states: [
        { key: "payment_received", label: "Payment Received", customerLabel: "Payment Received", kind: "initial", phase: "p0" },
        { key: "production", label: "Production", customerLabel: "Production", kind: "active", phase: "p1" },
      ],
    });
    const phaseDrive = graph.addDrive("Audit Phase Drive", "documentLibrary", "https://contoso.sharepoint.com/sites/Ops/AuditPhaseDrive");
    const phaseConn = await approve("phase_files", phaseDrive.id);
    Object.assign(h.services.orders, {
      stages: {
        async getOrderStageFileSync({ stageKey }: { stageKey: string }) {
          if (stageKey === "p1") {
            return {
              key: "p1",
              folders: DEFAULT_STAGE_FOLDERS,
              fileSync: { originals: phaseConn.publicId, conversionStaging: null, intakeDelivery: null },
            };
          }
          return null;
        },
      },
    });
    await storage.init?.();
    const routeAConn = await createEnabled("Audit Route A SharePoint");
    await storage.assignments.set(admin, { purpose: "order_files", connectionPublicIds: [routeAConn.publicId] });

    const freshFileA = await addSourceFile({ displayName: "FreshRouteA.pdf", stageKey: "p0", visibility: "customer_visible" });
    const replaceFileA = await addSourceFile({ displayName: "ReplaceRouteA.pdf", stageKey: "p0", visibility: "customer_visible" });
    const replaceFileB = await addSourceFile({ displayName: "ReplaceRouteB.pdf", stageKey: "p1", statusKey: "production", visibility: "customer_visible" });
    const allIds = [freshFileA, replaceFileA, replaceFileB];
    Object.assign(h.services.files, {
      listOrderFilesForSync: async () => allIds.map((id) => {
        const src = files.get(id)!;
        return {
          filePublicId: id, displayName: src.displayName, contentType: src.contentType,
          statusKey: src.statusKey, slotKey: null, stageKey: src.stageKey ?? null,
          conversionState: null, sourceAvailable: true, createdAt: src.createdAt,
        };
      }),
    });

    // Seed Route A copy (`destinationVersion = 1`) with an UNRECONCILED `unknown` job at the frozen clock instant.
    const oldCopyIdA = ulid();
    const oldJobIdA = ulid();
    await testDb.db.insert(jobRuns).values({
      publicId: oldJobIdA, type: ORDER_FILE_COPY_JOB, state: "unknown", correlationId: "unk-gen1-a",
      allowRetry: false, attempt: 1, maxAttempts: 1, runAt: h.clock.now(),
    });
    await testDb.db.insert(storageFileCopies).values({
      publicId: oldCopyIdA, filePublicId: replaceFileA, connectionPublicId: routeAConn.publicId, destinationVersion: 1,
      state: "failed", attempts: 1, reasonCode: "STORAGE_COPY_UNCERTAIN",
      targetEnc: h.deps.crypto.encrypt(
        JSON.stringify({
          path: ["Zeus Greene - 01J00000000000000000000042", orderRef, "Phase 0 - New Order Payment Received"],
          name: `ReplaceRouteA - ${replaceFileA}.pdf`,
          ownerUserId: 42,
          visibility: "customer_visible",
        }),
        `storage_file_copies.target_enc:${oldCopyIdA}`,
      ),
      createdAt: h.clock.now(), updatedAt: h.clock.now(), finishedAt: h.clock.now(),
    });
    await testDb.db.insert(storageCopyAttempts).values({
      publicId: ulid(), kind: "order_file", sourcePublicId: replaceFileA, orderPublicId: orderId,
      connectionPublicId: routeAConn.publicId, jobPublicId: oldJobIdA, attempt: 1,
      state: "failed", errorCode: "STORAGE_COPY_UNCERTAIN",
      createdAt: h.clock.now(), finishedAt: h.clock.now(),
    });

    // Seed Route B copy (`destinationVersion = 1`) with an acknowledged `unknown` job.
    const oldCopyIdB = ulid();
    const oldJobIdB = ulid();
    await testDb.db.insert(jobRuns).values({
      publicId: oldJobIdB, type: copyJob, state: "unknown", correlationId: "unk-gen1-b",
      allowRetry: false, attempt: 1, maxAttempts: 1, runAt: h.clock.now(), reconciledAt: h.clock.now(),
    });
    await testDb.db.insert(storageManagedFileCopies).values({
      publicId: oldCopyIdB, orderPublicId: orderId, sourcePublicId: replaceFileB,
      connectionPublicId: phaseConn.publicId, destinationVersion: 1, role: "originals",
      state: "unknown", reasonCode: "STORAGE_FILE_SYNC_UNCERTAIN", jobPublicId: oldJobIdB,
      targetEnc: h.deps.crypto.encrypt(
        JSON.stringify({
          path: ["Zeus Greene-01J00000000000000000000042", orderRef, "Phase 1 - Production"],
          name: `ReplaceRouteB - originals - ${replaceFileB}.pdf`,
          ownerUserId: 42,
          visibility: "customer_visible",
        }),
        `storage_managed_file_copies.target_enc:${oldCopyIdB}`,
      ),
      createdAt: h.clock.now(), updatedAt: h.clock.now(),
    });

    // Advance `routeAConn.destinationVersion` 1 -> 2 WITHOUT advancing `h.clock` (0 ms elapsed!).
    await testDb.db.update(storageConnections)
      .set({ destinationVersion: 2 })
      .where(eq(storageConnections.publicId, routeAConn.publicId));

    // 1. Fail-closed atomicity: if durable audit fails inside `copyNow`, the transaction rolls back and NEITHER old copy row is deleted!
    h.audit.failRecords = true;
    try {
      await expect(caller(admin).copies.copyNow({
        orderPublicId: orderId, filePublicId: replaceFileB, connectionPublicId: phaseConn.publicId, route: "phase_files", role: "originals",
      })).rejects.toThrow();
      await expect(caller(admin).copies.copyNow({
        orderPublicId: orderId, filePublicId: replaceFileA, connectionPublicId: routeAConn.publicId, route: "order_files",
      })).rejects.toThrow();
    } finally {
      h.audit.failRecords = false;
    }
    const [preservedB] = await testDb.db.select().from(storageManagedFileCopies).where(eq(storageManagedFileCopies.sourcePublicId, replaceFileB));
    const [preservedA] = await testDb.db.select().from(storageFileCopies).where(eq(storageFileCopies.filePublicId, replaceFileA));
    expect(preservedB?.publicId).toBe(oldCopyIdB);
    expect(preservedA?.publicId).toBe(oldCopyIdA);

    // 2. First-time Copy now (`freshFileA`) emits `retry_queued` (with `replaced_copy_public_id: "none"`) and NO `intent_replaced`.
    h.audit.events.length = 0;
    h.audit.recordedInTx.length = 0;
    const reqFresh = newRequestContext("http");
    reqFresh.correlationId = "corr-fresh-route-a";
    const callerWithReq = (req: ReturnType<typeof newRequestContext>) =>
      createCallerFactory(storageRouter)({ services: h.services, session: admin, request: req, transport: { issue() {}, clear() {} } });
    expect(await callerWithReq(reqFresh).copies.copyNow({
      orderPublicId: orderId, filePublicId: freshFileA, connectionPublicId: routeAConn.publicId, route: "order_files",
    })).toEqual({ queued: true });
    expect(h.audit.events.filter((e) => e.eventName === "order.file.copy.intent_replaced")).toHaveLength(0);
    expect(h.audit.events.find((e) => e.eventName === "order.file.copy.retry_queued")?.attributes).toMatchObject({
      replaced_copy_public_id: "none",
      replaced_job_public_id: "none",
      destination_version: 2,
      previous_destination_version: null,
      route: "order_files",
      role: "none",
    });

    // 3. Route B replacement (`replaceFileB`) emits durable `order.file.copy.intent_replaced` in the same tx with `oldCopyIdB -> newCopyIdB`.
    h.audit.events.length = 0;
    h.audit.recordedInTx.length = 0;
    const reqB = newRequestContext("http");
    expect(await callerWithReq(reqB).copies.copyNow({
      orderPublicId: orderId, filePublicId: replaceFileB, connectionPublicId: phaseConn.publicId, route: "phase_files", role: "originals",
    })).toEqual({ queued: true });

    const [newManagedRowB] = await testDb.db.select().from(storageManagedFileCopies).where(eq(storageManagedFileCopies.sourcePublicId, replaceFileB));
    expect(newManagedRowB).toBeDefined();
    expect(newManagedRowB!.publicId).not.toBe(oldCopyIdB);

    const replacedIdxB = h.audit.events.findIndex((e) => e.eventName === "order.file.copy.intent_replaced");
    expect(replacedIdxB).toBeGreaterThanOrEqual(0);
    expect(h.audit.recordedInTx[replacedIdxB]).toBe(true);
    const replacedEvtB = h.audit.events[replacedIdxB]!;
    expect(replacedEvtB).toMatchObject({
      category: "file",
      eventName: "order.file.copy.intent_replaced",
      action: "replace",
      outcome: "completed",
      actor: { role: "admin", userId: admin.userId },
      orderPublicId: orderId,
      resource: { type: "file", publicId: replaceFileB },
      jobId: newManagedRowB!.jobPublicId,
      correlationId: reqB.requestId,
      attributes: {
        replaced_copy_public_id: oldCopyIdB,
        new_copy_public_id: newManagedRowB!.publicId,
        replaced_job_public_id: oldJobIdB,
        new_job_public_id: newManagedRowB!.jobPublicId,
        connection_public_id: phaseConn.publicId,
        destination_version: 1,
        previous_destination_version: 1,
        route: "phase_files",
        role: "originals",
      },
    });
    const envB = buildEnvelope(replacedEvtB, {
      config: { serviceName: "readypackets", installationId: "inst_test", releaseRef: "test", deploymentProfile: "self_hosted" },
      crypto: h.deps.crypto,
      request: reqB,
      eventId: ulid(),
      observedAt: h.clock.now(),
      durability: "durable",
    });
    expect(envB.dropped_attributes).toBe(0);
    expect(envB.attributes).toMatchObject(replacedEvtB.attributes!);

    // 4. Route A replacement (`replaceFileA`, `destinationVersion` 1 -> 2 at 0 ms frozen clock!) emits durable `intent_replaced`
    // AND seals exact `generationFloorAttemptId` so the unreconciled gen-1 unknown attempt does NOT block gen 2 even at identical `createdAt`!
    h.audit.events.length = 0;
    h.audit.recordedInTx.length = 0;
    const reqA = newRequestContext("http");
    expect(await callerWithReq(reqA).copies.copyNow({
      orderPublicId: orderId, filePublicId: replaceFileA, connectionPublicId: routeAConn.publicId, route: "order_files",
    })).toEqual({ queued: true });

    const [newRouteARow] = await testDb.db.select().from(storageFileCopies).where(eq(storageFileCopies.filePublicId, replaceFileA));
    expect(newRouteARow).toBeDefined();
    expect(newRouteARow!.publicId).not.toBe(oldCopyIdA);
    expect(newRouteARow!.destinationVersion).toBe(2);

    const replacedIdxA = h.audit.events.findIndex((e) => e.eventName === "order.file.copy.intent_replaced");
    expect(replacedIdxA).toBeGreaterThanOrEqual(0);
    expect(h.audit.recordedInTx[replacedIdxA]).toBe(true);
    const replacedEvtA = h.audit.events[replacedIdxA]!;
    expect(replacedEvtA).toMatchObject({
      category: "file",
      eventName: "order.file.copy.intent_replaced",
      action: "replace",
      outcome: "completed",
      actor: { role: "admin", userId: admin.userId },
      orderPublicId: orderId,
      resource: { type: "file", publicId: replaceFileA },
      correlationId: reqA.requestId,
      attributes: {
        replaced_copy_public_id: oldCopyIdA,
        new_copy_public_id: newRouteARow!.publicId,
        replaced_job_public_id: oldJobIdA,
        new_job_public_id: replacedEvtA.jobId,
        connection_public_id: routeAConn.publicId,
        destination_version: 2,
        previous_destination_version: 1,
        route: "order_files",
        role: "none",
      },
    });
    const envA = buildEnvelope(replacedEvtA, {
      config: { serviceName: "readypackets", installationId: "inst_test", releaseRef: "test", deploymentProfile: "self_hosted" },
      crypto: h.deps.crypto,
      request: reqA,
      eventId: ulid(),
      observedAt: h.clock.now(),
      durability: "durable",
    });
    expect(envA.dropped_attributes).toBe(0);
    expect(envA.attributes).toMatchObject(replacedEvtA.attributes!);

    // Still at the EXACT SAME frozen clock instant: mark the new gen-2 job as `unknown` (`reconciledAt = null`) -> MUST block gen 2!
    const gen2JobId = replacedEvtA.jobId!;
    await testDb.db.insert(jobRuns).values({
      publicId: gen2JobId,
      type: ORDER_FILE_COPY_JOB,
      state: "unknown",
      correlationId: reqA.requestId,
      allowRetry: false,
      attempt: 1,
      maxAttempts: 1,
      runAt: h.clock.now(),
    });
    await testDb.db.update(storageFileCopies)
      .set({ state: "failed", reasonCode: "STORAGE_COPY_UNCERTAIN", finishedAt: h.clock.now() })
      .where(eq(storageFileCopies.id, newRouteARow!.id));
    await testDb.db.update(storageCopyAttempts)
      .set({ state: "failed", errorCode: "STORAGE_COPY_UNCERTAIN", finishedAt: h.clock.now() })
      .where(eq(storageCopyAttempts.jobPublicId, gen2JobId));

    const blockedAtGen2 = await caller(admin).copies.liveFiles({ orderPublicId: orderId });
    expect(blockedAtGen2.items.find((r) => r.filePublicId === replaceFileA)).toMatchObject({
      canCopyNow: false,
      canRetry: false,
      reason: COPY_ERROR_UNKNOWN_JOB_M365_REASON,
    });
    await expect(caller(admin).copies.copyNow({
      orderPublicId: orderId, filePublicId: replaceFileA, connectionPublicId: routeAConn.publicId, route: "order_files",
    })).rejects.toMatchObject({ code: "CONFLICT", message: COPY_ERROR_UNKNOWN_JOB_REASON });

    // Reconcile ONLY the gen-2 unknown job (`gen2JobId`), leaving `oldJobIdA` (gen 1) unreconciled at the same frozen timestamp!
    // Exact `generationFloorAttemptId` watermark means `oldJobIdA` (gen 1) does NOT falsely re-block gen 2!
    await testDb.db.update(jobRuns)
      .set({ reconciledAt: h.clock.now() })
      .where(eq(jobRuns.publicId, gen2JobId));
    const clearedAtGen2 = await caller(admin).copies.liveFiles({ orderPublicId: orderId });
    expect(clearedAtGen2.items.find((r) => r.filePublicId === replaceFileA)).toMatchObject({
      canCopyNow: true,
      canRetry: false,
    });
    expect(await caller(admin).copies.copyNow({
      orderPublicId: orderId, filePublicId: replaceFileA, connectionPublicId: routeAConn.publicId, route: "order_files",
    })).toEqual({ queued: true });
  });
});

describe("Increment 16 (D/E): durable owner_ref_history_id anchor + customerRefForOrder across Route A, Route B, orderFolders, Copy now, Retry, and liveFiles", () => {
  it("resolves frozen-clock create -> change -> create, clock-backwards/earlier changed_at, anchor 0 -> first change, NULL pre-release fallback, post-purge erased: refusal, and ORDER_REF_ANCHOR_INVALID fail-closed logging", async () => {
    const idHarness = createTestDeps({ db: testDb.db });
    idHarness.deps.crypto = h.deps.crypto;
    const realIdentity = createIdentityModule(idHarness.deps);

    const frozenT = new Date("2026-06-15T12:00:00.123Z");
    const user1PublicId = ulid();
    await testDb.db.insert(users).values({
      id: 701,
      publicId: user1PublicId,
      emailEnc: "synthetic",
      emailIndex: "1".repeat(64),
      nameEnc: "synthetic",
      role: "customer",
      customerRef: "RPCUS-LEGACY701",
    });

    // 1. Anchor 0 (no history rows yet) at frozenT -> resolves RPCUS-LEGACY701
    const orderAId = ulid();
    expect(
      await resolveOrderStorageCustomerRef(
        realIdentity,
        { id: 701, publicId: user1PublicId, customerRef: "RPCUS-LEGACY701" },
        { orderPublicId: orderAId, refHistoryId: 0, createdAt: frozenT },
      ),
    ).toBe("RPCUS-LEGACY701");

    // 2. Frozen clock: create -> change -> create at the EXACT SAME millisecond `frozenT`!
    await testDb.db.insert(customerRefReservations).values([
      { reference: "RPCUS-LEGACY701", userId: 701, createdAt: frozenT, retiredAt: frozenT },
      { reference: "RPCUS-ZEUSGRE-11111111", userId: 701, createdAt: frozenT },
    ]);
    await testDb.db.insert(customerRefHistory).values({
      userId: 701,
      previousReference: "RPCUS-LEGACY701",
      newReference: "RPCUS-ZEUSGRE-11111111",
      changedByUserId: 1,
      reasonCode: "FORMAT_STANDARDISED",
      changedAt: frozenT,
    });
    await testDb.db.update(users).set({ customerRef: "RPCUS-ZEUSGRE-11111111" }).where(eq(users.id, 701));
    const [h1] = await testDb.db.select({ id: customerRefHistory.id }).from(customerRefHistory).where(eq(customerRefHistory.userId, 701));

    // Order A (`refHistoryId = 0`, created BEFORE the change at the exact same millisecond `frozenT`) STILL gets OLD ID!
    expect(
      await resolveOrderStorageCustomerRef(
        realIdentity,
        { id: 701, publicId: user1PublicId, customerRef: "RPCUS-ZEUSGRE-11111111" },
        { orderPublicId: orderAId, refHistoryId: 0, createdAt: frozenT },
      ),
    ).toBe("RPCUS-LEGACY701");

    // Order B (`refHistoryId = h1.id`, created AFTER the change at the exact same millisecond `frozenT`) gets NEW ID!
    const orderBId = ulid();
    expect(
      await resolveOrderStorageCustomerRef(
        realIdentity,
        { id: 701, publicId: user1PublicId, customerRef: "RPCUS-ZEUSGRE-11111111" },
        { orderPublicId: orderBId, refHistoryId: h1!.id, createdAt: frozenT },
      ),
    ).toBe("RPCUS-ZEUSGRE-11111111");

    // 3. Pre-release order (`refHistoryId = null`) fallback uses `customerRefAt(ownerId, createdAt)` (`<= at` rule)
    const preReleaseEarly = new Date("2026-01-10T12:00:00.000Z");
    expect(
      await resolveOrderStorageCustomerRef(
        realIdentity,
        { id: 701, publicId: user1PublicId, customerRef: "RPCUS-ZEUSGRE-11111111" },
        { orderPublicId: ulid(), refHistoryId: null, createdAt: preReleaseEarly },
      ),
    ).toBe("RPCUS-LEGACY701");
    expect(
      await resolveOrderStorageCustomerRef(
        realIdentity,
        { id: 701, publicId: user1PublicId, customerRef: "RPCUS-ZEUSGRE-11111111" },
        { orderPublicId: ulid(), refHistoryId: null, createdAt: frozenT },
      ),
    ).toBe("RPCUS-ZEUSGRE-11111111");

    // 4. Change committed AFTER Order B with an EARLIER `changed_at` (clock stepping backwards!) and an EQUAL `changed_at`:
    const backwardsT = new Date(frozenT.getTime() - 60_000);
    await testDb.db.insert(customerRefHistory).values([
      {
        userId: 701,
        previousReference: "RPCUS-ZEUSGRE-11111111",
        newReference: "RPCUS-ZEUSGRE-22222222",
        changedByUserId: 1,
        reasonCode: "ADMIN_CHANGE",
        changedAt: backwardsT,
      },
      {
        userId: 701,
        previousReference: "RPCUS-ZEUSGRE-22222222",
        newReference: "RPCUS-ZEUSGRE-33333333",
        changedByUserId: 1,
        reasonCode: "ADMIN_CHANGE",
        changedAt: frozenT,
      },
    ]);
    await testDb.db.update(users).set({ customerRef: "RPCUS-ZEUSGRE-33333333" }).where(eq(users.id, 701));

    // Order A (`refHistoryId = 0`) STILL resolves RPCUS-LEGACY701, and Order B (`refHistoryId = h1.id`) STILL resolves RPCUS-ZEUSGRE-11111111!
    expect(
      await resolveOrderStorageCustomerRef(
        realIdentity,
        { id: 701, publicId: user1PublicId, customerRef: "RPCUS-ZEUSGRE-33333333" },
        { orderPublicId: orderAId, refHistoryId: 0, createdAt: frozenT },
      ),
    ).toBe("RPCUS-LEGACY701");
    expect(
      await resolveOrderStorageCustomerRef(
        realIdentity,
        { id: 701, publicId: user1PublicId, customerRef: "RPCUS-ZEUSGRE-33333333" },
        { orderPublicId: orderBId, refHistoryId: h1!.id, createdAt: frozenT },
      ),
    ).toBe("RPCUS-ZEUSGRE-11111111");

    // 5. Customer with null ID (anchor 0 with no rows, then first change `null -> RPCUS-NULLUSR-99999999` at same frozenT)
    const nullUserPublicId = ulid();
    await testDb.db.insert(users).values({
      id: 702,
      publicId: nullUserPublicId,
      emailEnc: "synthetic",
      emailIndex: "2".repeat(64),
      nameEnc: "synthetic",
      role: "customer",
      customerRef: null,
    });
    const nullOrderId = ulid();
    expect(
      await resolveOrderStorageCustomerRef(
        realIdentity,
        { id: 702, publicId: nullUserPublicId, customerRef: null },
        { orderPublicId: nullOrderId, refHistoryId: 0, createdAt: frozenT },
      ),
    ).toBe(nullUserPublicId);

    await testDb.db.insert(customerRefHistory).values({
      userId: 702,
      previousReference: null,
      newReference: "RPCUS-NULLUSR-99999999",
      changedByUserId: 1,
      reasonCode: "ADMIN_CHANGE",
      changedAt: frozenT,
    });
    await testDb.db.update(users).set({ customerRef: "RPCUS-NULLUSR-99999999" }).where(eq(users.id, 702));
    const [hNullFirst] = await testDb.db
      .select({ id: customerRefHistory.id })
      .from(customerRefHistory)
      .where(eq(customerRefHistory.userId, 702));

    expect(
      await resolveOrderStorageCustomerRef(
        realIdentity,
        { id: 702, publicId: nullUserPublicId, customerRef: "RPCUS-NULLUSR-99999999" },
        { orderPublicId: nullOrderId, refHistoryId: 0, createdAt: frozenT },
      ),
    ).toBe(nullUserPublicId);
    expect(
      await resolveOrderStorageCustomerRef(
        realIdentity,
        { id: 702, publicId: nullUserPublicId, customerRef: "RPCUS-NULLUSR-99999999" },
        { orderPublicId: ulid(), refHistoryId: hNullFirst!.id, createdAt: frozenT },
      ),
    ).toBe("RPCUS-NULLUSR-99999999");

    // 6. Foreign or missing `refHistoryId` (`ORDER_REF_ANCHOR_INVALID`) fails closed (`null`) and logs ONE name-free error
    const badOrderId = ulid();
    const errSpy = vi.spyOn(h.deps.logger, "error");
    const reqCtx = newRequestContext("http", { correlationId: "corr-unit-anchor-invalid" });
    await runWithRequestContext(reqCtx, async () => {
      // Missing id (`999_999`) + foreign user's history id (`hNullFirst.id` belongs to 702, not 701) in same request context -> logs ONCE
      expect(
        await resolveOrderStorageCustomerRef(
          realIdentity,
          { id: 701, publicId: user1PublicId, customerRef: "RPCUS-ZEUSGRE-33333333" },
          { orderPublicId: badOrderId, refHistoryId: hNullFirst!.id, createdAt: frozenT },
          { logger: h.deps.logger },
        ),
      ).toBeNull();
      expect(
        await resolveOrderStorageCustomerRef(
          realIdentity,
          { id: 701, publicId: user1PublicId, customerRef: "RPCUS-ZEUSGRE-33333333" },
          { orderPublicId: badOrderId, refHistoryId: 999_999, createdAt: frozenT },
          { logger: h.deps.logger },
        ),
      ).toBeNull();
    });
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errSpy.mock.calls[0]?.[1]).toEqual({
      reasonCode: "ORDER_REF_ANCHOR_INVALID",
      orderPublicId: badOrderId,
      correlationId: "corr-unit-anchor-invalid",
    });
    expect(JSON.stringify(errSpy.mock.calls)).not.toContain("RPCUS-ZEUSGRE");
    errSpy.mockRestore();

    // 7. Post-purge `eraseCustomerRefsInTx` -> `customerRefForOrder` returns `erased:...` across 0, N, NULL, and invalid N; helper returns `null`
    const purgeAt = h.clock.now();
    await testDb.db.transaction(async (tx) => {
      await eraseCustomerRefsInTx(h.deps.crypto, tx, 701, purgeAt);
      await tx.update(users).set({ purgedAt: purgeAt }).where(eq(users.id, 701));
    });
    for (const refHistoryId of [0, h1!.id, null, 999_999] as const) {
      const raw = await realIdentity.customerRefForOrder(701, { refHistoryId, createdAt: frozenT });
      expect(raw?.startsWith("erased:")).toBe(true);
      expect(
        await resolveOrderStorageCustomerRef(
          realIdentity,
          { id: 701, publicId: user1PublicId, customerRef: null },
          { orderPublicId: orderAId, refHistoryId, createdAt: frozenT },
        ),
      ).toBeNull();
    }
  });

  it("preserves old folder tree, plan hash, Copy now, Retry, and sync tab state after conversion on Route A + extra library + Route B {customer_ref}, routes new orders to new ID, and handles reassignment", async () => {
    const idHarness = createTestDeps({ db: testDb.db });
    idHarness.deps.crypto = h.deps.crypto;
    const realIdentity = createIdentityModule(idHarness.deps);

    const owner1Id = 42;
    const owner1PublicId = customerId;
    const legacyRef = "RPCUS-A1B2CJJG5";
    const convertedRef = "RPCUS-ZEUSGRE-F8DU0JR2";
    const oldOrderId = orderId;
    const oldOrderRef = "RP-A1B2-ZEUGRE-OLD-001";
    // Frozen clock! Old Order 1 (`ownerRefHistoryId = 0`), bulk conversion (`FORMAT_STANDARDISED`), AND New Order 2
    // (`ownerRefHistoryId = convHistoryRow.id`) ALL occur at the EXACT SAME millisecond `frozenMoment`!
    const frozenMoment = new Date("2026-06-01T12:00:00.777Z");
    const oldOrderCreatedAt = frozenMoment;
    const conversionAt = frozenMoment;
    const newOrderCreatedAt = frozenMoment;

    await testDb.db.update(users).set({ customerRef: legacyRef }).where(eq(users.id, owner1Id));
    await testDb.db.insert(customerRefReservations).values({
      reference: legacyRef,
      userId: owner1Id,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    await testDb.db
      .update(orders)
      .set({ reference: oldOrderRef, projectName: "Ice Queen", createdAt: oldOrderCreatedAt, ownerRefHistoryId: 0 })
      .where(eq(orders.publicId, oldOrderId));

    // Configure extra library drive + Route B drive so Route A, extra order_folders, and Route B {customer_ref} are all active
    const extraDrive = graph.addDrive("Extra Order Folders Library", "documentLibrary", `${graph.site.webUrl}/Extra`);
    graph.site.drives.push(extraDrive.id);
    const extraDriveId = extraDrive.id;
    const routeBDrive = graph.addDrive("Route B Phase Files", "documentLibrary", `${graph.site.webUrl}/RouteB`);
    graph.site.drives.push(routeBDrive.id);
    const routeBDriveId = routeBDrive.id;

    const routeAConn = await createEnabled("Route A SharePoint");
    const extraConn = await createEnabled("Extra Order Folders Library", extraDriveId);
    const routeBConn = await approve("phase_files", routeBDriveId);

    const wfDef: FolderPlanDefinition = {
      states: [
        { key: "payment_received", label: "Payment Received", customerLabel: "Payment Received", kind: "initial" },
        { key: "in_prod", label: "In Production", customerLabel: "In Production", kind: "active" },
      ],
      stages: [
        {
          key: "p0",
          staffLabel: "Phase 0 Intake",
          statusKeys: ["payment_received"],
          folders: DEFAULT_STAGE_FOLDERS,
          fileSync: { ...DEFAULT_STAGE_FILE_SYNC },
        },
        {
          key: "p1",
          staffLabel: "Phase 1 Production",
          statusKeys: ["in_prod"],
          folders: { documents: "{customer_ref}/Docs", audio: "{customer_ref}/Audio" },
          fileSync: {
            originals: routeBConn.publicId,
            conversionStaging: null,
            intakeDelivery: null,
          },
        },
      ],
    };
    const wfSource = folderPlanSourceOf(wfDef);
    wfSource.template = "customers/{customer_ref}/orders/{order_ref}/{phase}";

    const newOrderPublicId = ulid();
    const newOrderRef = "RP-ZEUS-ZEUGRE-NEW-002";

    const orderRegistry = new Map<
      string,
      {
        id: number;
        publicId: string;
        ownerUserId: number;
        reference: string;
        name: string;
        createdAt: Date;
        ownerRefHistoryId: number | null;
      }
    >();
    const [oldOrderRow] = await testDb.db.select().from(orders).where(eq(orders.publicId, oldOrderId));
    orderRegistry.set(oldOrderId, {
      id: oldOrderRow!.id,
      publicId: oldOrderId,
      ownerUserId: owner1Id,
      reference: oldOrderRef,
      name: "Ice Queen",
      createdAt: oldOrderCreatedAt,
      ownerRefHistoryId: 0,
    });

    const userNames = new Map<number, string>([[owner1Id, "Zeus Greene"]]);
    let changeListener: OrderChangeListener | undefined;
    h.services.trash = createTrashRegistry();

    Object.assign(h.services.identity, {
      customerRefAt: realIdentity.customerRefAt,
      customerRefForOrder: realIdentity.customerRefForOrder,
      async getUser(userId: number) {
        const [u] = await testDb.db.select().from(users).where(eq(users.id, userId));
        if (!u) return null;
        return {
          id: u.id,
          publicId: u.publicId,
          status: "active",
          name: userNames.get(u.id) ?? "Zeus Greene",
          customerRef: u.customerRef,
        };
      },
    });

    Object.assign(h.services.orders, {
      registerChangeListener: (listener: OrderChangeListener) => {
        changeListener = listener;
      },
      async getOrderRefByPublicId(pubId: string) {
        const o = orderRegistry.get(pubId);
        return o
          ? {
              id: o.id,
              publicId: o.publicId,
              ownerUserId: o.ownerUserId,
              lockState: "none" as const,
              reference: o.reference,
              name: o.name,
              workflowVersionId: 1,
              statusKey: "payment_received",
              createdAt: o.createdAt,
              ownerRefHistoryId: o.ownerRefHistoryId,
            }
          : null;
      },
      async getOrderFolderPlanSource() {
        return wfSource;
      },
      async getOrderFileFolderRouting(input: { statusKey: string; stageKey?: string | null; kind?: "documents" | "audio" }) {
        const ph = phaseOf(wfSource, { stageKey: input.stageKey ?? null, statusKey: input.statusKey });
        return {
          slotTemplate: null,
          workflowTemplate: wfDef.storageFolder ?? null,
          phaseLabel: ph?.label ?? null,
          phaseKey: ph?.key ?? null,
          phaseFolder: ph ? phaseFolderTemplateOf(wfSource, ph.key, input.kind ?? "documents") : null,
          source: wfSource,
        };
      },
      stages: {
        async getOrderStageFileSync({ stageKey }: { stageKey: string }) {
          if (stageKey === "p1") {
            return {
              key: "p1",
              folders: { documents: "{customer_ref}/Docs", audio: "{customer_ref}/Audio" },
              fileSync: { originals: routeBConn.publicId, conversionStaging: null, intakeDelivery: null },
            };
          }
          return null;
        },
        async getOrderStageFileSyncBatch() {
          return new Map([
            [
              "p1",
              {
                key: "p1",
                folders: { documents: "{customer_ref}/Docs", audio: "{customer_ref}/Audio" },
                fileSync: { originals: routeBConn.publicId, conversionStaging: null, intakeDelivery: null },
              },
            ],
          ]);
        },
      },
    });

    // Dynamic `files.getOrderFileCopySource` + `listOrderFilesForSync` using the real `resolveOrderStorageCustomerRef`
    const fileRecords = new Map<
      string,
      {
        filePublicId: string;
        orderPublicId: string;
        displayName: string;
        statusKey: string;
        stageKey: string | null;
        storageKey: string;
        size: number;
        sha256: string;
        createdAt: Date;
      }
    >();
    h.services.files = {
      async getOrderFileCopySource(filePubId: string, tx?: unknown) {
        const rec = fileRecords.get(filePubId);
        if (!rec) throw new Error("missing file");
        const ord = orderRegistry.get(rec.orderPublicId)!;
        const ownerView = await h.services.identity.getUser(ord.ownerUserId);
        if (!ownerView) throw new Error("missing owner");
        const resolvedRef = await resolveOrderStorageCustomerRef(
          h.services.identity,
          ownerView,
          { orderPublicId: ord.publicId, refHistoryId: ord.ownerRefHistoryId, createdAt: ord.createdAt },
          { tx: tx as never, logger: h.deps.logger },
        );
        if (!resolvedRef) throw new Error("owner erased or anchor invalid");
        return {
          filePublicId: rec.filePublicId,
          customerName: ownerView.name,
          customerPublicId: ownerView.publicId,
          customerReference: resolvedRef,
          orderPublicId: ord.publicId,
          orderReference: ord.reference,
          orderName: ord.name,
          ownerUserId: ownerView.id,
          visibility: "customer_visible" as const,
          currentVersion: true,
          contentType: "application/pdf",
          displayName: rec.displayName,
          extension: "pdf",
          statusKey: rec.statusKey,
          stageKey: rec.stageKey,
          slotKey: null,
          derivative: false,
          conversionState: null,
          createdAt: rec.createdAt,
          storageKey: rec.storageKey,
          size: rec.size,
          sha256: rec.sha256,
        };
      },
      async listOrderFileCopyMetadata(_oid: string, ids: string[]) {
        return ids.flatMap((id) => {
          const rec = fileRecords.get(id);
          return rec ? [{ filePublicId: id, displayName: rec.displayName, sourceAvailable: true }] : [];
        });
      },
      async listOrderFilesForSync(oid: string, tx?: unknown) {
        const ord = orderRegistry.get(oid);
        const ownerView = ord ? await h.services.identity.getUser(ord.ownerUserId) : null;
        const resolvedRef =
          ord && ownerView
            ? await resolveOrderStorageCustomerRef(
                h.services.identity,
                ownerView,
                { orderPublicId: ord.publicId, refHistoryId: ord.ownerRefHistoryId, createdAt: ord.createdAt },
                { tx: tx as never, logger: h.deps.logger },
              )
            : null;
        return [...fileRecords.values()]
          .filter((r) => r.orderPublicId === oid)
          .map((r) => ({
            filePublicId: r.filePublicId,
            displayName: r.displayName,
            contentType: "application/pdf",
            statusKey: r.statusKey,
            slotKey: null,
            stageKey: r.stageKey,
            conversionState: null,
            sourceAvailable: resolvedRef !== null,
            createdAt: r.createdAt,
          }));
      },
    } as unknown as TestHarness["services"]["files"];

    async function insertOrderFile(opts: {
      orderPubId: string;
      displayName: string;
      statusKey: string;
      stageKey: string | null;
    }) {
      const ord = orderRegistry.get(opts.orderPubId)!;
      const fId = ulid();
      const saved = await h.storage.put(h.storage.newKey("files"), Buffer.from(`bytes-${opts.displayName}`));
      const now = h.clock.now();
      fileRecords.set(fId, {
        filePublicId: fId,
        orderPublicId: ord.publicId,
        displayName: opts.displayName,
        statusKey: opts.statusKey,
        stageKey: opts.stageKey,
        storageKey: saved.key,
        size: saved.size,
        sha256: saved.sha256,
        createdAt: now,
      });
      return fId;
    }

    await storage.assignments.set(admin, { purpose: "order_files", connectionPublicIds: [routeAConn.publicId] });
    // Approve template for extra library (`order_folders`)
    const tmplInfo = await caller(admin).orderFolderTemplate.get();
    const extraDestVer = tmplInfo.connections.find((c) => c.publicId === extraConn.publicId)!.destinationVersion;
    await caller(admin).orderFolderTemplate.save({
      expectedVersion: tmplInfo.version,
      folders: [{ name: "Archive", children: [] }],
      extraConnectionPublicIds: [extraConn.publicId],
      expectedExtraDestinationVersions: [{ connectionPublicId: extraConn.publicId, destinationVersion: extraDestVer }],
    });
    await storage.init?.();

    // Ensure folders for Old Order 1 BEFORE conversion
    await testDb.db.transaction((tx) => changeListener!({ kind: "created", orderId: oldOrderRow!.id, orderPublicId: oldOrderId }, tx));
    await h.jobs.runAll(ENSURE_ORDER_FOLDERS_JOB);

    const setsBefore = await testDb.db.select().from(storageOrderFolderSets).where(eq(storageOrderFolderSets.orderPublicId, oldOrderId));
    expect(setsBefore.length).toBeGreaterThanOrEqual(2);
    const planHashesBefore = new Map(setsBefore.map((s) => [s.connectionPublicId, s.planHash]));

    // Verify folders created under OLD customer ID on both Route A and Extra Library
    expect(
      graph.findByPath(graph.libraryDrive, ["customers", legacyRef, "orders", oldOrderRef, "p0", "Docs"]),
    ).toMatchObject({ folder: true });
    expect(
      graph.findByPath(extraDrive, ["customers", legacyRef, "orders", oldOrderRef]),
    ).toMatchObject({ folder: true });

    // Stage one Route A file + one Route B file that FAIL before conversion (so we test Retry after conversion!)
    const retryRouteAFile = await insertOrderFile({
      orderPubId: oldOrderId,
      displayName: "RetryRouteA.pdf",
      statusKey: "payment_received",
      stageKey: "p0",
    });
    const retryRouteBFile = await insertOrderFile({
      orderPubId: oldOrderId,
      displayName: "RetryRouteB.pdf",
      statusKey: "in_prod",
      stageKey: "p1",
    });
    // Also insert an uncopied Route A file before conversion so we test `Copy now` after conversion!
    const copyNowRouteAFile = await insertOrderFile({
      orderPubId: oldOrderId,
      displayName: "CopyNowRouteA.pdf",
      statusKey: "payment_received",
      stageKey: "p0",
    });

    h.services.jobAdmin = { canReplaceFailedOutboxJob: async () => true } as unknown as TestHarness["services"]["jobAdmin"];
    (graph as { supportsRawBody?: boolean }).supportsRawBody = false;
    let failUploads = true;
    graph.intercept(({ path }) => {
      if (failUploads && path.endsWith("/createUploadSession")) {
        throw new GraphTransportError("EGRESS_DENIED", false);
      }
      return undefined;
    });
    await testDb.db.transaction((tx) => storage.stageOrderFile(retryRouteAFile, tx, { orderPublicId: oldOrderId }));
    await testDb.db.transaction((tx) => storage.stageOrderFile(retryRouteBFile, tx, { orderPublicId: oldOrderId }));
    for (let i = 0; i < 6; i++) {
      await h.jobs.runAll(ORDER_FILE_COPY_JOB);
      await h.jobs.runAll(copyJob);
    }
    const attRowsA = await testDb.db
      .select({ jobPublicId: storageCopyAttempts.jobPublicId })
      .from(storageCopyAttempts)
      .where(eq(storageCopyAttempts.sourcePublicId, retryRouteAFile));
    const managedRowsB = await testDb.db
      .select({ jobPublicId: storageManagedFileCopies.jobPublicId })
      .from(storageManagedFileCopies)
      .where(eq(storageManagedFileCopies.sourcePublicId, retryRouteBFile));
    const insertedJobIds = new Set<string>();
    for (const { jobPublicId } of attRowsA) {
      if (jobPublicId && !insertedJobIds.has(jobPublicId)) {
        insertedJobIds.add(jobPublicId);
        await testDb.db.insert(jobRuns).values({
          publicId: jobPublicId,
          type: ORDER_FILE_COPY_JOB,
          state: "failed",
          correlationId: "synthetic-inc16-fail-a",
          allowRetry: false,
          attempt: 6,
          maxAttempts: 6,
          runAt: h.clock.now(),
        });
      }
    }
    for (const { jobPublicId } of managedRowsB) {
      if (jobPublicId && !insertedJobIds.has(jobPublicId)) {
        insertedJobIds.add(jobPublicId);
        await testDb.db.insert(jobRuns).values({
          publicId: jobPublicId,
          type: copyJob,
          state: "failed",
          correlationId: "synthetic-inc16-fail-b",
          allowRetry: false,
          attempt: 6,
          maxAttempts: 6,
          runAt: h.clock.now(),
        });
      }
    }
    failUploads = false;

    // Simulate bulk customer ID conversion (`FORMAT_STANDARDISED`) at `conversionAt`
    await testDb.db
      .update(customerRefReservations)
      .set({ retiredAt: conversionAt })
      .where(eq(customerRefReservations.reference, legacyRef));
    await testDb.db.insert(customerRefReservations).values({
      reference: convertedRef,
      userId: owner1Id,
      createdAt: conversionAt,
    });
    await testDb.db.insert(customerRefHistory).values({
      userId: owner1Id,
      previousReference: legacyRef,
      newReference: convertedRef,
      changedByUserId: 1,
      reasonCode: "FORMAT_STANDARDISED",
      changedAt: conversionAt,
    });
    await testDb.db.update(users).set({ customerRef: convertedRef }).where(eq(users.id, owner1Id));

    // R3.8: Re-running `ensure_order_folders` on Old Order 1 after conversion keeps the EXACT SAME plan hash
    // and creates NO second folder tree under `convertedRef`!
    await testDb.db.transaction((tx) => changeListener!({ kind: "updated", orderId: oldOrderRow!.id, orderPublicId: oldOrderId }, tx));
    await h.jobs.runAll(ENSURE_ORDER_FOLDERS_JOB);

    const setsAfter = await testDb.db.select().from(storageOrderFolderSets).where(eq(storageOrderFolderSets.orderPublicId, oldOrderId));
    for (const s of setsAfter) {
      expect(s.planHash).toBe(planHashesBefore.get(s.connectionPublicId));
    }
    expect(graph.findByPath(graph.libraryDrive, ["customers", convertedRef])).toBeNull();
    expect(graph.findByPath(graph.drives.get(extraDriveId)!, ["customers", convertedRef])).toBeNull();

    // R3.9: Sync tab (`copies.liveFiles`) on Old Order 1 after conversion shows NO false "destination changed"!
    const syncTabAfterConv = await caller(admin).copies.liveFiles({ orderPublicId: oldOrderId });
    for (const item of syncTabAfterConv.items) {
      expect(item.reason).not.toBe(DESTINATION_CHANGED_ACTIONABLE_REASON);
      expect(item.reason).not.toBe(COPY_ERROR_LOCATION_CHANGED_REASON);
    }
    const retryRowA = syncTabAfterConv.items.find((i) => i.filePublicId === retryRouteAFile)!;
    const retryRowB = syncTabAfterConv.items.find((i) => i.filePublicId === retryRouteBFile)!;
    const copyNowRowA = syncTabAfterConv.items.find((i) => i.filePublicId === copyNowRouteAFile)!;
    expect(retryRowA).toMatchObject({ state: "failed", canRetry: true });
    expect(retryRowB).toMatchObject({ state: "failed", canRetry: true });
    expect(copyNowRowA.canCopyNow).toBe(true);

    // Retry on BOTH Route A and Route B + Copy now on Route A + brand-new upload on Old Order 1 ALL stay in `legacyRef`!
    expect(retryRowA.attemptPublicId).toBeTruthy();
    expect(
      await caller(admin).copies.retryOrderFile({
        orderPublicId: oldOrderId,
        publicId: retryRowA.attemptPublicId!,
      }),
    ).toEqual({ queued: true });
    expect(
      await caller(admin).copies.copyNow({
        orderPublicId: oldOrderId,
        filePublicId: retryRouteBFile,
        connectionPublicId: routeBConn.publicId,
        route: "phase_files",
        role: retryRowB.role,
      }),
    ).toEqual({ queued: true });
    expect(
      await caller(admin).copies.copyNow({
        orderPublicId: oldOrderId,
        filePublicId: copyNowRouteAFile,
        connectionPublicId: routeAConn.publicId,
        route: "order_files",
      }),
    ).toEqual({ queued: true });

    const postConvUploadOldOrder = await insertOrderFile({
      orderPubId: oldOrderId,
      displayName: "UploadedAfterConvOldOrder.pdf",
      statusKey: "payment_received",
      stageKey: "p0",
    });
    await testDb.db.transaction((tx) => storage.stageOrderFile(postConvUploadOldOrder, tx, { orderPublicId: oldOrderId }));

    await h.jobs.runAll(ORDER_FILE_COPY_JOB);
    await h.jobs.runAll(copyJob);

    expect(
      graph.findByPath(graph.libraryDrive, [
        "customers",
        legacyRef,
        "orders",
        oldOrderRef,
        "p0",
        "Docs",
        `RetryRouteA - ${retryRouteAFile}.pdf`,
      ]),
    ).toMatchObject({ folder: false });
    expect(
      graph.findByPath(graph.libraryDrive, [
        "customers",
        legacyRef,
        "orders",
        oldOrderRef,
        "p0",
        "Docs",
        `CopyNowRouteA - ${copyNowRouteAFile}.pdf`,
      ]),
    ).toMatchObject({ folder: false });
    expect(
      graph.findByPath(graph.libraryDrive, [
        "customers",
        legacyRef,
        "orders",
        oldOrderRef,
        "p0",
        "Docs",
        `UploadedAfterConvOldOrder - ${postConvUploadOldOrder}.pdf`,
      ]),
    ).toMatchObject({ folder: false });
    expect(
      graph.findByPath(routeBDrive, [
        // Increment 18 (R17/R18): the frozen customer-ID root keeps the order-pinned (historical) ID.
        "customers", legacyRef, "orders", oldOrderRef,
        legacyRef,
        "Docs",
        `RetryRouteB - originals - ${retryRouteBFile}.pdf`,
      ]),
    ).toMatchObject({ folder: false });
    // Still ZERO folders under `convertedRef` for Old Order 1!
    expect(graph.findByPath(graph.libraryDrive, ["customers", convertedRef])).toBeNull();
    expect(
      graph.findByPath(routeBDrive, ["customers", legacyRef, "orders", oldOrderRef, convertedRef]),
    ).toBeNull();
    expect(
      graph.findByPath(routeBDrive, ["customers", convertedRef, "orders", oldOrderRef]),
    ).toBeNull();

    // R3.7 / E: Bulk conversion then NEW Order 2 at the EXACT SAME frozen millisecond (`newOrderCreatedAt === conversionAt`)
    // anchored to `convHistoryRow.id` -> uses `convertedRef`!
    const [convHistoryRow] = await testDb.db
      .select({ id: customerRefHistory.id })
      .from(customerRefHistory)
      .where(eq(customerRefHistory.userId, owner1Id));
    await testDb.db.insert(orders).values({
      publicId: newOrderPublicId,
      reference: newOrderRef,
      projectName: "Thunderbolt",
      ownerUserId: owner1Id,
      ownerRefHistoryId: convHistoryRow!.id,
      workflowVersionId: 1,
      statusKey: "payment_received",
      subtotalMinor: 0,
      totalMinor: 0,
      currency: "USD",
      createdAt: newOrderCreatedAt,
    });
    const [newOrderRow] = await testDb.db.select().from(orders).where(eq(orders.publicId, newOrderPublicId));
    orderRegistry.set(newOrderPublicId, {
      id: newOrderRow!.id,
      publicId: newOrderPublicId,
      ownerUserId: owner1Id,
      reference: newOrderRef,
      name: "Thunderbolt",
      createdAt: newOrderCreatedAt,
      ownerRefHistoryId: convHistoryRow!.id,
    });

    await testDb.db.transaction((tx) =>
      changeListener!({ kind: "created", orderId: newOrderRow!.id, orderPublicId: newOrderPublicId }, tx),
    );
    await h.jobs.runAll(ENSURE_ORDER_FOLDERS_JOB);

    const newOrderRouteAFile = await insertOrderFile({
      orderPubId: newOrderPublicId,
      displayName: "NewOrderIntake.pdf",
      statusKey: "payment_received",
      stageKey: "p0",
    });
    const newOrderRouteBFile = await insertOrderFile({
      orderPubId: newOrderPublicId,
      displayName: "NewOrderProd.pdf",
      statusKey: "in_prod",
      stageKey: "p1",
    });
    await testDb.db.transaction((tx) => storage.stageOrderFile(newOrderRouteAFile, tx, { orderPublicId: newOrderPublicId }));
    await testDb.db.transaction((tx) => storage.stageOrderFile(newOrderRouteBFile, tx, { orderPublicId: newOrderPublicId }));
    await h.jobs.runAll(ORDER_FILE_COPY_JOB);
    await h.jobs.runAll(copyJob);

    expect(
      graph.findByPath(graph.libraryDrive, [
        "customers",
        convertedRef,
        "orders",
        newOrderRef,
        "p0",
        "Docs",
        `NewOrderIntake - ${newOrderRouteAFile}.pdf`,
      ]),
    ).toMatchObject({ folder: false });
    expect(
      graph.findByPath(routeBDrive, [
        "customers", convertedRef, "orders", newOrderRef,
        convertedRef,
        "Docs",
        `NewOrderProd - originals - ${newOrderRouteBFile}.pdf`,
      ]),
    ).toMatchObject({ folder: false });

    // B/E: Reassigned order anchors to NEW owner's latest history row at reassignment (`owner2AtReassign`),
    // stays stable when owner2 subsequently changes ID at the same frozen millisecond, and preserves `ownerUserId` invalidation!
    const owner2Id = 84;
    const owner2PublicId = ulid();
    const owner2Initial = "RPCUS-OWNER2INI";
    const owner2AtReassign = "RPCUS-OWNER2REA";
    const owner2AfterReassign = "RPCUS-ATHENAP-88888888";
    userNames.set(owner2Id, "Athena Pallas");
    await testDb.db.insert(users).values({
      id: owner2Id,
      publicId: owner2PublicId,
      emailEnc: "synthetic",
      emailIndex: "8".repeat(64),
      nameEnc: "synthetic",
      role: "customer",
      customerRef: owner2AtReassign,
    });
    await testDb.db.insert(customerRefHistory).values({
      userId: owner2Id,
      previousReference: owner2Initial,
      newReference: owner2AtReassign,
      changedByUserId: 1,
      reasonCode: "ADMIN_CHANGE",
      changedAt: frozenMoment,
    });
    const [owner2ReassignHistory] = await testDb.db
      .select({ id: customerRefHistory.id })
      .from(customerRefHistory)
      .where(eq(customerRefHistory.userId, owner2Id));

    // Reassign Old Order 1 to owner2 (setting both `ownerUserId` and `ownerRefHistoryId` in one update)
    await testDb.db
      .update(orders)
      .set({ ownerUserId: owner2Id, ownerRefHistoryId: owner2ReassignHistory!.id })
      .where(eq(orders.publicId, oldOrderId));
    orderRegistry.get(oldOrderId)!.ownerUserId = owner2Id;
    orderRegistry.get(oldOrderId)!.ownerRefHistoryId = owner2ReassignHistory!.id;

    // Immediately after reassignment (at the SAME frozen millisecond!), owner2 changes ID again -> reassigned order MUST stay on `owner2AtReassign`!
    await testDb.db.insert(customerRefHistory).values({
      userId: owner2Id,
      previousReference: owner2AtReassign,
      newReference: owner2AfterReassign,
      changedByUserId: 1,
      reasonCode: "FORMAT_STANDARDISED",
      changedAt: frozenMoment,
    });
    await testDb.db.update(users).set({ customerRef: owner2AfterReassign }).where(eq(users.id, owner2Id));

    // Existing copies from owner1 keep today's `ownerUserId` invalidation (`canRetry: false, canCopyNow: false`)!
    const reassignedSyncTab = await caller(admin).copies.liveFiles({ orderPublicId: oldOrderId });
    const reassignedFileRow = reassignedSyncTab.items.find((i) => i.filePublicId === retryRouteAFile)!;
    expect(reassignedFileRow.canRetry).toBe(false);
    expect(reassignedFileRow.canCopyNow).toBe(false);
    await expect(
      caller(admin).copies.copyNow({
        orderPublicId: oldOrderId,
        filePublicId: retryRouteAFile,
        connectionPublicId: routeAConn.publicId,
        route: "order_files",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Folder provisioning + fresh file upload on the reassigned order resolve to `owner2AtReassign`, NOT `owner2AfterReassign`!
    await testDb.db.transaction((tx) => changeListener!({ kind: "updated", orderId: oldOrderRow!.id, orderPublicId: oldOrderId }, tx));
    await h.jobs.runAll(ENSURE_ORDER_FOLDERS_JOB);

    const reassignedUploadFile = await insertOrderFile({
      orderPubId: oldOrderId,
      displayName: "AfterReassign.pdf",
      statusKey: "payment_received",
      stageKey: "p0",
    });
    await testDb.db.transaction((tx) => storage.stageOrderFile(reassignedUploadFile, tx, { orderPublicId: oldOrderId }));
    await h.jobs.runAll(ORDER_FILE_COPY_JOB);

    expect(
      graph.findByPath(graph.libraryDrive, [
        "customers",
        owner2AtReassign,
        "orders",
        oldOrderRef,
        "p0",
        "Docs",
        `AfterReassign - ${reassignedUploadFile}.pdf`,
      ]),
    ).toMatchObject({ folder: false });
    expect(
      graph.findByPath(extraDrive, ["customers", owner2AtReassign, "orders", oldOrderRef]),
    ).toMatchObject({ folder: true });
    expect(graph.findByPath(graph.libraryDrive, ["customers", owner2AfterReassign])).toBeNull();
    expect(graph.findByPath(extraDrive, ["customers", owner2AfterReassign])).toBeNull();

    // Lead condition on `ORDER_REF_ANCHOR_INVALID` (corrupt / foreign `ownerRefHistoryId`):
    // builds no path, refuses Copy now / liveFiles with plain unavailable reason, never breaks pages/lists
    // (`orderFolders.forOrder`, `orderFolders.ensureNow`, `copies.forOrder`, `copies.liveFiles`), and logs
    // ONE name-free error per request with `orderPublicId` and `correlationId`.
    const invalidAnchorFile = await insertOrderFile({
      orderPubId: oldOrderId,
      displayName: "InvalidAnchorDoc.pdf",
      statusKey: "payment_received",
      stageKey: "p0",
    });
    orderRegistry.get(oldOrderId)!.ownerRefHistoryId = convHistoryRow!.id; // belongs to owner1, NOT owner2!

    const errSpy = vi.spyOn(h.deps.logger, "error");
    const liveFilesCorrCtx = newRequestContext("http", { correlationId: "corr-livefiles-anchor-001" });
    const badLiveFiles = await runWithRequestContext(liveFilesCorrCtx, () =>
      caller(admin).copies.liveFiles({ orderPublicId: oldOrderId }),
    );
    const badLiveRow = badLiveFiles.items.find((i) => i.filePublicId === invalidAnchorFile)!;
    expect(badLiveRow.canCopyNow).toBe(false);
    expect(badLiveRow.canRetry).toBe(false);
    expect(badLiveRow.reason).toBe(
      "This file is no longer available in ReadyPackets. Upload the file again if a copy is still needed.",
    );
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errSpy.mock.calls[0]?.[1]).toEqual({
      reasonCode: "ORDER_REF_ANCHOR_INVALID",
      orderPublicId: oldOrderId,
      correlationId: "corr-livefiles-anchor-001",
    });
    expect(JSON.stringify(errSpy.mock.calls)).not.toContain("Athena");
    expect(JSON.stringify(errSpy.mock.calls)).not.toContain("Zeus");
    expect(JSON.stringify(errSpy.mock.calls)).not.toContain(owner2AfterReassign);

    errSpy.mockClear();
    const copyNowCorrCtx = newRequestContext("http", { correlationId: "corr-copynow-anchor-002" });
    await expect(
      runWithRequestContext(copyNowCorrCtx, () =>
        caller(admin).copies.copyNow({
          orderPublicId: oldOrderId,
          filePublicId: invalidAnchorFile,
          connectionPublicId: routeAConn.publicId,
          route: "order_files",
          role: null,
        }),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT", message: COPY_ERROR_UNAVAILABLE_REASON });
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errSpy.mock.calls[0]?.[1]).toEqual({
      reasonCode: "ORDER_REF_ANCHOR_INVALID",
      orderPublicId: oldOrderId,
      correlationId: "corr-copynow-anchor-002",
    });

    // `orderFolders.forOrder`, `orderFolders.ensureNow`, and `copies.forOrder` never break the page or list!
    errSpy.mockClear();
    const foldersCorrCtx = newRequestContext("http", { correlationId: "corr-folders-anchor-003" });
    const folderViewOnInvalid = await runWithRequestContext(foldersCorrCtx, () =>
      caller(admin).orderFolders.forOrder({ orderPublicId: oldOrderId }),
    );
    expect(folderViewOnInvalid).toEqual({ items: [] });
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errSpy.mock.calls[0]?.[1]).toEqual({
      reasonCode: "ORDER_REF_ANCHOR_INVALID",
      orderPublicId: oldOrderId,
      correlationId: "corr-folders-anchor-003",
    });

    await expect(
      caller(admin).orderFolders.ensureNow({ orderPublicId: oldOrderId }),
    ).resolves.toEqual({ queued: false, destinations: 0 });
    const historyListOnInvalid = await caller(admin).copies.forOrder({ orderPublicId: oldOrderId });
    expect(historyListOnInvalid.items.every((r) => r.canRetry === false)).toBe(true);
    errSpy.mockRestore();

    // Restore valid anchor before testing post-purge `erased:` refusal
    orderRegistry.get(oldOrderId)!.ownerRefHistoryId = owner2ReassignHistory!.id;

    // Post-purge (b90a0f4): `eraseCustomerRefsInTx` sets `users.customer_ref = null` while `customerRefAt`
    // returns `erased:<base32>`. Folder provisioning must never build a path from `erased:...`, and sync/Copy now
    // must refuse with a plain reason.
    const purgeNow = h.clock.now();
    await testDb.db.transaction(async (tx) => {
      await eraseCustomerRefsInTx(h.deps.crypto, tx, owner2Id, purgeNow);
      await tx.update(users).set({ purgedAt: purgeNow }).where(eq(users.id, owner2Id));
    });
    const erasedToken = await realIdentity.customerRefForOrder(owner2Id, {
      refHistoryId: owner2ReassignHistory!.id,
      createdAt: oldOrderCreatedAt,
    });
    expect(erasedToken?.startsWith("erased:")).toBe(true);

    const purgedUploadFile = await insertOrderFile({
      orderPubId: oldOrderId,
      displayName: "PurgedOwner",
      statusKey: "payment_received",
      stageKey: "p0",
    });
    await testDb.db.transaction((tx) => changeListener!({ kind: "updated", orderId: oldOrderRow!.id, orderPublicId: oldOrderId }, tx));
    await h.jobs.runAll(ENSURE_ORDER_FOLDERS_JOB);

    const syncAfterPurge = await caller(admin).copies.liveFiles({ orderPublicId: oldOrderId });
    const purgedRow = syncAfterPurge.items.find((i) => i.filePublicId === purgedUploadFile)!;
    expect(purgedRow.canCopyNow).toBe(false);
    expect(purgedRow.canRetry).toBe(false);
    expect(purgedRow.reason).toBe(
      "This file is no longer available in ReadyPackets. Upload the file again if a copy is still needed.",
    );
    await expect(
      caller(admin).copies.copyNow({
        orderPublicId: oldOrderId,
        filePublicId: purgedUploadFile,
        connectionPublicId: routeAConn.publicId,
        route: "order_files",
        role: null,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT", message: COPY_ERROR_UNAVAILABLE_REASON });
    expect(graph.findByPath(graph.libraryDrive, ["customers", erasedToken!])).toBeNull();
    expect(graph.findByPath(extraDrive, ["customers", erasedToken!])).toBeNull();
  });
});