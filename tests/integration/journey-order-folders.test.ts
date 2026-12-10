/** Increment 11: HTTP through the real Orders, Storage, Files, Trash and Jobs modules with a fake Graph drive. */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ROLE_CAPABILITIES, type Capability } from "../../shared/capabilities.js";
import { exampleDocx } from "../../server/modules/files/fixtures.test-support.js";
import { jobRuns } from "../../server/modules/jobs/schema.js";
import { operationalAlerts } from "../../server/modules/opsAlerts/schema.js";
import { FakeGraph } from "../../server/modules/storage/adapters/graphDriveFake.js";
import type { GraphResponse } from "../../server/modules/storage/adapters/graphDrivePort.js";
import { storageOrderFolderSets } from "../../server/modules/storage/schema.js";
import { setLogSink } from "../../server/observability/logger.js";
import {
  Browser, bootstrapAdmin, createSystem, enrolTotp, linkToken, seedProduct, stepUp, STRONG_PASSWORD,
  type ReadyAdmin, type System,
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
const queues = "storage.ensure_order_folders";
const endpoint = "storage.orderFolders";
const drafts = "orders.admin.workflows.drafts";
const customerName = "Zeus Greene";
const customerRef = "RPCUS-A1B2CJJG5";
const projectName = "Ice Queen";
const routeRoot = "Synthetic Packet Library";
const inspectPhase = "Inspection Originals";
const reviewPhase = "Review Works";
const submittedLabel = "Ice packet submitted";
const workingLabel = "Ice packet being checked";
const completedLabel = "Ice packet completed";
const canceledLabel = "Ice packet canceled";
const phasePaths = [
  [inspectPhase, "intake", "Paperwork"], [inspectPhase, "intake", "Recordings"],
  [reviewPhase, "Paperwork"], [reviewPhase, "Recordings"],
];
let sys: System;
let owner: Browser;
let staff: Browser;
let admin: ReadyAdmin;
let customerId: string;
let routeAId: string;
let routeBId: string;
let productPublicId: string;
const logLines: string[] = [];
let restoreLogSink: (() => void) | undefined;
type Order = { publicId: string; reference: string };
type Drive = FakeGraph["libraryDrive"];
type FolderItem = { connectionPublicId: string; route: string; state: string; reasonCode: string | null; folderCount: number };

beforeAll(async () => {
  restoreLogSink = setLogSink({ write: (_level, line) => logLines.push(line) });
  sys = await createSystem({ logLevel: "debug" });
  admin = await bootstrapAdmin(sys, "folder-plan.admin@example.test");
  await sys.container.services.settings.set("orders.workflow_rules.enabled", true);
  Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret));
  productPublicId = await seedProduct(admin);
  const ownerEmail = "zeus.greene@example.test";
  Browser.ok(await admin.browser.mutate("identity.admin.customers.create", {
    name: customerName, email: ownerEmail, customerRef,
  }));
  owner = await activate(ownerEmail);
  ({ user: { publicId: customerId } } = Browser.ok(await owner.query<{ user: { publicId: string } }>("identity.me")));
  const staffEmail = "folder-plan.staff@example.test";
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
  const tested = Browser.ok(await admin.browser.mutate<Connection>("storage.connections.test", {
    publicId: r.publicId, expectedVersion: r.version,
  }));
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
      state("submitted", submittedLabel, "initial", "info", "legacy_intake"),
      state("checking", workingLabel, "active", "warning", "legacy_intake"),
      state("completed", completedLabel, "terminal", "success", "legacy_finish"),
      state("canceled", canceledLabel, "terminal", "neutral", "legacy_finish"),
    ],
    transitions: [edge("submitted", "checking"), edge("checking", "completed"), edge("submitted", "canceled")],
    ...(format === 3 ? {
      storageFolder: `${routeRoot}/{customer_ref}/{order_ref}/{phase}`,
      stages: [{
        key: "intake", customerLabel: "Intake", staffLabel: "Intake", statusKeys: ["submitted"],
        actions: {}, folders: { documents: `${inspectPhase}/{phase_key}/Paperwork`, audio: `${inspectPhase}/{phase_key}/Recordings` },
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
  const name = `Synthetic folder workflow ${label}`;
  const { publicId: draftId } = Browser.ok(await admin.browser.mutate<{ publicId: string }>(`${drafts}.create`, {
    from: "blank", workflowKey: `folder_plan_${label}`, name,
  }));
  const saved = Browser.ok(await admin.browser.mutate<{ rowVersion: number; publishable: boolean; issues: unknown[] }>(`${drafts}.save`, {
    draftId, expectedVersion: 1, name, definition: definition(format, managed),
  }));
  expect(saved, JSON.stringify(saved.issues)).toMatchObject({ publishable: true });
  Browser.ok(await admin.browser.mutate(`${drafts}.publish`, { draftId, expectedVersion: saved.rowVersion, makeDefault: true }));
}

async function createOrder(label: string) {
  return Browser.ok(await owner.mutate<Order>("orders.create", {
    projectName, items: [{ productPublicId, quantity: 1 }], idempotencyKey: `integration-folder-plan-${label}`,
  }));
}

const routeABase = (order: Order) => [routeRoot, customerRef, order.reference];
const routeBBase = (order: Order) => [routeRoot, customerRef, order.reference];
const legacyBase = (order: Order) => ["customers", customerRef, "orders", order.reference];
const getJob = async (publicId: string) => (await sys.t.db.select().from(jobRuns).where(eq(jobRuns.publicId, publicId)))[0]!;
const folderSets = (order: Order) => sys.t.db.select().from(storageOrderFolderSets).where(eq(storageOrderFolderSets.orderPublicId, order.publicId));
const routeASet = async (order: Order) => {
  const row = (await folderSets(order)).find((candidate) => candidate.connectionPublicId === routeAId);
  if (!row?.jobPublicId) throw new Error("Route A folder job was not staged");
  return { ...row, jobPublicId: row.jobPublicId };
};
const ensure = (order: Order, browser = admin.browser) => browser.mutate(`${endpoint}.ensureNow`, { orderPublicId: order.publicId });
const getFolders = (order: Order, browser = admin.browser) =>
  browser.query<{ items: FolderItem[] }>(`${endpoint}.forOrder`, { orderPublicId: order.publicId });

function expectFolder(drive: Drive, path: string[]) {
  const item = graph.findByPath(drive, path);
  expect(item, path.join("/")).toMatchObject({ folder: true });
  return item!;
}

function childFolders(drive: Drive, path: string[]) {
  const { id } = expectFolder(drive, path);
  return [...drive.items.values()].filter((item) => item.parentId === id && item.folder).map((item) => item.name).sort();
}

async function moveIntoChecking(order: Order) {
  const { version } = Browser.ok(await admin.browser.query<{ version: number }>("orders.admin.get", { orderId: order.publicId }));
  Browser.ok(await admin.browser.mutate("orders.transition", { orderId: order.publicId, expectedVersion: version, toStatus: "checking" }));
}

async function uploadAndAssertCopy(order: Order, path: string[]) {
  const bytes = exampleDocx();
  const response = await owner.raw("post", `/api/files/upload/${order.publicId}`).attach("files", bytes, "synthetic-packet.docx");
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  expect(response.body.results).toMatchObject([{ outcome: "completed", file: { extension: "docx" } }]);
  const fileId: string = response.body.results[0].file.publicId;
  await sys.drainJobs();
  const parent = expectFolder(routeA, path);
  const matchingFiles = [...routeA.items.values()].filter((item) => !item.folder && item.name.includes(fileId));
  expect(matchingFiles).toMatchObject([{ parentId: parent.id, content: bytes }]);
  expect(graph.findByPath(routeA, [...path.slice(0, -1), "unphased"])).toBeNull();
}

it("provisions every configured Document and Audio folder under the route A template before files exist", async () => {
  await publish("phased", 3);
  const order = await createOrder("phased");
  const queued = await routeASet(order);
  expect(queued.state).toBe("pending");
  expect(await getJob(queued.jobPublicId)).toMatchObject({ type: queues, state: "queued" });
  expect(graph.findByPath(routeA, routeABase(order))).toBeNull();
  await sys.drainJobs();
  expect(childFolders(routeA, routeABase(order))).toEqual([inspectPhase, reviewPhase]);
  for (const path of phasePaths) expectFolder(routeA, [...routeABase(order), ...path]);
  expect(Browser.ok(await getFolders(order)).items).toEqual([
    expect.objectContaining({ connectionPublicId: routeAId, route: "order_files", state: "created" }),
  ]);
});

it("provisions the managed root on a separate approved target only for selected phases", async () => {
  await publish("managed", 3, true);
  const order = await createOrder("managed");
  await sys.drainJobs();
  // Increment 18 (R18, R19): one tree per order and connection. The managed root is the order anchor of the
  // workflow's storage folder (customer ID, order reference; no personal name), and route A creates no folders
  // for the managed phase, whose files go to route B.
  expect(childFolders(routeA, routeABase(order))).toEqual([reviewPhase]);
  for (const path of phasePaths.slice(2)) expectFolder(routeA, [...routeABase(order), ...path]);
  expect(graph.findByPath(routeA, [...routeABase(order), inspectPhase])).toBeNull();
  expect(childFolders(routeB, routeBBase(order))).toEqual([inspectPhase]);
  for (const path of phasePaths.slice(0, 2)) expectFolder(routeB, [...routeBBase(order), ...path]);
  expect(graph.findByPath(routeB, [`${customerName}-${customerId}`])).toBeNull();
  for (const item of [...routeA.items.values(), ...routeB.items.values()]) expect(item.name).not.toContain(customerName);
  const folders = Browser.ok(await getFolders(order)).items;
  expect(folders).toHaveLength(2);
  expect(folders).toEqual(expect.arrayContaining([
    expect.objectContaining({ connectionPublicId: routeBId, route: "phase_files", state: "created" }),
    expect.objectContaining({ connectionPublicId: routeAId, route: "order_files", state: "created" }),
  ]));
});

it("uses derived status labels for format 1 without routing a status upload to unphased", async () => {
  await publish("classic", 1);
  const order = await createOrder("classic");
  await sys.drainJobs();
  expect(childFolders(routeA, legacyBase(order))).toEqual([submittedLabel, workingLabel, completedLabel].sort());
  await moveIntoChecking(order);
  await uploadAndAssertCopy(order, [...legacyBase(order), workingLabel]);
});

it("keeps the existing phase-label paths and file routing for format 2", async () => {
  await publish("legacy", 2);
  const order = await createOrder("legacy");
  await sys.drainJobs();
  expect(childFolders(routeA, legacyBase(order))).toEqual(["Legacy finish", "Legacy intake"]);
  await moveIntoChecking(order);
  await uploadAndAssertCopy(order, [...legacyBase(order), "Legacy intake"]);
});

it("does not stage another job or contact Graph when an order changes without changing its plan", async () => {
  await publish("unchanged", 3);
  const order = await createOrder("unchanged");
  await sys.drainJobs();
  const previous = await routeASet(order);
  expect(previous.state).toBe("created");
  const calls = graph.calls.length;
  await moveIntoChecking(order);
  await sys.drainJobs();
  expect(await routeASet(order)).toMatchObject({ state: "created", jobPublicId: previous.jobPublicId, planHash: previous.planHash });
  expect(graph.calls).toHaveLength(calls);
});

it("reuses a differently cased folder and its file byte-for-byte, and repairs only the deleted folder", async () => {
  await publish("repair", 3);
  const order = await createOrder("repair");
  const path = [...routeABase(order), ...phasePaths[0]!];
  // Model folders and a file that somebody already created on SharePoint, before the queued job runs.
  let parentId = routeA.rootId;
  for (const [index, original] of path.entries()) {
    const name = index === path.length - 1 ? original.toLowerCase() : original;
    const existing = [...routeA.items.values()].find((item) => item.parentId === parentId && item.name === name);
    if (existing) { parentId = existing.id; continue; }
    const id = `pre-existing-${index}`;
    routeA.items.set(id, { id, parentId, name, folder: true });
    parentId = id;
  }
  const existingFolder = { ...expectFolder(routeA, path) };
  const existingFile = { id: "pre-existing-file", parentId, name: "retain.txt", folder: false, content: Buffer.from("keep synthetic contents") };
  routeA.items.set(existingFile.id, { ...existingFile, content: Buffer.from(existingFile.content) });
  await sys.drainJobs();
  expect(expectFolder(routeA, path)).toEqual(existingFolder);
  expect(graph.findByPath(routeA, [...path, existingFile.name])).toEqual(existingFile);

  const otherPath = [...routeABase(order), ...phasePaths[1]!];
  const deleted = expectFolder(routeA, otherPath);
  routeA.items.delete(deleted.id);
  expect(graph.findByPath(routeA, otherPath)).toBeNull();
  expect(Browser.ok(await ensure(order))).toMatchObject({ queued: true });
  await sys.drainJobs();
  expect(expectFolder(routeA, otherPath).id).not.toBe(deleted.id);
  expect(expectFolder(routeA, path)).toEqual(existingFolder);
  expect(graph.findByPath(routeA, [...path, existingFile.name])).toEqual(existingFile);
});

it("stops a queued job when the order is trashed and provisions its folders after restore", async () => {
  await publish("trash", 3);
  const order = await createOrder("trash");
  const target = { kind: "order", publicId: order.publicId };
  const { batchId } = Browser.ok(await admin.browser.mutate<{ batchId: string }>("trash.moveToTrash", {
    ...target, idempotencyKey: "integration-folder-order-trash",
  }));
  const calls = graph.calls.length;
  await sys.drainJobs();
  expect(graph.calls).toHaveLength(calls);
  expect(graph.findByPath(routeA, routeABase(order))).toBeNull();
  expect(await routeASet(order)).toMatchObject({ state: "blocked", reasonCode: "ORDER_NOT_LIVE" });
  const restore = Browser.ok(await admin.browser.mutate<{ results: unknown[] }>("trash.restore", {
    items: [{ ...target, batchId }], idempotencyKey: "integration-folder-order-restore",
  }));
  expect(restore.results).toMatchObject([{ ...target, ok: true }]);
  await sys.drainJobs();
  for (const path of phasePaths) expectFolder(routeA, [...routeABase(order), ...path]);
  expect(await routeASet(order)).toMatchObject({ state: "created" });
});

it("enforces read and write capabilities before provider access or enqueuing", async () => {
  await publish("permissions", 3);
  const order = await createOrder("permissions");
  await sys.drainJobs();
  const previous = await routeASet(order);
  const calls = graph.calls.length;
  expect((await getFolders(order, owner)).error?.code).toBe("FORBIDDEN");
  expect((await ensure(order, owner)).error?.code).toBe("FORBIDDEN");
  // Both grants are built in for staff today. Exercise each denial independently with a real staff
  // session, removing only the one grant being tested, and restore the role matrix in finally.
  const staffGrants = ROLE_CAPABILITIES.staff as Set<Capability>;
  expect(Browser.ok(await getFolders(order, staff)).items).toHaveLength(1);
  for (const [capability, probe] of [
    ["orders.read_all", () => getFolders(order, staff)],
    ["files.manage", () => ensure(order, staff)],
  ] as const) {
    try {
      expect(staffGrants.delete(capability)).toBe(true);
      expect((await probe()).error?.code).toBe("FORBIDDEN");
    } finally { staffGrants.add(capability); }
  }
  await sys.drainJobs();
  expect(graph.calls).toHaveLength(calls);
  expect(await routeASet(order)).toMatchObject({ jobPublicId: previous.jobPublicId });
});

it("backs off on a retryable failure, alerts on terminal failure, and still copies with no private folder data in diagnostics", async () => {
  await publish("failures", 1);
  const logStart = logLines.length;
  const order = await createOrder("failures");
  const base = legacyBase(order);
  const providerMessage = [customerName, projectName, ...base, workingLabel].join("/");
  try {
    let response: 429 | 403 = 429;
    graph.intercept(({ method, path }): GraphResponse | undefined => method === "POST" && path.endsWith("/children") ? {
      status: response, headers: response === 429 ? { "retry-after": "120" } : {}, body: { error: { message: providerMessage } },
    } : undefined);
    const first = await routeASet(order);
    await sys.drainJobs();
    const retry = await routeASet(order);
    expect(retry).toMatchObject({ state: "pending", attempts: 1, reasonCode: "PROVIDER_RETRY" });
    const retryJob = await getJob(retry.jobPublicId);
    expect(retryJob).toMatchObject({ type: queues, state: "queued" });
    expect(retryJob.runAt.getTime()).toBe(sys.clock.now().getTime() + 120_000);
    const calls = graph.calls.length;
    await sys.drainJobs();
    expect(graph.calls).toHaveLength(calls);

    response = 403;
    sys.clock.advance(120_000);
    await sys.drainJobs();
    const failed = await routeASet(order);
    expect(failed).toMatchObject({ state: "failed", attempts: 2, reasonCode: "PROVIDER_FAILED" });
    expect(Browser.ok(await getFolders(order)).items).toMatchObject([{ state: "failed", reasonCode: "PROVIDER_FAILED" }]);
    const alerts = await sys.t.db.select().from(operationalAlerts).where(and(
      eq(operationalAlerts.source, "file_sync"), eq(operationalAlerts.orderPublicId, order.publicId),
    ));
    expect(alerts).toMatchObject([{ state: "open", code: "PROVIDER_FAILED" }]);
    expect(graph.findByPath(routeA, [...base, workingLabel])).toBeNull();

    graph.clearInterceptors();
    await moveIntoChecking(order);
    await uploadAndAssertCopy(order, [...base, workingLabel]);
    expect(await routeASet(order)).toMatchObject({ state: "failed", jobPublicId: failed.jobPublicId });

    Browser.ok(await ensure(order));
    const repaired = await routeASet(order);
    await sys.drainJobs();
    expect(await routeASet(order)).toMatchObject({ state: "created" });
    const [resolvedAlert] = await sys.t.db.select().from(operationalAlerts).where(eq(operationalAlerts.publicId, alerts[0]!.publicId));
    expect(resolvedAlert).toMatchObject({ state: "resolved" });
    const audit = (await sys.audit({ eventName: [
      "storage.order_folders.requested", "storage.order_folders.attempted", "storage.order_folders.completed", "storage.order_folders.failed",
    ] })).filter((event) => event.orderPublicId === order.publicId);
    expect(audit.map((event) => event.eventName)).toEqual(expect.arrayContaining([
      "storage.order_folders.attempted", "storage.order_folders.failed", "storage.order_folders.requested", "storage.order_folders.completed",
    ]));
    const jobDetails = await Promise.all([...new Set([first.jobPublicId, retry.jobPublicId, repaired.jobPublicId])]
      .map(async (publicId) => Browser.ok(await admin.browser.query("jobs.admin.detail", { publicId }))));
    const lines = logLines.slice(logStart);
    expect(lines.length).toBeGreaterThan(0);
    const diagnostics = JSON.stringify({ folderSets: await folderSets(order), audit, alerts, jobDetails, lines });
    for (const sensitive of [customerName, customerRef, projectName, order.reference, workingLabel, base.join("/"), providerMessage]) {
      expect(diagnostics).not.toContain(sensitive);
      expect(diagnostics).not.toContain(encodeURIComponent(sensitive));
    }
  } finally {
    graph.clearInterceptors();
  }
}, 30_000);
