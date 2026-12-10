/** Increment 13: assembled HTTP/MySQL/Jobs with a fake Graph port, not a real Microsoft 365 tenant. */
import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { exampleDocx } from "../../server/modules/files/fixtures.test-support.js";
import { engineFor } from "../../server/modules/jobs/queue.js";
import { jobAttempts, jobRuns } from "../../server/modules/jobs/schema.js";
import { operationalAlerts } from "../../server/modules/opsAlerts/schema.js";
import { FakeGraph } from "../../server/modules/storage/adapters/graphDriveFake.js";
import { storageOrderFolderRuns, storageOrderFolderSets, storageOrderFolderTemplates } from "../../server/modules/storage/schema.js";
import { setLogSink } from "../../server/observability/logger.js";
import { STEP_UP_MAX_AGE_MS } from "../../server/trpc/trpc.js";
import { ROLE_CAPABILITIES, type Capability } from "../../shared/capabilities.js";
import type { OrderFolderTemplateNode } from "../../shared/orderFolderTemplate.js";
import {
  Browser, bootstrapAdmin, createSystem, enrolTotp, registerCustomer, seedProduct, stepUp, STRONG_PASSWORD,
  type ReadyAdmin, type ReadyCustomer, type System, type TrpcResult,
} from "./harness.js";

vi.mock(import("../../server/modules/sharepoint/index.js"), async (load) => {
  const actual = await load();
  return { ...actual, createSharepointModule: (deps) => actual.createSharepointModule(deps, { port: graph }) };
});

const graph = new FakeGraph();
const defaultDrive = graph.libraryDrive;
const phaseDrive = addDrive("Synthetic Phase Library");
const extraDrive = addDrive("Synthetic Extra Library");
const newExtraDrive = addDrive("Synthetic Retarget Library");
function addDrive(name: string) {
  const drive = graph.addDrive(name, "documentLibrary", `${graph.site.webUrl}/${encodeURIComponent(name)}`);
  graph.site.drives.push(drive.id);
  return drive;
}

type Drive = FakeGraph["libraryDrive"];
type Connection = { publicId: string; version: number };
type DestinationExpectation = { connectionPublicId: string; destinationVersion: number };
type Order = { publicId: string; reference: string };
type Template = { version: number; folders: OrderFolderTemplateNode[]; folderCount: number; extraConnectionPublicIds: string[];
  connections: { publicId: string; destinationVersion: number; usedFor: string[]; selectable: boolean; needsReapproval?: boolean }[] };
type FolderView = { connectionPublicId: string; route: string; state: string; templateBase: "ok" | "missing" | "not_applicable"; paths: string[] | null };
type BulkStatus = { run: { publicId: string; state: string; scope: string; scanned: number; staged: number; reasonCode: string | null } | null;
  eligibleOrders: { open: number; all: number } };

const template = "storage.orderFolderTemplate";
const folders = "storage.orderFolders";
const perOrderJob = "storage.ensure_order_folders";
const bulkJob = "storage.ensure_order_folders_bulk";
const customerName = "Zeus Greene";
const phasePaths = [["Intake Packets", "intake", "Paper"], ["Intake Packets", "intake", "Sound"]];
// Increment 18 (R19): route A (and the extra libraries, which mirror it) creates no folders for the intake phase,
// whose files go to the phase library (route B).
const routeAPaths = [["Review Packets", "Paper"], ["Review Packets", "Sound"]];
// Lead ruling on R19: folder-only libraries ("Where folders are created") keep the complete skeleton, managed phase included.
const extraPaths = [...phasePaths, ...routeAPaths];
const archiveName = "Zephyr Archive 314";
const retiredName = "Cedar Annex 271";
const notesName = "Birch Index 161";
const folder = (name: string, ...children: OrderFolderTemplateNode[]): OrderFolderTemplateNode => ({ name, children });
const initialTree = [folder(archiveName, folder(notesName)), folder(retiredName)];
const reducedTree = [folder(archiveName, folder(notesName))];
const diagnostics: string[] = [];
let stopLogs: (() => void) | undefined;
let sys: System;
let admin: ReadyAdmin;
let customer: ReadyCustomer;
let staff: Browser;
let customerId: string;
let customerRef: string;
let product: string;
let defaultConnection: Connection;
let phaseConnection: Connection;
let extraConnection: Connection;
let authOrder: Order;

const elevate = async () => { Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret)); };
const readTemplate = () => admin.browser.query<Template>(`${template}.get`).then(Browser.ok);
function destinationVersions(view: Template, ids: string[]): DestinationExpectation[] {
  return ids.map((connectionPublicId) => {
    const destinationVersion = view.connections.find((row) => row.publicId === connectionPublicId)?.destinationVersion;
    if (!Number.isInteger(destinationVersion)) throw new Error("Missing displayed destination version");
    return { connectionPublicId, destinationVersion: destinationVersion! };
  });
}
async function save(
  expectedVersion: number, tree: OrderFolderTemplateNode[], extraConnectionPublicIds: string[] = [], browser = admin.browser,
  expectedExtraDestinationVersions?: DestinationExpectation[],
) {
  const expected = expectedExtraDestinationVersions ??
    (extraConnectionPublicIds.length ? destinationVersions(await readTemplate(), extraConnectionPublicIds) : []);
  return browser.mutate<{ version: number; changed: boolean }>(`${template}.save`, {
    expectedVersion, folders: tree, extraConnectionPublicIds, expectedExtraDestinationVersions: expected,
  });
}
const getFolders = (order: Order, browser = admin.browser) =>
  browser.query<{ items: FolderView[] }>(`${folders}.forOrder`, { orderPublicId: order.publicId });
const status = () => admin.browser.query<BulkStatus>(`${folders}.bulkStatus`).then(Browser.ok);
const start = (scope: "open" | "all", browser = admin.browser) => browser.mutate<BulkStatus>(`${folders}.bulkStart`, { scope });
const cancel = (runPublicId: string, browser = admin.browser) => browser.mutate<{ canceled: boolean }>(`${folders}.bulkCancel`, { runPublicId });
const routeARoot = (order: Order) => ["customers", customerRef, "orders", order.reference];
// Increment 18 (R17, R18): the managed root is the order anchor of the workflow's storage folder (default
// customers/<customer ID>/orders/<order reference>), never "<name>-<id>".
const routeBRoot = (order: Order) => ["customers", customerRef, "orders", order.reference];
const receiptRows = (order: Order) => sys.t.db.select().from(storageOrderFolderSets)
  .where(eq(storageOrderFolderSets.orderPublicId, order.publicId)).orderBy(storageOrderFolderSets.id);
const queue = () => sys.t.db.select().from(jobRuns).where(inArray(jobRuns.type, [perOrderJob, bulkJob])).orderBy(jobRuns.id);
const savedRows = () => sys.t.db.select().from(storageOrderFolderTemplates).orderBy(storageOrderFolderTemplates.id);
const graphCount = () => graph.calls.length;
const deny = (result: TrpcResult, domainCode: string, reasonCode?: string) => {
  expect(result.status).toBe(403);
  expect(result.error?.safe).toMatchObject({ domainCode, ...(reasonCode ? { reasonCode } : {}) });
  expect(result.data).toBeUndefined();
};

const connectionConfig = (drive: Drive) => ({
  tenantId: "33333333-3333-4333-8333-333333333333", clientId: "44444444-4444-4444-8444-444444444444",
  siteUrl: graph.site.webUrl, siteId: graph.site.id, driveId: drive.id, driveName: drive.name, rootFolderPath: "",
});
async function enableConnection(drive: Drive) {
  const created = Browser.ok(await admin.browser.mutate<Connection>("storage.connections.create", {
    kind: "sharepoint", name: drive.name, config: connectionConfig(drive), credentials: { clientSecret: graph.validSecret },
  }));
  return testAndEnable(created);
}
async function testAndEnable(connection: Connection) {
  const tested = Browser.ok(await admin.browser.mutate<Connection>("storage.connections.test", {
    publicId: connection.publicId, expectedVersion: connection.version,
  }));
  return Browser.ok(await admin.browser.mutate<Connection>("storage.connections.update", {
    publicId: tested.publicId, expectedVersion: tested.version, enabled: true,
  }));
}

async function publishWorkflow(key: string, storageFolder?: string) {
  const endpoint = "orders.admin.workflows.drafts";
  const name = `Synthetic folders workflow ${key}`;
  const { publicId: draftId } = Browser.ok(await admin.browser.mutate<{ publicId: string }>(`${endpoint}.create`, {
    from: "blank", workflowKey: key, name,
  }));
  const state = (key: string, label: string, kind: string, tone: string) => ({ key, label, customerLabel: label, kind, tone });
  const transition = (from: string, to: string) => ({ from, to, allowedBy: ["admin"], notifyCustomer: false, requiresNote: false });
  const result = Browser.ok(await admin.browser.mutate<{ rowVersion: number; publishable: boolean }>(`${endpoint}.save`, {
    draftId, expectedVersion: 1, name,
    definition: {
      ...(storageFolder === undefined ? {} : { storageFolder }),
      states: [state("submitted", "Submitted", "initial", "info"), state("checking", "Checking", "active", "warning"),
        state("completed", "Completed", "terminal", "success"), state("canceled", "Canceled", "terminal", "neutral")],
      transitions: [transition("submitted", "checking"), transition("checking", "completed"), transition("submitted", "canceled")],
      stages: [{
        key: "intake", customerLabel: "Intake", staffLabel: "Intake", statusKeys: ["submitted"], actions: { uploadDocuments: true },
        folders: { documents: "Intake Packets/{phase_key}/Paper", audio: "Intake Packets/{phase_key}/Sound" },
        fileSync: { originals: phaseConnection.publicId, conversionStaging: null, intakeDelivery: null },
      }, {
        key: "review", customerLabel: "Review", staffLabel: "Review", statusKeys: ["checking"], actions: {},
        folders: { documents: "Review Packets/Paper", audio: "Review Packets/Sound" },
        fileSync: { originals: null, conversionStaging: null, intakeDelivery: null },
      }],
    },
  }));
  expect(result.publishable).toBe(true);
  Browser.ok(await admin.browser.mutate(`${endpoint}.publish`, { draftId, expectedVersion: result.rowVersion, makeDefault: true }));
  return name;
}

async function createOrder(label: string) {
  return Browser.ok(await customer.browser.mutate<Order>("orders.create", {
    projectName: "Ice Queen", items: [{ productPublicId: product, quantity: 1 }], idempotencyKey: `template-journey-${label}`,
  }));
}
async function transition(order: Order, toStatus: "checking" | "completed" | "canceled" = "checking") {
  const { version } = Browser.ok(await admin.browser.query<{ version: number }>("orders.admin.get", { orderId: order.publicId }));
  Browser.ok(await admin.browser.mutate("orders.transition", { orderId: order.publicId, expectedVersion: version, toStatus }));
}
function physical(drive: Drive, path: string[]) {
  const row = graph.findByPath(drive, path);
  expect(row?.folder, `missing expected folder (${path.length} segments)`).toBe(true);
  return row!;
}
function assertHas(drive: Drive, base: string[], paths: string[][]) {
  for (const path of paths) physical(drive, [...base, ...path]);
}
// Inc11 serialized a sorted list of encoded relative segment arrays. Spell it out independently
// against known workflow paths so an accidental hash-format change cannot make the test pass.
const legacyHash = (root: string[], leaves: string[][]) =>
  createHash("sha256").update(JSON.stringify(leaves.map((path) => JSON.stringify([...root, ...path])).sort())).digest("hex");
async function assertLegacyHash(order: Order) {
  expect((await receiptRows(order)).map((row) => [row.connectionPublicId, row.planHash]).sort()).toEqual([
    [defaultConnection.publicId, legacyHash(routeARoot(order), routeAPaths)],
    [phaseConnection.publicId, legacyHash(routeBRoot(order), phasePaths)],
  ].sort());
}

beforeAll(async () => {
  stopLogs = setLogSink({ write: (_level, line) => diagnostics.push(line) });
  sys = await createSystem({ logLevel: "debug" });
  admin = await bootstrapAdmin(sys, "template-admin@example.test");
  customer = await registerCustomer(sys, "template-customer@example.test", customerName);
  const { user } = Browser.ok(await customer.browser.query<{ user: { publicId: string; customerRef: string } }>("identity.me"));
  ({ publicId: customerId, customerRef } = user);
  const staffEmail = "template-staff@example.test";
  await sys.t.db.transaction((tx) => sys.container.services.identity.provisionLocalAccount({
    email: staffEmail, name: "Synthetic Staff", role: "staff", password: STRONG_PASSWORD, mustChangePassword: false,
  }, { tx, reason: "demo_seed" }));
  staff = sys.browser();
  Browser.ok(await staff.mutate("identity.signIn", { email: staffEmail, password: STRONG_PASSWORD }));
  await enrolTotp(sys, staff);
  await sys.container.services.settings.set("orders.workflow_rules.enabled", true);
  await elevate();
  product = await seedProduct(admin);
  defaultConnection = await enableConnection(defaultDrive);
  phaseConnection = await enableConnection(phaseDrive);
  extraConnection = await enableConnection(extraDrive);
  Browser.ok(await admin.browser.mutate("storage.assignments.set", { purpose: "order_files", connectionPublicIds: [defaultConnection.publicId] }));
  const phaseTarget = { publicId: phaseConnection.publicId, expectedVersion: phaseConnection.version };
  expect(Browser.ok(await admin.browser.mutate("storage.fileSync.testTarget", phaseTarget))).toMatchObject({ ok: true });
  Browser.ok(await admin.browser.mutate("storage.fileSync.setTarget", { ...phaseTarget, mode: "phase_files", confirm: true }));
}, 120_000);

afterAll(async () => {
  try { await sys?.close(); } finally { stopLogs?.(); }
});

it("applies the template to all three routes, preserves existing folders, and bulk stages only stale eligible orders", coreJourney, 120_000);

it("refuses hostile trees through HTTP without persisting, staging, or logging their values", async () => {
  const { version, extraConnectionPublicIds } = await readTemplate();
  const before = await savedRows();
  const traffic = graphCount();
  const jobs = (await queue()).length;
  const deep = folder("Depth A", folder("Depth B", folder("Depth C", folder("Depth D", folder("Depth E")))));
  const lookalikes = [folder("Fold Alpha", folder("Same Level"), folder("sAME lEVEL"))];
  const invalid = [
    [folder("..")], [folder("a/b")], [folder("Trailing Dot.")], [folder("Trailing Space ")], [folder("cOn.txt")],
    [folder("NUL")], [folder("Control\u0001Character")], [folder("Bidi\u202eMarker")], [folder("Bracket {source}")],
    [folder("Z".repeat(81))], [folder("e\u0301")], lookalikes, [deep],
    Array.from({ length: 61 }, (_, n) => folder(`Counted Folder ${n + 1}`)),
  ];
  await elevate();
  for (const [index, tree] of invalid.entries()) {
    const result = await save(version, tree, extraConnectionPublicIds);
    expect(result.status, `hostile tree case ${index}`).toBe(400);
    expect(result.error?.safe.reasonCode, `hostile tree case ${index}`).toBe("ORDER_FOLDER_TEMPLATE_INVALID");
  }
  const stale = await save(version - 1, reducedTree, extraConnectionPublicIds);
  expect(stale.status).toBe(409);
  expect(stale.error?.safe.reasonCode).toBe("ORDER_FOLDER_TEMPLATE_CHANGED");
  expect(await savedRows()).toEqual(before);
  expect((await readTemplate()).version).toBe(version);
  expect(await queue()).toHaveLength(jobs);
  expect(graphCount()).toBe(traffic);
  for (const marker of ["Trailing Dot.", "Bracket {source}", "Counted Folder 61", "Depth E", "Same Level"]) {
    expect(diagnostics.some((line) => line.includes(marker))).toBe(false);
  }
});

it("preserves staff's order read but hides paths; enforces admin, fresh step-up, and full-session gates", async () => {
  const view = await readTemplate();
  const { run } = await status();
  if (!run) throw new Error("Missing synthetic bulk run");
  const order = authOrder;
  const approvals = destinationVersions(view, view.extraConnectionPublicIds);
  const adminOnly = [
    (browser: Browser) => browser.query(`${template}.get`),
    (browser: Browser) => save(view.version, reducedTree, view.extraConnectionPublicIds, browser, approvals),
    (browser: Browser) => browser.query(`${template}.workflowFolders`),
    (browser: Browser) => start("all", browser),
    (browser: Browser) => browser.query(`${folders}.bulkStatus`),
    (browser: Browser) => cancel(run.publicId, browser),
  ];
  const before = { templates: await savedRows(), runs: await sys.t.db.select().from(storageOrderFolderRuns), receipts: await receiptRows(order), jobs: await queue() };
  const traffic = graphCount();
  for (const browser of [customer.browser, staff]) {
    for (const call of adminOnly) deny(await call(browser), "FORBIDDEN", "ROLE_NOT_PERMITTED");
  }
  deny(await getFolders(order, customer.browser), "FORBIDDEN", "ROLE_NOT_PERMITTED");
  const staffView = Browser.ok(await getFolders(order, staff)).items;
  expect(staffView).toHaveLength(3);
  expect(staffView.every((item) => item.paths === null)).toBe(true);
  const grants = ROLE_CAPABILITIES.staff as Set<Capability>;
  try {
    expect(grants.delete("orders.read_all")).toBe(true);
    deny(await getFolders(order, staff), "FORBIDDEN", "CAPABILITY_NOT_GRANTED");
  } finally { grants.add("orders.read_all"); }

  const pending = sys.browser();
  Browser.ok(await pending.mutate("identity.signIn", { email: admin.email, password: admin.password }));
  const me = Browser.ok(await pending.query<{ pendingSteps: string[] }>("identity.me"));
  expect(me.pendingSteps).toContain("mfa_challenge");
  for (const call of adminOnly) deny(await call(pending), "REMEDIATION_REQUIRED", "ACCOUNT_STEP_PENDING");
  deny(await getFolders(order, pending), "REMEDIATION_REQUIRED", "ACCOUNT_STEP_PENDING");

  sys.clock.advance(STEP_UP_MAX_AGE_MS + 1);
  deny(await save(view.version, initialTree, view.extraConnectionPublicIds), "STEP_UP_REQUIRED");
  deny(await start("all"), "STEP_UP_REQUIRED");
  expect(Browser.ok(await cancel(run.publicId))).toEqual({ canceled: false });
  expect((await readTemplate()).version).toBe(view.version);
  expect(await sys.t.db.select().from(storageOrderFolderRuns)).toEqual(before.runs);
  expect(await savedRows()).toEqual(before.templates);
  expect(await receiptRows(order)).toEqual(before.receipts);
  expect(await queue()).toEqual(before.jobs);
  expect(graphCount()).toBe(traffic);

  // Cancel's permitted without step-up even for a running run, not just an already-finished no-op.
  await elevate();
  const { run: active } = Browser.ok(await start("all"));
  if (!active) throw new Error("Missing active bulk run");
  sys.clock.advance(STEP_UP_MAX_AGE_MS + 1);
  expect(Browser.ok(await cancel(active.publicId))).toEqual({ canceled: true });
  await sys.drainJobs();
}, 60_000);

it("cancels a pinned run after a real template change, and an explicit empty template keeps the legacy hash", async () => {
  await elevate();
  const { version } = await readTemplate();
  const before = (await queue()).filter((row) => row.type === perOrderJob);
  const { run } = Browser.ok(await start("all"));
  if (!run) throw new Error("Missing pinned bulk run");
  expect(Browser.ok(await save(version, []))).toEqual({ version: version + 1, changed: true });
  expect(Browser.ok(await save(version + 1, []))).toEqual({ version: version + 1, changed: false });
  await sys.drainJobs();
  expect((await status()).run).toMatchObject({ publicId: run.publicId, state: "canceled", reasonCode: "TEMPLATE_CHANGED", scanned: 0, staged: 0 });
  expect((await queue()).filter((row) => row.type === perOrderJob)).toEqual(before);
  const empty = await createOrder("explicit-empty");
  await sys.drainJobs();
  await assertLegacyHash(empty);
  const baseline = await receiptRows(empty);
  const traffic = graphCount();
  await transition(empty);
  await sys.drainJobs();
  expect(await receiptRows(empty)).toEqual(baseline);
  expect(graphCount()).toBe(traffic);
});

it("fences queued extra work on retarget until reapproved and does not use a name-only base", async () => {
  await elevate();
  const extras = [extraConnection.publicId];
  const beforeRetarget = await readTemplate();
  const { version } = beforeRetarget;
  const displayedBeforeRetarget = destinationVersions(beforeRetarget, extras);
  expect(Browser.ok(await save(version, reducedTree, extras))).toMatchObject({ changed: true });
  const queued = await createOrder("retarget-queued");
  expect((await receiptRows(queued)).find((row) => row.connectionPublicId === extraConnection.publicId)?.state).toBe("pending");
  const currentConfig = Browser.ok(await admin.browser.query<Connection>("storage.connections.get", { publicId: extraConnection.publicId }));
  const retargeted = Browser.ok(await admin.browser.mutate<Connection>("storage.connections.update", {
    publicId: currentConfig.publicId, expectedVersion: currentConfig.version, config: connectionConfig(newExtraDrive),
    credentials: { clientSecret: graph.validSecret },
  }));
  extraConnection = await testAndEnable(retargeted);
  const targeted = await readTemplate();
  expect(targeted.connections.find((row) => row.publicId === extraConnection.publicId)).toMatchObject({ needsReapproval: true });
  const currentApproval = destinationVersions(targeted, extras);
  expect(currentApproval).not.toEqual(displayedBeforeRetarget);
  const rowsBeforeRejectedSaves = await savedRows();
  expect((await save(targeted.version, reducedTree, extras, admin.browser, [])).status).toBe(400);
  const staleApproval = await save(targeted.version, reducedTree, extras, admin.browser, displayedBeforeRetarget);
  expect(staleApproval.status).toBe(409);
  expect(staleApproval.error?.safe.reasonCode).toBe("ORDER_FOLDER_TEMPLATE_DESTINATION_CHANGED");
  expect(await savedRows()).toEqual(rowsBeforeRejectedSaves);
  await sys.drainJobs();
  expect(graph.findByPath(extraDrive, routeARoot(queued))).toBeNull();
  expect(graph.findByPath(newExtraDrive, routeARoot(queued))).toBeNull();
  expect((await receiptRows(queued)).find((row) => row.connectionPublicId === extraConnection.publicId))
    .toMatchObject({ state: "blocked", reasonCode: "DESTINATION_INACTIVE" });
  const later = await createOrder("retarget-unapproved");
  await sys.drainJobs();
  expect((await receiptRows(later)).some((row) => row.connectionPublicId === extraConnection.publicId)).toBe(false);
  expect(Browser.ok(await save(targeted.version, reducedTree, extras, admin.browser, currentApproval))).toMatchObject({
    version: targeted.version + 1, changed: true,
  });
  expect((await readTemplate()).connections.find((row) => row.publicId === extraConnection.publicId)).not.toMatchObject({ needsReapproval: true });
  await transition(queued);
  await sys.drainJobs();
  assertHas(newExtraDrive, routeARoot(queued), [[archiveName, notesName]]);
  expect(graph.findByPath(extraDrive, routeARoot(queued))).toBeNull();

  await publishWorkflow("name_only", "customers/{customer_ref}/orders/{order_name}/{phase}");
  const unsafe = await createOrder("name-only");
  const marker = graphCount();
  await sys.drainJobs();
  const items = Browser.ok(await getFolders(unsafe)).items;
  expect(items.find((entry) => entry.connectionPublicId === defaultConnection.publicId)).toMatchObject({
    templateBase: "missing", state: "created",
  });
  assertHas(phaseDrive, routeBRoot(unsafe), [[archiveName, notesName]]);
  const newExtraWrites = graph.calls.slice(marker).filter((call) => call.method === "POST" && call.path.includes(newExtraDrive.id));
  expect(newExtraWrites).toHaveLength(0);
  expect((await receiptRows(unsafe)).find((row) => row.connectionPublicId === extraConnection.publicId)?.state).not.toBe("created");
  await publishWorkflow("verified_anchor");

  // Revoke both a folders-only approval and an approval on a connection that independently serves a phase.
  const beforeDual = await readTemplate();
  Browser.ok(await save(beforeDual.version, reducedTree, [extraConnection.publicId, phaseConnection.publicId]));
  const revoked = await createOrder("revoked-approvals");
  const combined = Browser.ok(await getFolders(revoked)).items.find((row) => row.connectionPublicId === phaseConnection.publicId);
  expect(combined?.paths).toEqual(expect.arrayContaining([
    [...routeARoot(revoked), archiveName].join("/"), [...routeBRoot(revoked), archiveName].join("/"),
  ]));
  Browser.ok(await save(beforeDual.version + 1, reducedTree));
  await sys.drainJobs();
  expect((await receiptRows(revoked)).find((row) => row.connectionPublicId === extraConnection.publicId))
    .toMatchObject({ state: "blocked", reasonCode: "DESTINATION_INACTIVE" });
  expect((await receiptRows(revoked)).find((row) => row.connectionPublicId === phaseConnection.publicId))
    .toMatchObject({ state: "blocked", reasonCode: "PLAN_CHANGED" });
  expect(graph.findByPath(newExtraDrive, routeARoot(revoked))).toBeNull();
  expect(graph.findByPath(phaseDrive, routeARoot(revoked))).toBeNull();
  expect(graph.findByPath(phaseDrive, routeBRoot(revoked))).toBeNull();
}, 75_000);

it("keeps an echoed provider error and template names out of job payloads, failure records, audit, logs and alerts", async () => {
  const label = "Maple Secret Marker 577";
  const providerEcho = `Synthetic provider error echo: ${label}/${notesName}`;
  await elevate();
  const { version } = await readTemplate();
  Browser.ok(await save(version, [folder(label, folder(notesName))], [extraConnection.publicId]));
  const order = await createOrder("private-diagnostics");
  let injected = 0;
  graph.intercept(({ method, path }) => {
    if (method !== "POST" || !path.includes(defaultDrive.id) || !path.endsWith("/children")) return;
    injected += 1;
    return { status: 403, headers: {}, body: { error: { code: "accessDenied", message: providerEcho } } };
  });
  const payloads: { type: string; payload: unknown }[] = [];
  try {
    Browser.ok(await start("open"));
    const engine = engineFor(sys.container.services.jobs);
    if (!engine) throw new Error("Missing synthetic job worker");
    for (let count = 0; count < 60; count += 1) {
      const claim = await engine.claim();
      if (!claim) break;
      if (claim.job.type === perOrderJob || claim.job.type === bulkJob) payloads.push({ type: claim.job.type, payload: claim.job.payload });
      await engine.execute(claim);
    }
    expect(injected).toBeGreaterThan(0);
    expect(payloads.some((entry) => entry.type === perOrderJob)).toBe(true);
    expect(payloads.some((entry) => entry.type === bulkJob)).toBe(true);
    expect((await receiptRows(order)).find((row) => row.connectionPublicId === defaultConnection.publicId))
      .toMatchObject({ state: "failed", reasonCode: "PROVIDER_FAILED" });
    const alerts = await sys.t.db.select().from(operationalAlerts)
      .where(and(eq(operationalAlerts.source, "file_sync"), eq(operationalAlerts.orderPublicId, order.publicId)));
    expect(alerts.some((row) => row.code === "PROVIDER_FAILED")).toBe(true);
    const audit = await sys.audit({});
    expect(audit.some((event) => event.eventName === "storage.order_folder_template.updated")).toBe(true);
    expect(audit.some((event) => event.eventName === "storage.order_folders.failed" && event.orderPublicId === order.publicId)).toBe(true);
    const jobs = await queue();
    const attempts = await sys.t.db.select().from(jobAttempts).where(inArray(jobAttempts.jobId, jobs.map((row) => row.id)));
    expect(diagnostics.length).toBeGreaterThan(0);
    const wire = JSON.stringify({ payloads, audit, diagnostics, alerts, jobs, attempts });
    for (const sensitive of [archiveName, retiredName, notesName, label, providerEcho]) {
      expect(wire.includes(sensitive) || wire.includes(encodeURIComponent(sensitive)), "folder diagnostics leaked a folder name").toBe(false);
    }
  } finally { graph.clearInterceptors(); }
}, 75_000);

it("pauses bulk staging above 30 pending destination receipts, then resumes when the queued work drains", async () => {
  sys.clock.advance(180_000);
  await sys.drainJobs();
  await elevate();
  const delayedOrderJobs = new Set<string>();
  for (let n = 0; n < 11; n += 1) {
    const order = await createOrder(`back-pressure-${n}`);
    const rows = await receiptRows(order);
    expect(rows.filter((row) => row.state === "pending")).toHaveLength(3);
    for (const row of rows) if (row.jobPublicId) delayedOrderJobs.add(row.jobPublicId);
  }
  expect(delayedOrderJobs.size).toBe(11);
  // Keep the real per-order jobs queued but not runnable while the bulk worker takes its first batch.
  await sys.t.db.update(jobRuns).set({ runAt: new Date(sys.clock.now().getTime() + 120_000) })
    .where(inArray(jobRuns.publicId, [...delayedOrderJobs]));
  const preBulk = (await queue()).filter((row) => row.type === perOrderJob);
  const traffic = graphCount();
  const { run } = Browser.ok(await start("all"));
  if (!run) throw new Error("Missing back-pressure run");
  await sys.drainJobs();
  expect((await status()).run).toMatchObject({ publicId: run.publicId, state: "running", scanned: 0, staged: 0 });
  expect((await queue()).filter((row) => row.type === perOrderJob)).toEqual(preBulk);
  expect(graphCount()).toBe(traffic);
  expect((await queue()).some((row) => row.type === bulkJob && row.state === "queued"
    && row.runAt.getTime() === sys.clock.now().getTime() + 60_000)).toBe(true);

  sys.clock.advance(120_000);
  await sys.drainJobs();
  // The due retry may run before the first delayed folder job; allow the next retry after those jobs drain.
  sys.clock.advance(60_000);
  await sys.drainJobs();
  expect((await status()).run).toMatchObject({ publicId: run.publicId, state: "completed" });
}, 100_000);

async function coreJourney() {
  const name = await publishWorkflow("template_journey");
  const workflow = Browser.ok(await admin.browser.query<{ name: string; storageFolderBase: string; phases: unknown[] }[]>(`${template}.workflowFolders`))
    .find((entry) => entry.name === name);
  expect(workflow).toMatchObject({ storageFolderBase: "customers/{customer_ref}/orders/{order_ref}", hasOrderToken: true,
    phases: expect.arrayContaining([expect.objectContaining({ key: "intake", documents: "Intake Packets/intake/Paper" })]) });
  expect(await savedRows()).toHaveLength(0);
  const upgrade = await createOrder("upgrade");
  const dormant = await createOrder("dormant");
  const trashed = await createOrder("trashed");
  const terminal = await createOrder("terminal");
  await transition(terminal, "canceled");
  await sys.drainJobs();
  await assertLegacyHash(upgrade);
  const oldRows = await receiptRows(upgrade);
  const oldJobCount = (await queue()).length;
  const oldGraphCount = graphCount();
  await transition(upgrade);
  await sys.drainJobs();
  expect(await receiptRows(upgrade)).toEqual(oldRows);
  expect(await queue()).toHaveLength(oldJobCount);
  expect(graphCount()).toBe(oldGraphCount);
  Browser.ok(await admin.browser.mutate("trash.moveToTrash", {
    kind: "order", publicId: trashed.publicId, idempotencyKey: "template-journey-trash",
  }));
  const dormantBaseline = await receiptRows(dormant);
  const trashedBaseline = await receiptRows(trashed);
  const terminalBaseline = await receiptRows(terminal);
  const extras = [extraConnection.publicId];
  const zero = await readTemplate();
  expect(zero).toMatchObject({ version: 0, folderCount: 0, folders: [], extraConnectionPublicIds: [] });
  expect(zero.connections).toEqual(expect.arrayContaining([
    expect.objectContaining({ publicId: defaultConnection.publicId, usedFor: ["order_files"], selectable: false }),
    expect.objectContaining({ publicId: phaseConnection.publicId, usedFor: ["phase_files"] }),
    expect.objectContaining({ publicId: extraConnection.publicId, usedFor: [], selectable: true }),
  ]));
  const queueBeforeSave = (await queue()).length;
  const trafficBeforeSave = graphCount();
  const firstSave = Browser.ok(await save(0, initialTree, extras));
  expect(firstSave).toEqual({ version: 1, changed: true });
  expect(Browser.ok(await save(1, initialTree, extras))).toEqual({ version: 1, changed: false });
  expect(await savedRows()).toHaveLength(1);
  expect(await queue()).toHaveLength(queueBeforeSave);
  expect(graphCount()).toBe(trafficBeforeSave);
  expect(await receiptRows(dormant)).toEqual(dormantBaseline);

  const live = await createOrder("new");
  authOrder = live;
  await sys.drainJobs();
  const added = [[archiveName], [archiveName, notesName], [retiredName]];
  assertHas(defaultDrive, routeARoot(live), [...routeAPaths, ...added]);
  assertHas(phaseDrive, routeBRoot(live), [...phasePaths, ...added]);
  assertHas(extraDrive, routeARoot(live), [...extraPaths, ...added]);
  // One tree, shared anchor: route A (receives files) has no managed-phase folders; route B has them exactly once;
  // the phase library never gets route A's review folders.
  expect(graph.findByPath(defaultDrive, [...routeARoot(live), phasePaths[0]![0]!])).toBeNull();
  const anchorOnB = physical(phaseDrive, routeBRoot(live));
  const managedOnB = [...phaseDrive.items.values()].filter((item) => item.folder && item.name === phasePaths[0]![0]! &&
    graph.findByPath(phaseDrive, [...routeBRoot(live), item.name])?.id === item.id);
  expect(managedOnB.map((item) => item.parentId)).toEqual([anchorOnB.id]);
  expect(graph.findByPath(phaseDrive, [...routeBRoot(live), routeAPaths[0]![0]!])).toBeNull();
  expect(graph.findByPath(phaseDrive, [`${customerName}-${customerId}`])).toBeNull();
  const rows = Browser.ok(await getFolders(live)).items;
  expect(rows).toHaveLength(3);
  for (const [connection, route, base, expectedPaths] of [
    [defaultConnection, "order_files", routeARoot(live), routeAPaths],
    [phaseConnection, "phase_files", routeBRoot(live), phasePaths],
    [extraConnection, "order_folders", routeARoot(live), extraPaths],
  ] as const) {
    const view = rows.find((entry) => entry.connectionPublicId === connection.publicId);
    expect(view).toMatchObject({ route, state: "created", templateBase: "ok" });
    expect(view?.paths?.toSorted()).toEqual([...expectedPaths, ...added].map((path) => [...base, ...path].join("/")).sort());
  }
  const bytes = exampleDocx();
  const upload = await customer.browser.raw("post", `/api/files/upload/${live.publicId}?stageKey=intake&intent=document`)
    .attach("files", bytes, "synthetic-template-copy.docx");
  expect(upload.status).toBe(200);
  expect(upload.body.results).toMatchObject([{ outcome: "completed" }]);
  await sys.drainJobs();
  expect([...defaultDrive.items.values(), ...phaseDrive.items.values()].some((item) => !item.folder && item.content?.equals(bytes))).toBe(true);
  expect([...extraDrive.items.values()].every((item) => item.folder)).toBe(true);
  const retiredIds = [
    physical(defaultDrive, [...routeARoot(live), retiredName]).id,
    physical(phaseDrive, [...routeBRoot(live), retiredName]).id,
    physical(extraDrive, [...routeARoot(live), retiredName]).id,
  ];
  const deleteCalls = graph.calls.filter((call) => call.method === "DELETE").length;
  expect(Browser.ok(await save(1, reducedTree, extras))).toEqual({ version: 2, changed: true });
  await transition(live);
  await sys.drainJobs();
  expect([
    physical(defaultDrive, [...routeARoot(live), retiredName]).id,
    physical(phaseDrive, [...routeBRoot(live), retiredName]).id,
    physical(extraDrive, [...routeARoot(live), retiredName]).id,
  ]).toEqual(retiredIds);
  expect(graph.calls.filter((call) => call.method === "DELETE")).toHaveLength(deleteCalls);
  expect(graph.findByPath(defaultDrive, [...routeARoot(dormant), archiveName])).toBeNull();
  expect(await receiptRows(dormant)).toEqual(dormantBaseline);

  const alreadyCurrent = await receiptRows(live);
  const beforeBulk = await status();
  expect(beforeBulk).toMatchObject({ run: null, eligibleOrders: { open: 3, all: 4 } });
  const { run: firstRun } = Browser.ok(await start("open"));
  if (!firstRun) throw new Error("Missing first bulk run");
  const conflict = await start("all");
  expect(conflict.status).toBe(409);
  expect(conflict.error?.safe.reasonCode).toBe("ORDER_FOLDERS_BULK_RUNNING");
  expect(Browser.ok(await cancel(firstRun.publicId))).toEqual({ canceled: true });
  await sys.drainJobs();
  expect((await status()).run).toMatchObject({ state: "canceled", scanned: 0, staged: 0 });
  expect(await receiptRows(dormant)).toEqual(dormantBaseline);

  const { run: nextRun } = Browser.ok(await start("open"));
  if (!nextRun) throw new Error("Missing next bulk run");
  expect(Browser.ok(await cancel(firstRun.publicId))).toEqual({ canceled: false });
  expect((await status()).run).toMatchObject({ publicId: nextRun.publicId, state: "running" });
  const afterWatermark = await createOrder("after-watermark");
  await sys.drainJobs();
  expect((await status()).run).toMatchObject({ publicId: nextRun.publicId, state: "completed", scanned: 3, staged: 2 });
  sys.clock.advance(60_000);
  await sys.drainJobs();
  assertHas(defaultDrive, routeARoot(dormant), [[archiveName, notesName]]);
  assertHas(phaseDrive, routeBRoot(dormant), [[archiveName, notesName]]);
  assertHas(extraDrive, routeARoot(dormant), [[archiveName, notesName]]);
  expect(graph.findByPath(defaultDrive, [...routeARoot(dormant), retiredName])).toBeNull();
  expect(await receiptRows(live)).toEqual(alreadyCurrent);
  expect(await receiptRows(trashed)).toEqual(trashedBaseline);
  expect(await receiptRows(terminal)).toEqual(terminalBaseline);
  expect((await receiptRows(afterWatermark)).every((row) => row.state === "created")).toBe(true);
  Browser.ok(await start("all"));
  await sys.drainJobs();
  expect((await status()).run).toMatchObject({ state: "completed", scanned: 5, staged: 1 });
  assertHas(defaultDrive, routeARoot(terminal), [[archiveName, notesName]]);
  expect(await receiptRows(trashed)).toEqual(trashedBaseline);
}
