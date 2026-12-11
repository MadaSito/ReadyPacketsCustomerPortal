/**
 * Increment 19: "Open SharePoint folder" over real HTTP, through the real Orders, Storage, Files, Trash and Jobs
 * modules with a fake Graph drive (docs/engineering/INCREMENT_19_CONTRACT.md R4-R16, R24). The unit suite
 * (server/modules/storage/orderFolderLinks.test.ts) covers the validator matrix, budgets and ordering; this file covers
 * what only the HTTP stack shows: `Cache-Control: no-store`, the wire error shapes, a legacy_name root (increment 17 row)
 * on route B, format 1 and 2 orders on route A, and customer-area isolation.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ROLE_CAPABILITIES, type Capability } from "../../shared/capabilities.js";
import { orders } from "../../server/modules/orders/schema.js";
import { FakeGraph } from "../../server/modules/storage/adapters/graphDriveFake.js";
import { encodeDrivePath } from "../../server/modules/storage/adapters/graphDriveUrls.js";
import type { GraphResponse } from "../../server/modules/storage/adapters/graphDrivePort.js";
import { managedRootAad } from "../../server/modules/storage/managedFileSync.js";
import { storageManagedOrderRoots } from "../../server/modules/storage/schema.js";
import { setLogSink } from "../../server/observability/logger.js";
import {
  Browser, bootstrapAdmin, createSystem, enrolTotp, freshProbeAddress, linkToken, nextTotpStep, seedProduct, stepUp, STRONG_PASSWORD,
  totpCode, type ReadyAdmin, type System, type TrpcResult,
} from "./harness.js";

// Keep the real SharePoint factory, including its adapter registration. Only replace its network port.
vi.mock(import("../../server/modules/sharepoint/index.js"), async (load) => {
  const actual = await load();
  return { ...actual, createSharepointModule: (deps) => actual.createSharepointModule(deps, { port: graph }) };
});

const graph = new FakeGraph();
const routeA = graph.libraryDrive;
const routeB = graph.addDrive("Synthetic intake library", "documentLibrary", `${graph.site.webUrl}/Intake`);
graph.site.drives.push(routeB.id);
const endpoint = "storage.orderFolders";
const drafts = "orders.admin.workflows.drafts";
const eventName = "storage.order_folder.link_issued";
const customerName = "Zeus Greene";
const customerRef = "RPCUS-ZEUGREE-A1B2C3D4";
const projectName = "Ice Queen";
const routeRoot = "Synthetic Link Library";
const intakePhase = "Inspection Originals";
const reviewPhase = "Review Works";
let sys: System;
let owner: Browser;
let staff: Browser;
let admin: ReadyAdmin;
let routeAId: string;
let routeBId: string;
let productPublicId: string;
const logLines: string[] = [];
let restoreLogSink: (() => void) | undefined;
type Order = { publicId: string; reference: string };
type Drive = FakeGraph["libraryDrive"];
type LinkItem = {
  targetId: string; connectionName: string; kind: string; route: string; primary: boolean; available: boolean; reasonCode: string | null;
};

beforeAll(async () => {
  restoreLogSink = setLogSink({ write: (_level, line) => logLines.push(line) });
  sys = await createSystem({ logLevel: "debug" });
  admin = await bootstrapAdmin(sys, "folder-link.admin@example.test");
  await sys.container.services.settings.set("orders.workflow_rules.enabled", true);
  Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret));
  productPublicId = await seedProduct(admin);
  const ownerEmail = "zeus.greene@example.test";
  Browser.ok(await admin.browser.mutate("identity.admin.customers.create", { name: customerName, email: ownerEmail, customerRef }));
  owner = await activate(ownerEmail);
  const staffEmail = "folder-link.staff@example.test";
  Browser.ok(await admin.browser.mutate("identity.admin.staff.create", { email: staffEmail, name: "Synthetic Staff", role: "staff" }));
  staff = await activate(staffEmail);
  routeAId = (await destination(routeA, "Synthetic order library")).publicId;
  Browser.ok(await admin.browser.mutate("storage.assignments.set", { purpose: "order_files", connectionPublicIds: [routeAId] }));
  const managed = await destination(routeB, "Synthetic phase library");
  routeBId = managed.publicId;
  const target = { publicId: routeBId, expectedVersion: managed.version };
  expect(Browser.ok(await admin.browser.mutate("storage.fileSync.testTarget", target))).toMatchObject({ ok: true });
  Browser.ok(await admin.browser.mutate("storage.fileSync.setTarget", { ...target, mode: "phase_files", confirm: true }));
}, 120_000);

afterAll(async () => {
  try { await sys?.close(); } finally { restoreLogSink?.(); }
});

async function activate(email: string) {
  const [message] = await sys.inbox(email);
  if (!message) throw new Error("Missing synthetic invitation");
  const browser = sys.browser();
  Browser.ok(await browser.mutate("identity.activateAccount", { token: linkToken(message.text), password: STRONG_PASSWORD }));
  Browser.ok(await browser.mutate("identity.signIn", { email, password: STRONG_PASSWORD }));
  await enrolTotp(sys, browser);
  return browser;
}

async function destination(drive: Drive, name: string) {
  type Connection = { publicId: string; version: number };
  const r = Browser.ok(await admin.browser.mutate<Connection>("storage.connections.create", {
    kind: "sharepoint", name, config: {
      tenantId: "33333333-3333-4333-8333-333333333333", clientId: "44444444-4444-4444-8444-444444444444",
      siteUrl: graph.site.webUrl, siteId: graph.site.id, driveId: drive.id, driveName: drive.name, rootFolderPath: "",
    }, credentials: { clientSecret: graph.validSecret },
  }));
  const tested = Browser.ok(await admin.browser.mutate<Connection>("storage.connections.test", { publicId: r.publicId, expectedVersion: r.version }));
  return Browser.ok(await admin.browser.mutate<Connection>("storage.connections.update", {
    publicId: r.publicId, expectedVersion: tested.version, enabled: true,
  }));
}

function definition(format: 1 | 2 | 3, managed: boolean) {
  const state = (key: string, label: string, kind: string, tone: string, phase: string) =>
    ({ key, label, customerLabel: label, kind, tone, ...(format === 2 ? { phase } : {}) });
  const edge = (from: string, to: string) => ({ from, to, allowedBy: ["admin", "staff"], notifyCustomer: false, requiresNote: false });
  return {
    states: [
      state("submitted", "Ice packet submitted", "initial", "info", "legacy_intake"),
      state("checking", "Ice packet being checked", "active", "warning", "legacy_intake"),
      state("completed", "Ice packet completed", "terminal", "success", "legacy_finish"),
      state("canceled", "Ice packet canceled", "terminal", "neutral", "legacy_finish"),
    ],
    transitions: [edge("submitted", "checking"), edge("checking", "completed"), edge("submitted", "canceled")],
    ...(format === 3 ? {
      storageFolder: `${routeRoot}/{customer_ref}/{order_ref}/{phase}`,
      stages: [{
        key: "intake", customerLabel: "Intake", staffLabel: "Intake", statusKeys: ["submitted"],
        actions: {}, folders: { documents: `${intakePhase}/Paperwork`, audio: `${intakePhase}/Recordings` },
        fileSync: { originals: managed ? routeBId : null, conversionStaging: null, intakeDelivery: null },
      }, {
        key: "review", customerLabel: "Review", staffLabel: "Review", statusKeys: ["checking"],
        actions: {}, folders: { documents: `${reviewPhase}/Paperwork`, audio: `${reviewPhase}/Recordings` },
        fileSync: { originals: null, conversionStaging: null, intakeDelivery: null },
      }],
    } : {}),
    ...(format === 2 ? { phases: [{ key: "legacy_intake", label: "Legacy intake" }, { key: "legacy_finish", label: "Legacy finish" }] } : {}),
  };
}

async function publish(label: string, format: 1 | 2 | 3, managed = false) {
  const name = `Synthetic link workflow ${label}`;
  const { publicId: draftId } = Browser.ok(await admin.browser.mutate<{ publicId: string }>(`${drafts}.create`, {
    from: "blank", workflowKey: `folder_link_${label}`, name,
  }));
  const saved = Browser.ok(await admin.browser.mutate<{ rowVersion: number; publishable: boolean; issues: unknown[] }>(`${drafts}.save`, {
    draftId, expectedVersion: 1, name, definition: definition(format, managed),
  }));
  expect(saved, JSON.stringify(saved.issues)).toMatchObject({ publishable: true });
  Browser.ok(await admin.browser.mutate(`${drafts}.publish`, { draftId, expectedVersion: saved.rowVersion, makeDefault: true }));
}

async function createOrder(label: string) {
  return Browser.ok(await owner.mutate<Order>("orders.create", {
    projectName, items: [{ productPublicId, quantity: 1 }], idempotencyKey: `integration-folder-link-${label}`,
  }));
}

const links = (order: Order, browser = admin.browser) =>
  browser.query<{ items: LinkItem[] }>(`${endpoint}.links`, { orderPublicId: order.publicId });
const openLink = (order: Order, targetId: string, browser = admin.browser, extra: { csrf?: string | null; address?: string } = {}) =>
  browser.mutate<{ url: string }>(`${endpoint}.openLink`, { orderPublicId: order.publicId, targetId }, extra);
const folderUrl = (drive: Drive, path: string[]) => `${drive.webUrl}/${encodeDrivePath(path)}`;
const issued = async (order: Order) => (await sys.audit({ eventName })).filter((event) => event.resourcePublicId === order.publicId);
const graphSince = (mark: number) => graph.calls.slice(mark).filter((call) => call.kind === "graph");

function reasonOf(result: TrpcResult): { status: number; code?: string; domainCode?: string; reasonCode?: string; details?: unknown } {
  const safe = result.error?.safe as { domainCode?: string; reasonCode?: string; details?: unknown } | undefined;
  return { status: result.status, code: result.error?.code, domainCode: safe?.domainCode, reasonCode: safe?.reasonCode, details: safe?.details };
}

function expectNoStore(result: TrpcResult) {
  expect(String(result.res.headers["cache-control"] ?? "")).toContain("no-store");
}

it("lists route A without Graph, then opens the validated folder address with no-store and a safe audit record", async () => {
  await publish("route_a", 3);
  const order = await createOrder("route_a");
  const mark = graph.calls.length;
  const pending = await links(order);
  expectNoStore(pending);
  expect(Browser.ok(pending).items).toEqual([expect.objectContaining({
    targetId: `${routeAId}:order_files`, kind: "sharepoint", route: "order_files", primary: true,
    available: false, reasonCode: "STORAGE_FOLDER_LINK_NOT_CREATED",
  })]);
  expect(graphSince(mark)).toHaveLength(0);
  const early = await openLink(order, `${routeAId}:order_files`);
  expect(reasonOf(early)).toMatchObject({ status: 409, domainCode: "CONFLICT", reasonCode: "STORAGE_FOLDER_LINK_NOT_CREATED" });
  expect(graphSince(mark)).toHaveLength(0);

  await sys.drainJobs();
  const listMark = graph.calls.length;
  const ready = Browser.ok(await links(order)).items;
  expect(graphSince(listMark)).toHaveLength(0);
  expect(ready).toEqual([expect.objectContaining({ targetId: `${routeAId}:order_files`, primary: true, available: true, reasonCode: null })]);
  expect(JSON.stringify(ready)).not.toContain(order.reference);
  expect(JSON.stringify(ready)).not.toContain("https://");

  const openMark = graph.calls.length;
  const logStart = logLines.length;
  const opened = await openLink(order, `${routeAId}:order_files`);
  expectNoStore(opened);
  const expected = folderUrl(routeA, [routeRoot, customerRef, order.reference]);
  expect(Browser.ok(opened)).toEqual({ url: expected });
  const calls = graphSince(openMark);
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.every((call) => call.method === "GET")).toBe(true);
  expect(calls.some((call) => /createLink|invite|permissions/u.test(call.path))).toBe(false);

  const events = await issued(order);
  expect(events.map((event) => event.outcome)).toEqual(["failed", "completed"]);
  const completed = events.find((event) => event.outcome === "completed")!;
  expect(completed).toMatchObject({ category: "integration", action: "open_folder_link" });
  expect(completed.attributes).toEqual({ route: "order_files", library_kind: "sharepoint" });
  const diagnostics = JSON.stringify({ events, lines: logLines.slice(logStart) });
  for (const sensitive of [expected, routeA.webUrl, order.reference, customerRef, customerName, projectName, routeRoot]) {
    expect(diagnostics).not.toContain(sensitive);
    expect(diagnostics).not.toContain(encodeURIComponent(sensitive));
  }
});

it("opens the route A order folder for format 1 and format 2 orders", async () => {
  for (const [label, format] of [["classic", 1], ["legacy", 2]] as const) {
    await publish(label, format);
    const order = await createOrder(label);
    await sys.drainJobs();
    const [item] = Browser.ok(await links(order)).items;
    expect(item, label).toMatchObject({ targetId: `${routeAId}:order_files`, available: true, primary: true });
    expect(Browser.ok(await openLink(order, item!.targetId)), label)
      .toEqual({ url: folderUrl(routeA, ["customers", customerRef, "orders", order.reference]) });
  }
});

it("opens a route B folder under a legacy_name root kept from increment 17", async () => {
  await publish("legacy_root", 3, true);
  const order = await createOrder("legacy_root");
  await sys.drainJobs();
  // Model an increment 17 row: the frozen root has no layout in its JSON and the column says legacy_name.
  const [row] = await sys.t.db.select({ ownerUserId: orders.ownerUserId }).from(orders).where(eq(orders.publicId, order.publicId));
  const legacyCustomer = `${customerName}-${customerRef}`;
  const rootEnc = sys.container.services.crypto.encrypt(
    JSON.stringify({ customer: legacyCustomer, order: order.reference, ownerUserId: row!.ownerUserId }), managedRootAad(order.publicId));
  await sys.t.db.update(storageManagedOrderRoots).set({ rootEnc, layout: "legacy_name" })
    .where(eq(storageManagedOrderRoots.orderPublicId, order.publicId));
  Browser.ok(await admin.browser.mutate(`${endpoint}.ensureNow`, { orderPublicId: order.publicId }));
  await sys.drainJobs();

  const items = Browser.ok(await links(order)).items;
  expect(items.map((item) => item.route)).toEqual(["order_files", "phase_files"]);
  const phase = items.find((item) => item.route === "phase_files")!;
  expect(phase).toMatchObject({ targetId: `${routeBId}:phase_files`, available: true, primary: false, reasonCode: null });
  expect(Browser.ok(await openLink(order, phase.targetId))).toEqual({ url: folderUrl(routeB, [legacyCustomer, order.reference]) });
  const completed = (await issued(order)).filter((event) => event.outcome === "completed");
  expect(completed.at(-1)?.attributes).toEqual({ route: "phase_files", library_kind: "sharepoint" });
});

it("returns the wire error shapes for an untrusted address, Graph throttling, an unknown and a malformed target", async () => {
  await publish("errors", 3);
  const order = await createOrder("errors");
  await sys.drainJobs();
  const targetId = `${routeAId}:order_files`;
  const folder = graph.findByPath(routeA, [routeRoot, customerRef, order.reference])!;
  const hostile = "https://contoso.sharepoint.com.attacker.example.test/sites/Orders/Shared%20Documents/x";
  try {
    folder.webUrl = hostile;
    const refused = await openLink(order, targetId);
    expectNoStore(refused);
    expect(reasonOf(refused)).toMatchObject({ status: 409, domainCode: "CONFLICT", reasonCode: "STORAGE_FOLDER_LINK_ADDRESS_REFUSED" });
    expect(refused.res.text).not.toContain("attacker");
  } finally { delete folder.webUrl; }

  try {
    graph.intercept(({ method, path }): GraphResponse | undefined => method === "GET" && path.includes("/root:/")
      ? { status: 429, headers: { "retry-after": "1000" }, body: { error: { message: "synthetic throttle" } } } : undefined);
    const busy = await openLink(order, targetId);
    expect(reasonOf(busy)).toMatchObject({
      status: 429, domainCode: "RATE_LIMITED", reasonCode: "STORAGE_FOLDER_LINK_BUSY", details: { retryAfterSeconds: 300 },
    });
  } finally { graph.clearInterceptors(); }
  // The cool-down holds without another Graph call, then lifts.
  const mark = graph.calls.length;
  expect(reasonOf(await openLink(order, targetId))).toMatchObject({ status: 429, reasonCode: "STORAGE_FOLDER_LINK_BUSY" });
  expect(graphSince(mark)).toHaveLength(0);
  sys.clock.advance(300_001);
  expect(Browser.ok(await openLink(order, targetId)).url).toBe(folderUrl(routeA, [routeRoot, customerRef, order.reference]));

  const unknown = await openLink(order, `01ARZ3NDEKTSV4RRFFQ69G5FAV:order_files`);
  expect(reasonOf(unknown)).toMatchObject({ status: 503, domainCode: "UNAVAILABLE", reasonCode: "STORAGE_FOLDER_LINK_UNAVAILABLE" });
  for (const malformed of [`${routeAId}:elsewhere`, `${routeAId}:order_files/../x`, "https://contoso.sharepoint.com/"]) {
    expect(reasonOf(await openLink(order, malformed)), malformed).toMatchObject({ status: 400, code: "BAD_REQUEST" });
  }
  const outcomes = (await issued(order)).map((event) => [event.outcome, event.reasonCode]);
  expect(outcomes).toEqual(expect.arrayContaining([
    ["failed", "STORAGE_FOLDER_LINK_ADDRESS_REFUSED"], ["failed", "STORAGE_FOLDER_LINK_BUSY"],
    ["failed", "STORAGE_FOLDER_LINK_UNAVAILABLE"], ["completed", null],
  ]));
  expect(JSON.stringify(await issued(order))).not.toContain("attacker");
}, 30_000);

it("keeps both procedures out of the customer area and needs both grants, a readable order and no Graph call on denial", async () => {
  await publish("isolation", 3);
  const order = await createOrder("isolation");
  await sys.drainJobs();
  const targetId = `${routeAId}:order_files`;
  const auditBefore = (await issued(order)).length;
  const mark = graph.calls.length;
  for (const result of [await links(order, owner), await openLink(order, targetId, owner)]) {
    expect(result.error?.code).toBe("FORBIDDEN");
    expect(result.res.text).not.toContain("sharepoint.com");
  }
  const staffGrants = ROLE_CAPABILITIES.staff as Set<Capability>;
  expect(Browser.ok(await links(order, staff)).items).toHaveLength(1);
  for (const capability of ["orders.read_all", "files.manage"] as const) {
    try {
      expect(staffGrants.delete(capability)).toBe(true);
      expect((await links(order, staff)).error?.code, capability).toBe("FORBIDDEN");
      expect((await openLink(order, targetId, staff)).error?.code, capability).toBe("FORBIDDEN");
    } finally { staffGrants.add(capability); }
  }
  expect(graphSince(mark)).toHaveLength(0);
  expect(await issued(order)).toHaveLength(auditBefore);

  // Trash gate: a trashed order reads as not found through either procedure, with no Graph call and no audit record.
  Browser.ok(await admin.browser.mutate("trash.moveToTrash", {
    kind: "order", publicId: order.publicId, idempotencyKey: "integration-folder-link-trash",
  }));
  for (const result of [await links(order), await openLink(order, targetId)]) {
    expect(reasonOf(result)).toMatchObject({ status: 404, code: "NOT_FOUND", reasonCode: "ORDER_NOT_FOUND" });
    expect(result.res.text).not.toContain("sharepoint.com");
  }
  expect(graphSince(mark)).toHaveLength(0);
  expect(await issued(order)).toHaveLength(auditBefore);
});

it("refuses a session with a pending sign-in step, then applies the durable per-user budget across two sessions", async () => {
  await publish("budget", 3);
  const order = await createOrder("budget");
  await sys.drainJobs();
  const targetId = `${routeAId}:order_files`;
  // Leave every earlier window and the per-connection bucket behind.
  sys.clock.advance(61_000);

  const second = sys.browser();
  Browser.ok(await second.mutate("identity.signIn", { email: admin.email, password: admin.password }));
  expect(Browser.ok(await second.query<{ pendingSteps: string[] }>("identity.me")).pendingSteps).toContain("mfa_challenge");
  const auditBefore = (await issued(order)).length;
  const mark = graph.calls.length;
  for (const result of [await links(order, second), await openLink(order, targetId, second)]) {
    expect(reasonOf(result)).toMatchObject({ domainCode: "REMEDIATION_REQUIRED", reasonCode: "ACCOUNT_STEP_PENDING" });
  }
  expect(graphSince(mark)).toHaveLength(0);
  expect(await issued(order)).toHaveLength(auditBefore);
  nextTotpStep(sys.clock);
  Browser.ok(await second.mutate("assurance.challenge", { method: "totp", code: totpCode(admin.secret, sys.clock) }));
  expect(second.sessionToken).not.toBe(admin.browser.sessionToken);

  // Separate addresses keep the per-address edge and per-session budgets below the limit: only the per-user key
  // (storage-folder-link:u:<user>) is shared by both sessions.
  const [first, other] = [freshProbeAddress(), freshProbeAddress()];
  const settings = sys.container.services.settings;
  sys.clock.advance(61_000);
  // 6 is the lowest the budget accepts (RATE_LIMIT_BOUNDS.expensive.min).
  await settings.set("http.rate_limit.expensive", { maxRequests: 6, windowSeconds: 60 });
  try {
    for (const [browser, address] of [[admin.browser, first], [second, other], [admin.browser, first], [second, other], [admin.browser, first], [second, other]] as const) {
      expect(Browser.ok(await openLink(order, targetId, browser, { address })).url).toContain(order.reference);
    }
    const refusedMark = graph.calls.length;
    for (const [browser, address] of [[admin.browser, first], [second, other]] as const) {
      expect(reasonOf(await openLink(order, targetId, browser, { address }))).toMatchObject({
        status: 429, domainCode: "RATE_LIMITED", reasonCode: "STORAGE_FOLDER_LINK_BUSY",
      });
    }
    expect(graphSince(refusedMark)).toHaveLength(0);
  } finally {
    await settings.set("http.rate_limit.expensive", { maxRequests: 100_000, windowSeconds: 60 });
    sys.clock.advance(61_000);
  }
}, 30_000);

it("refuses openLink without the CSRF header and over GET, with no Graph call and no audit record", async () => {
  await publish("transport", 3);
  const order = await createOrder("transport");
  await sys.drainJobs();
  const input = { orderPublicId: order.publicId, targetId: `${routeAId}:order_files` };
  const auditBefore = (await issued(order)).length;
  const mark = graph.calls.length;
  const noCsrf = await openLink(order, input.targetId, admin.browser, { csrf: null });
  expect(noCsrf.status).toBe(403);
  expect(noCsrf.error?.safe.reasonCode).toBe("CSRF_INVALID");
  const overGet = await admin.browser.query<{ url: string }>(`${endpoint}.openLink`, input);
  expect(overGet.status).toBeGreaterThanOrEqual(400);
  expect(overGet.data).toBeUndefined();
  for (const result of [noCsrf, overGet]) expect(result.res.text).not.toContain("sharepoint.com");
  expect(graphSince(mark)).toHaveLength(0);
  expect(await issued(order)).toHaveLength(auditBefore);
});

it("refuses a OneDrive connection whose address is not on a personal (-my) host", async () => {
  const lookalike = graph.addDrive("Synthetic OneDrive lookalike", "business",
    "https://contoso.sharepoint.com/personal/ops_contoso_example_test/Documents");
  type Connection = { publicId: string; version: number };
  const created = Browser.ok(await admin.browser.mutate<Connection>("storage.connections.create", {
    kind: "onedrive", name: "Synthetic personal library", config: {
      tenantId: "33333333-3333-4333-8333-333333333333", clientId: "44444444-4444-4444-8444-444444444444",
      userPrincipalName: "", driveId: lookalike.id, driveName: lookalike.name, rootFolderPath: "",
    }, credentials: { clientSecret: graph.validSecret },
  }));
  const tested = Browser.ok(await admin.browser.mutate<Connection>("storage.connections.test", {
    publicId: created.publicId, expectedVersion: created.version,
  }));
  const oneDrive = Browser.ok(await admin.browser.mutate<Connection>("storage.connections.update", {
    publicId: created.publicId, expectedVersion: tested.version, enabled: true,
  }));
  Browser.ok(await admin.browser.mutate("storage.assignments.set", { purpose: "order_files", connectionPublicIds: [oneDrive.publicId] }));
  try {
    await publish("onedrive", 3);
    const order = await createOrder("onedrive");
    await sys.drainJobs();
    const [item] = Browser.ok(await links(order)).items;
    expect(item).toMatchObject({ targetId: `${oneDrive.publicId}:order_files`, kind: "onedrive", available: true });
    expect(graph.findByPath(lookalike, [routeRoot, customerRef, order.reference])).toMatchObject({ folder: true });
    const refused = await openLink(order, item!.targetId);
    expect(reasonOf(refused)).toMatchObject({ status: 409, domainCode: "CONFLICT", reasonCode: "STORAGE_FOLDER_LINK_ADDRESS_REFUSED" });
    expect(refused.res.text).not.toContain(lookalike.webUrl);
    const [event] = (await issued(order)).filter((candidate) => candidate.outcome === "failed");
    expect(event).toMatchObject({ reasonCode: "STORAGE_FOLDER_LINK_ADDRESS_REFUSED", attributes: { route: "order_files", library_kind: "onedrive" } });
  } finally {
    Browser.ok(await admin.browser.mutate("storage.assignments.set", { purpose: "order_files", connectionPublicIds: [routeAId] }));
  }
});

it("starts the per-connection cool-down on a 503 from the drive GET, with no item lookup after it (SL1)", async () => {
  await publish("drive_busy", 3);
  const order = await createOrder("drive_busy");
  await sys.drainJobs();
  const targetId = `${routeAId}:order_files`;
  const drivePath = `/drives/${routeA.id}`;
  sys.clock.advance(61_000);
  let retryAfter: string | null = "12";
  graph.intercept(({ method, path }): GraphResponse | undefined => method === "GET" && path === drivePath
    ? { status: 503, headers: retryAfter === null ? {} : { "retry-after": retryAfter }, body: { error: { message: "synthetic outage" } } }
    : undefined);
  try {
    for (const [header, seconds] of [["12", 12], [null, 30], ["Fri, 11 Dec 2026 02:00:00 GMT", 30]] as const) {
      retryAfter = header;
      const mark = graph.calls.length;
      expect(reasonOf(await openLink(order, targetId)), String(header)).toMatchObject({
        status: 429, domainCode: "RATE_LIMITED", reasonCode: "STORAGE_FOLDER_LINK_BUSY", details: { retryAfterSeconds: seconds },
      });
      const calls = graphSince(mark);
      expect(calls.some((call) => call.path === drivePath), String(header)).toBe(true);
      expect(calls.some((call) => call.path.includes("/root:/")), String(header)).toBe(false);
      // Inside the window: the remaining seconds, and no Graph call.
      sys.clock.advance(5_000);
      const held = graph.calls.length;
      expect(reasonOf(await openLink(order, targetId)), String(header)).toMatchObject({
        status: 429, reasonCode: "STORAGE_FOLDER_LINK_BUSY", details: { retryAfterSeconds: seconds - 5 },
      });
      expect(graphSince(held), String(header)).toHaveLength(0);
      sys.clock.advance((seconds - 5) * 1000 + 1);
    }
  } finally { graph.clearInterceptors(); }
  expect(Browser.ok(await openLink(order, targetId)).url).toBe(folderUrl(routeA, [routeRoot, customerRef, order.reference]));
  const busy = (await issued(order)).filter((event) => event.reasonCode === "STORAGE_FOLDER_LINK_BUSY");
  expect(busy).toHaveLength(6);
  expect(JSON.stringify(busy)).not.toContain("synthetic outage");
}, 30_000);
