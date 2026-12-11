/**
 * Increment 19: "Open SharePoint folder" (docs/engineering/INCREMENT_19_CONTRACT.md R4–R16, R24). Fake Graph only,
 * synthetic data only (Zeus Greene, RPCUS-A1B2CJJG5, contoso.sharepoint.com).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { OrderFolderPlanSource } from "../../../shared/orderFolderPlan.js";
import { createTestDeps, fakePrincipal, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { notFound } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { Logger, SessionPrincipal } from "../../core/types.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { jobAttempts, jobRuns } from "../jobs/schema.js";
import { customerRefHistory, customerRefReservations, users } from "../identity/schema.js";
import { orders } from "../orders/schema.js";
import type { OrderChangeListener } from "../orders/orderService.js";
import { createTrashRegistry } from "../trash/ports.js";
import { createGraphDriveAdapter, graphDriveDefinitions } from "./adapters/graphDrive.js";
import { FakeGraph } from "./adapters/graphDriveFake.js";
import { createStorageModule, type StorageModule } from "./index.js";
import { FOLDER_LINK_LIMITS } from "./orderFolderLinks.js";
import { validateFolderLinkUrl } from "./orderFolderLinkUrl.js";
import { ENSURE_ORDER_FOLDERS_JOB } from "./orderFolders.js";
import { storageRouter } from "./router.js";
import {
  storageAssignments, storageConnections, storageCopyAttempts, storageFileCopies, storageManagedFileCopies,
  storageManagedOrderRoots, storageOrderFolderRuns, storageOrderFolderSets, storageOrderFolderTemplates,
} from "./schema.js";

const DRIVE = "https://contoso.sharepoint.com/sites/Orders/Shared%20Documents";
const ITEM = `${DRIVE}/customers/RPCUS-A1B2CJJG5/orders/SYN-ICE-QUEEN`;

describe("validateFolderLinkUrl (R9, DL1)", () => {
  const check = (itemWebUrl: string, overrides: Partial<Parameters<typeof validateFolderLinkUrl>[0]> = {}) =>
    validateFolderLinkUrl({ itemWebUrl, driveWebUrl: DRIVE, kind: "sharepoint", siteUrl: "https://contoso.sharepoint.com/sites/Orders", ...overrides });

  it("returns the validated href for a folder below the drive", () => {
    expect(check(ITEM)).toBe(ITEM);
    expect(check(`${DRIVE.replace("Shared%20Documents", "shared%20documents")}/A`)).toBe(`${DRIVE.replace("Shared%20Documents", "shared%20documents")}/A`);
    expect(check(ITEM.replace("contoso.sharepoint.com", "contoso.sharepoint.com:443"))).toBe(ITEM);
    expect(check(ITEM, { siteUrl: "" })).toBe(ITEM);
    expect(validateFolderLinkUrl({ kind: "onedrive", driveWebUrl: "https://contoso-my.sharepoint.com/personal/ops_contoso_example_test/Documents",
      itemWebUrl: "https://contoso-my.sharepoint.com/personal/ops_contoso_example_test/Documents/customers/X" }))
      .toBe("https://contoso-my.sharepoint.com/personal/ops_contoso_example_test/Documents/customers/X");
  });

  it.each([
    ["http scheme", ITEM.replace("https:", "http:")],
    ["userinfo", ITEM.replace("https://", "https://user:pw@")],
    ["other port", ITEM.replace("contoso.sharepoint.com", "contoso.sharepoint.com:8443")],
    ["fragment", `${ITEM}#x`],
    ["empty fragment", `${ITEM}#`],
    ["query", `${ITEM}?web=1`],
    ["wrong host", ITEM.replace("contoso.sharepoint.com", "evil.example.test")],
    ["other tenant", ITEM.replace("contoso.sharepoint.com", "fabrikam.sharepoint.com")],
    ["personal host for SharePoint", ITEM.replace("contoso.sharepoint.com", "contoso-my.sharepoint.com")],
    ["sovereign cloud", ITEM.replace("sharepoint.com", "sharepoint.us")],
    ["path outside the drive", "https://contoso.sharepoint.com/sites/Other/Shared%20Documents/A"],
    ["the drive itself", DRIVE],
    ["string-prefix sibling library", `${DRIVE}2/customers/A`],
    ["encoded slash", `${DRIVE}/a%2Fb`],
    ["encoded slash lower case", `${DRIVE}/a%2fb`],
    ["encoded backslash", `${DRIVE}/a%5Cb`],
    ["raw backslash", `${DRIVE}/a\\b`],
    ["encoded NUL", `${DRIVE}/a%00b`],
    ["encoded control", `${DRIVE}/a%1Fb`],
    ["encoded DEL", `${DRIVE}/a%7Fb`],
    ["dot segment", `${DRIVE}/./a`],
    ["dot-dot segment", `${DRIVE}/../Shared%20Documents/a`],
    ["encoded dot-dot", `${DRIVE}/%2e%2e/a`],
    ["empty segment", `${DRIVE}//a`],
    ["trailing slash", `${DRIVE}/a/`],
    ["malformed encoding", `${DRIVE}/a%E0%A4%A`],
    ["raw space", `${DRIVE}/a b`],
    ["over-long", `${DRIVE}/${"a".repeat(2048)}`],
    ["not a URL", "javascript:alert(1)"],
  ])("refuses %s", (_label, url) => {
    expect(check(url)).toBeNull();
  });

  it("refuses a host that differs from the configured site or the drive", () => {
    expect(check(ITEM, { siteUrl: "https://fabrikam.sharepoint.com/sites/Orders" })).toBeNull();
    expect(check(ITEM, { driveWebUrl: DRIVE.replace("contoso", "fabrikam") })).toBeNull();
    expect(check(ITEM, { kind: "onedrive" })).toBeNull();
  });
});

describe("Graph adapter folderWebUrl (R8)", () => {
  it("returns the provider addresses with two read-only GETs and refuses shortcuts and files", async () => {
    const graph = new FakeGraph();
    const config = { tenantId: "33333333-3333-4333-8333-333333333333", clientId: "44444444-4444-4444-8444-444444444444",
      driveId: graph.libraryDrive.id, rootFolderPath: "Root" };
    const adapter = createGraphDriveAdapter(graph, config, { clientSecret: graph.validSecret });
    await adapter.ensureFolder(["A", "B"]);
    graph.calls.length = 0;
    const signal = new AbortController().signal;
    expect(await adapter.folderWebUrl!(["A", "B"], signal)).toEqual({ itemWebUrl: `${DRIVE}/Root/A/B`, driveWebUrl: DRIVE });
    // The drive address was cached by ensureFolder on this instance; the service creates a fresh adapter per call.
    expect(graph.calls.map(({ method }) => method)).toEqual(["GET"]);
    await expect(adapter.folderWebUrl!(["A", "missing"], signal)).rejects.toMatchObject({ code: "DESTINATION_NOT_FOUND" });
    graph.findByPath(graph.libraryDrive, ["Root", "A", "B"])!.remote = true;
    await expect(adapter.folderWebUrl!(["A", "B"], signal)).rejects.toMatchObject({ code: "DESTINATION_NOT_FOUND" });
    graph.findByPath(graph.libraryDrive, ["Root", "A", "B"])!.folder = false;
    graph.findByPath(graph.libraryDrive, ["Root", "A", "B"])!.remote = false;
    await expect(adapter.folderWebUrl!(["A", "B"], signal)).rejects.toMatchObject({ code: "DESTINATION_NOT_FOUND" });
    graph.intercept(({ path }) => (path.includes("/root:/") ? { status: 503, headers: { "retry-after": "7" }, body: null } : undefined));
    await expect(adapter.folderWebUrl!(["A"], signal)).rejects.toMatchObject({ code: "RATE_LIMITED", retryAfterSeconds: 7 });
    await expect(adapter.folderWebUrl!(["..", "A"], signal)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(graph.calls.every(({ method }) => method === "GET")).toBe(true);
  });

  it("works on a OneDrive drive", async () => {
    const graph = new FakeGraph();
    const personal = graph.drives.get(graph.users.get("ops@contoso.example.test")!)!;
    const adapter = createGraphDriveAdapter(graph, { tenantId: "33333333-3333-4333-8333-333333333333",
      clientId: "44444444-4444-4444-8444-444444444444", driveId: personal.id, rootFolderPath: "" }, { clientSecret: graph.validSecret });
    await adapter.ensureFolder(["customers", "X"]);
    const found = await adapter.folderWebUrl!(["customers", "X"], new AbortController().signal);
    expect(validateFolderLinkUrl({ ...found, kind: "onedrive" })).toBe(`${personal.webUrl}/customers/X`);
  });
});

let testDb: TestDb;
let h: TestHarness;
let storage: StorageModule;
let graph: FakeGraph;
let admin: SessionPrincipal;
let orderId: string;
let customerId: string;
let source: OrderFolderPlanSource;
let change: OrderChangeListener;
let logs: string[];
const tables = { storageAssignments, storageConnections, storageCopyAttempts, storageFileCopies,
  storageManagedFileCopies, storageManagedOrderRoots, storageOrderFolderRuns, storageOrderFolderSets, storageOrderFolderTemplates,
  jobAttempts, jobRuns, customerRefHistory, customerRefReservations, orders, users };

const capture = (): Logger => {
  const write = (level: string) => (message: string, fields?: unknown) => { logs.push(`${level} ${message} ${JSON.stringify(fields ?? {})}`); };
  const logger: Logger = { debug: write("debug"), info: write("info"), warn: write("warn"), error: write("error"), child: () => logger };
  return logger;
};

beforeAll(async () => { testDb = await createTestDb({ schema: tables }); });
afterAll(async () => { await testDb?.cleanup(); });
beforeEach(async () => {
  for (const table of Object.values(tables)) await testDb.db.delete(table);
  logs = [];
  h = createTestDeps({ db: testDb.db });
  h.deps.logger = capture();
  storage = createStorageModule(h.deps);
  h.services.storageConnections = storage;
  graph = new FakeGraph();
  storage.registerAdapter("sharepoint", graphDriveDefinitions(graph).sharepoint);
  admin = fakePrincipal({ role: "admin", stepUpAt: h.clock.now() });
  customerId = ulid();
  orderId = ulid();
  source = { format: 3, template: "customers/{customer_ref}/orders/{order_ref}/{phase}", slots: [],
    phases: [{ key: "intake", label: "Intake", literal: false, statusKeys: ["intake"],
      folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio" }, fileSync: [] }] };
  h.services.trash = createTrashRegistry();
  h.services.identity = {
    sessions: { assertCurrent: async (p: SessionPrincipal) => ({ role: p.role, pendingSteps: [], stepUpAt: p.stepUpAt }) },
    getUser: async () => ({ id: 42, publicId: customerId, status: "active", name: "Zeus Greene", customerRef: "RPCUS-A1B2CJJG5" }),
  } as unknown as TestHarness["services"]["identity"];
  h.services.orders = {
    async assertCanReadOrder() { return {}; },
    registerChangeListener: (listener: OrderChangeListener) => { change = listener; },
    getOrderRefByPublicId: async (publicId: string) => publicId === orderId
      ? { id: 1, publicId, ownerUserId: 42, reference: "SYN-ICE-QUEEN", name: "Ice Queen", workflowVersionId: 1, statusKey: "open" } : null,
    getOrderFolderPlanSource: async () => source,
    listWorkflowFolderSummaries: async () => [],
  } as unknown as TestHarness["services"]["orders"];
  h.services.opsAlerts = { emit: async () => {}, resolve: async () => {} } as unknown as TestHarness["services"]["opsAlerts"];
  await testDb.db.insert(users).values({ id: 42, publicId: customerId, emailEnc: "synthetic", emailIndex: "a".repeat(64), nameEnc: "synthetic", role: "customer" });
  await testDb.db.insert(orders).values({ publicId: orderId, reference: "SYN-ICE-QUEEN", projectName: "Synthetic", ownerUserId: 42,
    workflowVersionId: 1, statusKey: "intake", subtotalMinor: 0, totalMinor: 0, currency: "USD" });
  await storage.init?.();
});

function caller(session: SessionPrincipal | null) {
  return createCallerFactory(storageRouter)({ services: h.services, session, request: newRequestContext("test"),
    transport: { issue() {}, clear() {} } });
}

async function createEnabled(label: string, driveId = graph.libraryDrive.id) {
  const r = await storage.connections.create(admin, { kind: "sharepoint", name: label, config: {
    tenantId: "33333333-3333-4333-8333-333333333333", clientId: "44444444-4444-4444-8444-444444444444",
    siteUrl: graph.site.webUrl, siteId: graph.site.id, driveId, driveName: label, rootFolderPath: "",
  }, credentials: { clientSecret: graph.validSecret } });
  const tested = await storage.connections.test(admin, { publicId: r.publicId, expectedVersion: r.version });
  return storage.connections.update(admin, { publicId: r.publicId, expectedVersion: tested.version, enabled: true });
}
async function approve(label: string, driveId?: string) {
  const r = await createEnabled(label, driveId);
  const input = { publicId: r.publicId, expectedVersion: r.version };
  expect(await storage.fileSync.testTarget(admin, input, "test-target")).toEqual({ ok: true, code: "OK" });
  await storage.fileSync.setTarget(admin, { ...input, mode: "phase_files", confirm: true }, "approve-target");
  return r;
}
const anotherDrive = (label: string) => {
  const drive = graph.addDrive(label, "documentLibrary", `${graph.site.webUrl}/${encodeURIComponent(label)}`);
  graph.site.drives.push(drive.id);
  return drive;
};
const routeA = async (label = "Contoso Orders") => {
  const r = await createEnabled(label);
  await storage.assignments.set(admin, { purpose: "order_files", connectionPublicIds: [r.publicId] });
  return r;
};
const provision = async () => {
  await testDb.db.transaction((tx) => change({ kind: "created", orderId: 1, orderPublicId: orderId }, tx));
  await h.jobs.runAll(ENSURE_ORDER_FOLDERS_JOB);
};
const order = () => ({ orderPublicId: orderId });
const links = (who: SessionPrincipal = admin) => caller(who).orderFolders.links(order());
const open = (targetId: string, who: SessionPrincipal = admin) => caller(who).orderFolders.openLink({ ...order(), targetId });
const issued = () => h.audit.events.filter((event) => event.eventName === "storage.order_folder.link_issued");
const anchorPath = ["customers", "RPCUS-A1B2CJJG5", "orders", "SYN-ICE-QUEEN"];

describe("storage.orderFolders.links and openLink (increment 19)", () => {
  it("lists nothing without a Microsoft 365 destination", async () => {
    expect(await links()).toEqual({ items: [] });
  });

  it("lists route A as not created, then opens the validated folder address after provisioning, without Graph on list", async () => {
    const a = await routeA();
    const before = graph.calls.length;
    expect((await links()).items).toEqual([{ targetId: `${a.publicId}:order_files`, connectionName: "Contoso Orders", kind: "sharepoint",
      route: "order_files", primary: true, available: false, reasonCode: "STORAGE_FOLDER_LINK_NOT_CREATED" }]);
    await expect(open(`${a.publicId}:order_files`)).rejects.toMatchObject({ cause: { reasonCode: "STORAGE_FOLDER_LINK_NOT_CREATED" } });
    expect(graph.calls.length).toBe(before);
    await provision();
    const listed = graph.calls.length;
    expect((await links()).items[0]).toMatchObject({ available: true, reasonCode: null, primary: true });
    expect(graph.calls.length).toBe(listed);
    const { url } = await open(`${a.publicId}:order_files`);
    expect(url).toBe(ITEM);
    const issue = graph.calls.slice(listed);
    expect(issue.map(({ method }) => method)).toEqual(["GET", "GET"]);
    expect(issue.some(({ path }) => /createLink|invite|permissions/u.test(path))).toBe(false);
    expect(h.rateLimiter.calls).toContainEqual({ category: "expensive", key: `storage-folder-link:u:${admin.userId}` });
    expect(issued()).toEqual([expect.objectContaining({ outcome: "failed", reasonCode: "STORAGE_FOLDER_LINK_NOT_CREATED",
      attributes: { route: "order_files", library_kind: "sharepoint" } }), expect.objectContaining({ category: "integration", action: "open_folder_link", outcome: "completed",
      resource: { type: "order", publicId: orderId }, attributes: { route: "order_files", library_kind: "sharepoint" } })]);
    const recorded = JSON.stringify([h.audit.events, logs]);
    for (const secret of ["contoso.sharepoint.com", "Shared", "RPCUS-A1B2CJJG5", "SYN-ICE-QUEEN", "customers"]) {
      expect(recorded).not.toContain(secret);
    }
  });

  it("refuses a workflow folder without an order folder (NO_ORDER_FOLDER) and a customer with no path (NO_PATH)", async () => {
    source.template = "{customer_ref}/{order_name}/{phase}";
    const a = await routeA();
    await provision();
    expect((await links()).items).toMatchObject([{ route: "order_files", available: false, reasonCode: "STORAGE_FOLDER_LINK_NO_ORDER_FOLDER" }]);
    await expect(open(`${a.publicId}:order_files`)).rejects.toMatchObject({ cause: { reasonCode: "STORAGE_FOLDER_LINK_NO_ORDER_FOLDER" } });
    Object.assign(h.services.identity, { getUser: async () => ({ id: 42, publicId: customerId, status: "disabled", name: "Zeus Greene" }) });
    expect((await links()).items).toMatchObject([{ route: "order_files", available: false, reasonCode: "STORAGE_FOLDER_LINK_NO_PATH" }]);
  });

  it("orders route A, route B and a folder-only library, never making a folder-only library primary", async () => {
    const a = await routeA("Contoso Orders");
    const b = anotherDrive("Phase Library");
    const extra = anotherDrive("Default Library");
    const phase = await approve("Phase Library", b.id);
    source.phases[0]!.fileSync = [phase.publicId];
    const folderOnly = await createEnabled("Default Library", extra.id);
    const connections = (await caller(admin).orderFolderTemplate.get()).connections;
    await caller(admin).orderFolderTemplate.save({ expectedVersion: 0, folders: [{ name: "Stage One", children: [] }],
      extraConnectionPublicIds: [folderOnly.publicId], expectedExtraDestinationVersions: [{ connectionPublicId: folderOnly.publicId,
        destinationVersion: connections.find(({ publicId }) => publicId === folderOnly.publicId)!.destinationVersion }] });
    const pending = (await links()).items;
    expect(pending.map(({ route, primary, reasonCode }) => [route, primary, reasonCode])).toEqual([
      ["order_files", true, "STORAGE_FOLDER_LINK_NOT_CREATED"],
      ["phase_files", false, "STORAGE_FOLDER_LINK_NOT_CREATED"],
      ["order_folders", false, "STORAGE_FOLDER_LINK_NOT_CREATED"],
    ]);
    await provision();
    const items = (await links()).items;
    expect(items.map(({ targetId, available }) => [targetId, available])).toEqual([
      [`${a.publicId}:order_files`, true], [`${phase.publicId}:phase_files`, true], [`${folderOnly.publicId}:order_folders`, true],
    ]);
    expect((await open(`${phase.publicId}:phase_files`)).url).toBe(`${b.webUrl}/${anchorPath.join("/")}`);
    expect((await open(`${folderOnly.publicId}:order_folders`)).url).toBe(`${extra.webUrl}/${anchorPath.join("/")}`);
    // Only folder-only items: nothing is primary.
    await storage.assignments.set(admin, { purpose: "order_files", connectionPublicIds: [] });
    source.phases[0]!.fileSync = [];
    expect((await links()).items).toMatchObject([{ route: "order_folders", primary: false }]);
  });

  it("lists two trees on one connection: route A without an order folder and the frozen phase root", async () => {
    source.template = "{customer_ref}/{order_name}/{phase}";
    const both = await approve("Contoso Orders");
    await storage.assignments.set(admin, { purpose: "order_files", connectionPublicIds: [both.publicId] });
    source.phases[0]!.fileSync = [both.publicId];
    await provision();
    const items = (await links()).items;
    expect(items.map(({ targetId, primary, reasonCode }) => [targetId, primary, reasonCode])).toEqual([
      [`${both.publicId}:order_files`, false, "STORAGE_FOLDER_LINK_NO_ORDER_FOLDER"],
      [`${both.publicId}:phase_files`, true, null],
    ]);
    expect((await open(`${both.publicId}:phase_files`)).url).toBe(ITEM);
  });

  it("maps Graph 404, shortcut, 403, 429 and 503 without changing the ledger, honouring Retry-After with no Graph call", async () => {
    const a = await routeA();
    await provision();
    const id = `${a.publicId}:order_files`;
    const ledger = JSON.stringify(await testDb.db.select().from(storageOrderFolderSets));
    const queued = h.jobs.enqueued.length;
    const folder = graph.findByPath(graph.libraryDrive, anchorPath)!;
    folder.remote = true;
    await expect(open(id)).rejects.toMatchObject({ cause: { reasonCode: "STORAGE_FOLDER_LINK_NOT_FOUND", code: "CONFLICT" } });
    folder.remote = false;
    folder.name = "Renamed";
    await expect(open(id)).rejects.toMatchObject({ cause: { reasonCode: "STORAGE_FOLDER_LINK_NOT_FOUND" } });
    folder.name = "SYN-ICE-QUEEN";
    expect(JSON.stringify(await testDb.db.select().from(storageOrderFolderSets))).toBe(ledger);
    expect(h.jobs.enqueued.length).toBe(queued);
    graph.intercept(({ path }) => (path.includes("/root:/") ? { status: 403, headers: {}, body: null } : undefined));
    await expect(open(id)).rejects.toMatchObject({ cause: { reasonCode: "STORAGE_FOLDER_LINK_DENIED" } });
    graph.clearInterceptors();
    graph.intercept(({ path }) => (path.includes("/root:/") ? { status: 429, headers: { "retry-after": "40" }, body: null } : undefined));
    await expect(open(id)).rejects.toMatchObject({ cause: { reasonCode: "STORAGE_FOLDER_LINK_BUSY", code: "RATE_LIMITED", details: { retryAfterSeconds: 40 } } });
    graph.clearInterceptors();
    const calls = graph.calls.length;
    h.clock.advance(10_000);
    await expect(open(id)).rejects.toMatchObject({ cause: { reasonCode: "STORAGE_FOLDER_LINK_BUSY", details: { retryAfterSeconds: 30 } } });
    expect(graph.calls.length).toBe(calls);
    h.clock.advance(30_000);
    expect((await open(id)).url).toBe(ITEM);
    graph.intercept(({ path }) => (path.includes("/root:/") ? { status: 503, headers: {}, body: null } : undefined));
    await expect(open(id)).rejects.toMatchObject({ cause: { reasonCode: "STORAGE_FOLDER_LINK_BUSY", details: { retryAfterSeconds: FOLDER_LINK_LIMITS.coolDownDefault } } });
    graph.clearInterceptors();
    graph.intercept(({ path }) => (path.includes("/root:/") ? "throw" : undefined));
    h.clock.advance(31_000);
    await expect(open(id)).rejects.toMatchObject({ cause: { reasonCode: "STORAGE_FOLDER_LINK_UNAVAILABLE", code: "UNAVAILABLE" } });
    expect(graph.calls.every(({ method }, i) => i < calls || method === "GET")).toBe(true);
    expect(issued().map(({ outcome, reasonCode }) => [outcome, reasonCode ?? null])).toEqual([
      ["failed", "STORAGE_FOLDER_LINK_NOT_FOUND"], ["failed", "STORAGE_FOLDER_LINK_NOT_FOUND"], ["failed", "STORAGE_FOLDER_LINK_DENIED"],
      ["failed", "STORAGE_FOLDER_LINK_BUSY"], ["failed", "STORAGE_FOLDER_LINK_BUSY"], ["completed", null],
      ["failed", "STORAGE_FOLDER_LINK_BUSY"], ["failed", "STORAGE_FOLDER_LINK_UNAVAILABLE"],
    ]);
    const recorded = JSON.stringify([h.audit.events, logs]);
    for (const secret of ["contoso.sharepoint.com", "Shared", "RPCUS-A1B2CJJG5", "SYN-ICE-QUEEN", "Renamed"]) expect(recorded).not.toContain(secret);
  });

  it("treats a 503 on the drive GET like a 429 and starts the cool-down (SL1)", async () => {
    const a = await routeA();
    await provision();
    const id = `${a.publicId}:order_files`;
    const drivePath = `/drives/${encodeURIComponent(graph.libraryDrive.id)}`;
    const start = graph.calls.length;
    graph.intercept(({ method, path }) => (method === "GET" && path === drivePath ? { status: 503, headers: { "retry-after": "12" }, body: null } : undefined));
    await expect(open(id)).rejects.toMatchObject({ cause: { reasonCode: "STORAGE_FOLDER_LINK_BUSY", code: "RATE_LIMITED", details: { retryAfterSeconds: 12 } } });
    expect(graph.calls.slice(start).some(({ path }) => path.includes("/root:/"))).toBe(false);
    graph.clearInterceptors();
    const calls = graph.calls.length;
    h.clock.advance(5_000);
    await expect(open(id)).rejects.toMatchObject({ cause: { reasonCode: "STORAGE_FOLDER_LINK_BUSY", details: { retryAfterSeconds: 7 } } });
    expect(graph.calls.length).toBe(calls);
    h.clock.advance(8_000);
    expect((await open(id)).url).toBe(ITEM);
  });

  it("keeps the refusal's uniform error and log line when the audit store is down (SL2)", async () => {
    const a = await routeA();
    h.audit.failRecords = true;
    await expect(open(`${a.publicId}:order_files`)).rejects.toMatchObject({ cause: { reasonCode: "STORAGE_FOLDER_LINK_NOT_CREATED", code: "CONFLICT" } });
    expect(logs.some((line) => line.includes("Order folder link refused") && line.includes("STORAGE_FOLDER_LINK_NOT_CREATED"))).toBe(true);
    expect(logs.some((line) => line.includes("Order folder link refusal audit failed"))).toBe(true);
    h.audit.failRecords = false;
  });

  it("refuses an untrusted provider address and an unknown target", async () => {
    const a = await routeA();
    await provision();
    const folder = graph.findByPath(graph.libraryDrive, anchorPath)!;
    for (const hostile of ["https://evil.example.test/sites/Orders/Shared%20Documents/x", `${DRIVE}/a%2F..%2Fb`, `${DRIVE}2/x`, `${ITEM}#frag`]) {
      folder.webUrl = hostile;
      await expect(open(`${a.publicId}:order_files`)).rejects.toMatchObject({ cause: { reasonCode: "STORAGE_FOLDER_LINK_ADDRESS_REFUSED" } });
    }
    await expect(open(`${a.publicId}:phase_files`)).rejects.toMatchObject({ cause: { reasonCode: "STORAGE_FOLDER_LINK_UNAVAILABLE" } });
    await expect(open(`${ulid()}:order_files`)).rejects.toMatchObject({ cause: { reasonCode: "STORAGE_FOLDER_LINK_UNAVAILABLE" } });
    await expect(open("../../x:order_files")).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(JSON.stringify([h.audit.events, logs])).not.toContain("evil.example.test");
  });

  it("applies the durable per-user budget and the per-connection bucket before any Graph call", async () => {
    const a = await routeA();
    await provision();
    const id = `${a.publicId}:order_files`;
    h.rateLimiter.blocked.add(`expensive:storage-folder-link:u:${admin.userId}`);
    let calls = graph.calls.length;
    await expect(open(id)).rejects.toMatchObject({ cause: { reasonCode: "STORAGE_FOLDER_LINK_BUSY", details: { retryAfterSeconds: 30 } } });
    expect(graph.calls.length).toBe(calls);
    h.rateLimiter.blocked.clear();
    for (let i = 0; i < FOLDER_LINK_LIMITS.bucketSize; i += 1) await open(id);
    calls = graph.calls.length;
    await expect(open(id)).rejects.toMatchObject({ cause: { reasonCode: "STORAGE_FOLDER_LINK_BUSY", details: { retryAfterSeconds: 2 } } });
    expect(graph.calls.length).toBe(calls);
    h.clock.advance(2_000);
    expect((await open(id)).url).toBe(ITEM);
  });

  it("requires admin or staff with orders.read_all and files.manage, a current session and a readable order", async () => {
    const a = await routeA();
    await provision();
    const id = `${a.publicId}:order_files`;
    const staff = fakePrincipal({ role: "staff" });
    expect((await open(id, staff)).url).toBe(ITEM);
    for (const who of [fakePrincipal({ role: "customer" }), fakePrincipal({ role: "staff", state: "remediation" })]) {
      await expect(links(who)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(open(id, who)).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    await expect(caller(null).orderFolders.links(order())).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    Object.assign(h.services.identity.sessions, { assertCurrent: async (p: SessionPrincipal) => ({ role: p.role, pendingSteps: ["mfa"], stepUpAt: null }) });
    await expect(open(id, staff)).rejects.toMatchObject({ code: "FORBIDDEN" });
    Object.assign(h.services.identity.sessions, { assertCurrent: async (p: SessionPrincipal) => ({ role: p.role, pendingSteps: [], stepUpAt: null }) });
    // A trashed order does not exist for anyone (central trash gate).
    Object.assign(h.services.orders, { async assertCanReadOrder() { throw notFound("ORDER_NOT_FOUND"); } });
    await expect(links(staff)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(open(id, staff)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(issued().map(({ outcome }) => outcome)).toEqual(["completed"]);
  });
});
