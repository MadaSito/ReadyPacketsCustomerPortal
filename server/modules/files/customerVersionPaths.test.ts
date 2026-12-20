/**
 * Increment 21 R21/T6 (review on e3489748): the customer-version read paths that files.test.ts does not own.
 * b. documentStatus + listDocumentVersions with refusal parity; f. the archive ZIP through POST /api/files/archives/download;
 * g. teamFiles with a team-scoped staff principal; j. the customer order activity feed (audit module) and counts;
 * hiding or removing the head when there is no pointer (customers see nothing, never an older row).
 * Real MySQL, local fakes for orders and identity. Synthetic data only (Zeus Greene, example.test).
 */
import express from "express";
import request from "supertest";
import yauzl from "yauzl";
import { eq } from "drizzle-orm";
import { int, mysqlTable } from "drizzle-orm/mysql-core";
import { Readable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { createTestDeps, fakePrincipal, silentLogger, type TestHarness } from "../../../tests/helpers/fakes.js";
import { DomainError, notFound } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext, runWithRequestContext } from "../../core/requestContext.js";
import type { SessionPrincipal, Tx } from "../../core/types.js";
import type { ModuleDeps } from "../../container.js";
import { setHttpState } from "../../http/requestState.js";
import { createChainService } from "../audit/chain.js";
import { createAuditEmitter } from "../audit/emitter.js";
import { listOrderActivity } from "../audit/orderActivity.js";
import * as auditSchema from "../audit/schema.js";
import { auditEvents } from "../audit/schema.js";
import { users } from "../identity/schema.js";
import { orders } from "../orders/schema.js";
import { createTrashRegistry } from "../trash/ports.js";
import { ARCHIVE_BUILD_JOB, createFileArchivesModule, type FileArchivesModule } from "./archives.js";
import { fileArchiveTickets, fileArchives } from "./archivesSchema.js";
import { registerFilesHttpRoutes } from "./http.js";
import { createFilesModule, type FilesModule, type UploadOptions } from "./index.js";
import { fileAccessLog, fileDownloadTickets, filePlaybackGrants, orderFileCustomerRemovals, orderFileCustomerVersions, orderFiles } from "./schema.js";
import { exampleDocx, exampleWav } from "./fixtures.test-support.js";

const orderPublicId = `01JTEST${"0".repeat(19)}`;
const userPublicId = `01JTEST${"0".repeat(18)}1`;
const orderId = 201;
const lockRows = mysqlTable("test_file_order_locks", { id: int("id").primaryKey() });
const upload: UploadOptions = { category: "supporting", visibility: "customer_visible" };
const STAGE = "design";

let t: TestDb;
let h: TestHarness;
let files: FilesModule;
let archives: FileArchivesModule;
let owner: SessionPrincipal;
let staff: SessionPrincipal;
let stagesOn: boolean;

beforeAll(async () => {
  t = await createTestDb({ schema: {
    ...auditSchema, users, orders, orderFiles, fileDownloadTickets, filePlaybackGrants, fileAccessLog, orderFileCustomerRemovals,
    orderFileCustomerVersions, fileArchives, fileArchiveTickets, lockRows,
  } });
  await t.db.insert(lockRows).values({ id: orderId });
  await t.db.insert(users).values({ id: 1, publicId: userPublicId, emailEnc: "synthetic", emailIndex: "b".repeat(64), nameEnc: "synthetic", role: "customer" });
  await t.db.insert(orders).values({ id: orderId, publicId: orderPublicId, reference: "RP-TEST", projectName: "Synthetic", ownerUserId: 1,
    workflowVersionId: 1, statusKey: "intake", subtotalMinor: 0, totalMinor: 0, currency: "USD" });
});
afterAll(() => t?.cleanup());

beforeEach(async () => {
  for (const table of [fileArchiveTickets, fileArchives, fileDownloadTickets, filePlaybackGrants, fileAccessLog, orderFileCustomerVersions, orderFiles, auditEvents]) {
    await t.db.delete(table);
  }
  h = createTestDeps({ db: t.db });
  h.services.trash = createTrashRegistry();
  files = createFilesModule(h.deps);
  h.services.files = files;
  const now = h.clock.now();
  owner = fakePrincipal({ userPublicId, mfaVerifiedAt: now });
  staff = fakePrincipal({ role: "staff", mfaVerifiedAt: now });
  const principals = new Map([owner, staff].map((p) => [p.sessionId, p]));
  const read = async (principal: SessionPrincipal, id: number | string) => {
    if (id !== orderPublicId && id !== orderId) throw notFound("ORDER_NOT_FOUND");
    const accessRole = principal.role !== "customer" ? principal.role : principal.userId === owner.userId ? "owner" : null;
    if (!accessRole || principal.state !== "full") throw notFound("ORDER_NOT_FOUND");
    return {
      id: orderId, publicId: orderPublicId, reference: "RP-TEST", ownerPublicId: userPublicId, ownerUserId: owner.userId,
      lockState: "none", statusKey: "intake", origin: "portal", accessRole, canWrite: true, locked: false, readOnlyImported: false,
    };
  };
  const write = async (principal: SessionPrincipal, id: number | string, options?: { tx?: Tx; forUpdate?: boolean }) => {
    if (options?.forUpdate && options.tx) await options.tx.select().from(lockRows).where(eq(lockRows.id, orderId)).for("update");
    return read(principal, id);
  };
  const ref = { id: orderId, publicId: orderPublicId, name: "Synthetic order", reference: "RP-TEST", ownerUserId: owner.userId, lockState: "none", statusKey: "intake", workflowVersionId: 1 };
  h.services.orders = {
    assertCanReadOrder: read, assertCanWriteOrder: write, assertCanReadOrderById: read, assertCanWriteOrderById: write,
    gates: { async assertCustomerMayWork() {} },
    async getOrderRefByPublicId(id: string) { return id === orderPublicId ? ref : null; },
    async getOrderRefById(id: number) { return id === orderId ? ref : null; },
    async getFileUploadSlots(principal: SessionPrincipal, id: string) { await write(principal, id); return { statusKey: "intake", slots: [] }; },
    async assertFileStatusWritable() {},
    async isStatusPhaseLocked() { return false; },
    async getFileSlotForCustody() { return null; },
  } as unknown as TestHarness["services"]["orders"];
  // Stages appear only once the rows are moved into the synthetic stage, so uploads use the plain (non-stage) path.
  const stages = {
      listForOrder: async () => ({ format: 3, statusToStage: {},
        stages: [{ key: STAGE, viewable: true, customerLabel: "Phase 1 Design", staffLabel: "Internal design" }] }),
      // The team-scoped read asks the stage for teamFileReview; staff management gets the same synthetic stage.
      assertStageAccess: async () => ({ stage: { key: STAGE, actions: { teamFileReview: true }, governance: {} } }),
  };
  stagesOn = false;
  Object.defineProperty(h.services.orders, "stages", { get: () => (stagesOn ? stages : undefined) });
  h.services.identity = {
    async getUser(userId: number) { return userId === owner.userId ?
      { id: userId, publicId: userPublicId, name: "Zeus Greene", customerRef: "SAMPLE", status: "active" } : null; },
    sessions: {
      async assertCurrent(p: SessionPrincipal) { return { pendingSteps: [], role: p.role, stepUpAt: p.stepUpAt, mfaVerifiedAt: p.mfaVerifiedAt }; },
      async principalForJob(sessionId: string, userId: number) {
        const p = principals.get(sessionId);
        if (!p || p.userId !== userId) throw new DomainError("UNAUTHENTICATED", "SESSION_NOT_CURRENT", "Signed out.");
        return p;
      },
      async getState(sessionId: string) {
        const p = principals.get(sessionId);
        return p ? { sessionId, userId: p.userId, userPublicId: p.userPublicId, role: p.role, userStatus: "active", live: true,
          revokedAt: null, mfaVerifiedAt: p.mfaVerifiedAt, stepUpAt: p.stepUpAt, authMethod: p.authMethod } : null;
      },
    },
    transitions: { derive: async () => [] },
  } as unknown as TestHarness["services"]["identity"];
  archives = createFileArchivesModule(h.deps);
  Object.assign(h.services, { fileArchives: archives });
});

async function add(principal: SessionPrincipal, options: UploadOptions = upload, filename = "synthetic.wav", bytes: Buffer = exampleWav()) {
  const plan = await files.beginUpload(principal, orderPublicId, options);
  const stage = await files.stageUpload(filename, Readable.from([bytes]), plan.rules);
  return files.commitUpload(principal, plan, stage).finally(() => files.cleanUpload(stage));
}
/** Staff replacement that keeps the original for the customer (R20 "original"). */
const keepOriginal = (previous: { publicId: string }, filename?: string, bytes?: Buffer) =>
  add(staff, { ...upload, versionOf: previous.publicId, customerVersion: "original", customerVersionLock: 0 }, filename, bytes);
/** Staff replacement with the default "updated" choice. */
const replace = (previous: { publicId: string }) => add(staff, { ...upload, versionOf: previous.publicId });
/** Puts every row of the order in the synthetic stage as a deliverable (archives and team files read deliverables by stage). */
async function asStageDeliverables() {
  await t.db.update(orderFiles).set({ stageKey: STAGE, category: "deliverable" }).where(eq(orderFiles.orderId, orderId));
  stagesOn = true;
}
const ids = (page: { items: Array<{ publicId: string }> }) => page.items.map(({ publicId }) => publicId);

/** The full refusal shape a caller can observe; a hidden version must look exactly like a file that does not exist. */
async function refusal(promise: Promise<unknown>) {
  try { await promise; } catch (error) {
    if (error instanceof DomainError) return { code: error.code, reasonCode: error.reasonCode, message: error.message, details: error.details };
    throw error;
  }
  return "NO_ERROR";
}
const missingFile = () => ulid();
const notFoundShape = expect.objectContaining({ code: "NOT_FOUND", reasonCode: "FILE_NOT_FOUND" });

function appFor(principal: SessionPrincipal) {
  const app = express();
  app.use(express.json({ limit: "4kb" }));
  app.use((req, _res, next) => {
    setHttpState(req, { context: newRequestContext("test"), session: principal, cspNonce: "synthetic", transport: { issue() {}, clear() {} } });
    next();
  });
  const router = express.Router();
  registerFilesHttpRoutes(router, h.services);
  app.use("/api/files", router);
  const errors: express.ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    if (error instanceof DomainError) {
      const status = error.code === "NOT_FOUND" ? 404 : error.code === "CONFLICT" ? 409 : 400;
      res.status(status).json({ reason: error.reasonCode });
    } else res.status(500).json({ reason: "INTERNAL" });
  };
  return app.use(errors);
}

function readZip(buffer: Buffer): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return reject(err);
      const out = new Map<string, Buffer>();
      zip.on("entry", (entry: yauzl.Entry) => zip.openReadStream(entry, (e, s) => {
        if (e || !s) return reject(e);
        const chunks: Buffer[] = [];
        s.on("data", (c: Buffer) => chunks.push(c)).on("end", () => { out.set(entry.fileName, Buffer.concat(chunks)); zip.readEntry(); });
      }));
      zip.on("end", () => resolve(out));
      zip.readEntry();
    });
  });
}

/** supertest does not buffer application/zip into a Buffer by default. */
const binary = ((res: NodeJS.ReadableStream, done: (error: Error | null, body: Buffer) => void) => {
  const chunks: Buffer[] = [];
  res.on("data", (c: Buffer) => chunks.push(c)).on("end", () => done(null, Buffer.concat(chunks)));
}) as unknown as Parameters<request.Test["parse"]>[0];

describe("R21/T6 customer version: paths outside files.test.ts", () => {
  it("b. documentStatus and listDocumentVersions: the pinned original only; the hidden head refuses exactly like a missing file", async () => {
    const source = await add(owner, upload, "plan.docx", exampleDocx("Zeus Greene original"));
    const head = await keepOriginal(source, "plan.docx", exampleDocx("Staff draft"));
    expect(head.visibility).toBe("staff_only");
    await expect(files.documentStatus(owner, { orderPublicId, filePublicId: source.publicId })).resolves.toMatchObject({ canEdit: false });
    expect((await files.listDocumentVersions(owner, { orderPublicId, filePublicId: source.publicId })).map((row) => row.publicId))
      .toEqual([source.publicId]);
    const missing = missingFile();
    for (const call of [files.documentStatus.bind(files), files.listDocumentVersions.bind(files)]) {
      const hidden = await refusal(call(owner, { orderPublicId, filePublicId: head.publicId }));
      expect(hidden).toEqual(notFoundShape);
      expect(hidden).toEqual(await refusal(call(owner, { orderPublicId, filePublicId: missing })));
    }
    // Staff still see both versions (control).
    expect((await files.listDocumentVersions(staff, { orderPublicId, filePublicId: head.publicId })).map((row) => row.publicId).sort())
      .toEqual([source.publicId, head.publicId].sort());
  });

  it("f. the archive ZIP served by POST /api/files/archives/download holds only the customer version", async () => {
    const first = await add(owner, upload, "voice.wav");
    const head = await keepOriginal(first, "voice.wav", exampleWav(2));
    const other = await add(owner, upload, "notes.wav", exampleWav(3));
    await asStageDeliverables();
    const view = await archives.request(owner, { orderId: orderPublicId, stageKey: STAGE });
    expect(view.fileCount).toBe(2);
    await h.jobs.runAll(ARCHIVE_BUILD_JOB);
    expect((await archives.status(owner, view.archiveId)).state).toBe("ready");
    const { ticket } = await archives.issueDownloadTicket(owner, view.archiveId);
    const res = await request(appFor(owner)).post("/api/files/archives/download").send({ ticket }).buffer(true).parse(binary).expect(200);
    expect(res.headers["content-type"]).toContain("application/zip");
    const entries = await readZip(res.body as Buffer);
    const sizes = [...entries.values()].map((b) => b.length).sort();
    const [firstRow] = await t.db.select().from(orderFiles).where(eq(orderFiles.publicId, first.publicId));
    const [otherRow] = await t.db.select().from(orderFiles).where(eq(orderFiles.publicId, other.publicId));
    const [headRow] = await t.db.select().from(orderFiles).where(eq(orderFiles.publicId, head.publicId));
    expect(entries.size).toBe(2);
    expect(sizes).toEqual([firstRow!.byteSize, otherRow!.byteSize].sort());
    expect([...entries.values()].some((b) => b.length === headRow!.byteSize && headRow!.byteSize !== firstRow!.byteSize)).toBe(false);
    // The single-use ticket is spent; a replay refuses.
    const replay = await request(appFor(owner)).post("/api/files/archives/download").send({ ticket });
    expect(replay.body).toEqual({ reason: "DOWNLOAD_TICKET_INVALID" });
  });

  it("f. an archive snapshot taken before a hide no longer serves the hidden row", async () => {
    const first = await add(owner, upload, "voice.wav");
    await asStageDeliverables();
    const view = await archives.request(owner, { orderId: orderPublicId, stageKey: STAGE });
    await files.setVisibility(staff, first.publicId, "staff_only");
    await h.jobs.runAll(ARCHIVE_BUILD_JOB);
    // The build re-reads each file as the requester: the hidden row fails the build, so no ZIP is ever served.
    expect(await archives.status(owner, view.archiveId)).toMatchObject({ state: "failed", reasonCode: "FILE_NOT_FOUND", zipBytes: null });
    expect(await refusal(archives.issueDownloadTicket(owner, view.archiveId))).not.toBe("NO_ERROR");
    expect(await refusal(archives.request(owner, { orderId: orderPublicId, stageKey: STAGE }))).toMatchObject({ reasonCode: "ARCHIVE_EMPTY" });
  });

  it("g. teamFiles with a team-scoped staff principal lists the customer version, not the staff head", async () => {
    const first = await add(owner);
    const head = await keepOriginal(first);
    const plain = await add(owner);
    const updated = await replace(plain);
    await asStageDeliverables();
    expect(ids(await files.teamFiles(staff, orderPublicId, STAGE)).sort()).toEqual([first.publicId, updated.publicId].sort());
    // Control: the unscoped staff read sees the heads.
    expect(ids(await files.listDeliverableFiles(staff, { orderPublicId, stageKey: STAGE })).sort()).toEqual([head.publicId, updated.publicId].sort());
  });

  it("j. customer order activity and counts reveal no hidden or non-chosen version", async () => {
    const first = await add(owner);
    const head = await keepOriginal(first);
    expect((await files.list(owner, orderPublicId, {})).items).toHaveLength(1);
    expect((await files.list(owner, orderPublicId, { includeVersions: true })).items).toHaveLength(1);
    // Replay what the files module recorded into the durable store and read the customer feed (audit module).
    const emitter = createAuditEmitter({ config: h.config, db: t.db, clock: h.clock, logger: silentLogger, crypto: h.deps.crypto });
    for (const event of h.audit.events) {
      const rc = newRequestContext("http", { correlationId: "corr-synthetic" });
      await runWithRequestContext(rc, () => emitter.record(event));
    }
    const deps = { ...h.deps, db: t.db, audit: emitter } as unknown as ModuleDeps;
    const ctx = { deps, chain: createChainService({ db: t.db, clock: h.clock, logger: silentLogger, auditChainKey: h.config.auditChainKey, installationId: h.config.installationId }) };
    const page = await listOrderActivity(ctx, owner, { orderPublicId });
    expect(page.view).toBe("customer");
    expect(page.items.filter((item) => item.label === "File uploaded")).toHaveLength(1);
    const json = JSON.stringify(page);
    for (const leak of [head.publicId, first.publicId, "staff_only", "customer_version"]) expect(json).not.toContain(leak);
    // Staff control: both uploads are in the staff feed.
    const staffPage = await listOrderActivity(ctx, staff, { orderPublicId, category: "files" });
    expect(staffPage.items.filter((item) => item.label === "File uploaded")).toHaveLength(2);
  });

  it("hiding the head with no pointer: the customer sees nothing, never the older row", async () => {
    const first = await add(owner);
    const head = await replace(first);
    expect(await t.db.select().from(orderFileCustomerVersions)).toEqual([]);
    await files.setVisibility(staff, head.publicId, "staff_only");
    expect(await t.db.select().from(orderFileCustomerVersions)).toEqual([]);
    expect(ids(await files.list(owner, orderPublicId, {}))).toEqual([]);
    expect(ids(await files.list(owner, orderPublicId, { includeVersions: true }))).toEqual([]);
    expect(ids(await files.listDeliverableFiles(owner, { orderPublicId }))).toEqual([]);
    const missing = missingFile();
    for (const id of [first.publicId, head.publicId]) {
      const read = await refusal(files.assertCanReadFile(owner, id));
      expect(read).toEqual(notFoundShape);
      expect(read).toEqual(await refusal(files.assertCanReadFile(owner, missing)));
      expect(await refusal(files.issueDownloadTicket(owner, id))).toEqual(await refusal(files.issueDownloadTicket(owner, missing)));
    }
    await asStageDeliverables();
    expect(ids(await files.teamFiles(staff, orderPublicId, STAGE))).toEqual([]);
    expect(await refusal(archives.request(owner, { orderId: orderPublicId, stageKey: STAGE }))).toMatchObject({ reasonCode: "ARCHIVE_EMPTY" });
  });

  it("removing the head with no pointer: the customer sees nothing, never the older row", async () => {
    const first = await add(owner);
    const head = await replace(first);
    await files.remove(staff, head.publicId);
    expect(await t.db.select().from(orderFileCustomerVersions)).toEqual([]);
    expect(ids(await files.list(owner, orderPublicId, {}))).toEqual([]);
    expect(ids(await files.list(owner, orderPublicId, { includeVersions: true }))).toEqual([]);
    expect(ids(await files.listDeliverableFiles(owner, { orderPublicId }))).toEqual([]);
    const missing = missingFile();
    for (const id of [first.publicId, head.publicId]) {
      const read = await refusal(files.assertCanReadFile(owner, id));
      expect(read).toEqual(notFoundShape);
      expect(read).toEqual(await refusal(files.assertCanReadFile(owner, missing)));
      expect(await refusal(files.issuePlaybackTicket(owner, orderPublicId, id)))
        .toEqual(await refusal(files.issuePlaybackTicket(owner, orderPublicId, missing)));
    }
    await asStageDeliverables();
    expect(ids(await files.teamFiles(staff, orderPublicId, STAGE))).toEqual([]);
  });
});
