import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { int, mysqlTable } from "drizzle-orm/mysql-core";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { createTestDeps, fakePrincipal, type TestHarness } from "../../../tests/helpers/fakes.js";
import { DomainError, notFound } from "../../core/errors.js";
import { buildEnvelope, sanitiseAttribute } from "../audit/envelope.js";
import { auditEvents } from "../audit/schema.js";
import { users } from "../identity/schema.js";
import { orders } from "../orders/schema.js";
import { createTrashRegistry } from "../trash/ports.js";
import { newRequestContext, runWithRequestContext } from "../../core/requestContext.js";
import type { SessionPrincipal, Tx } from "../../core/types.js";
import type { StageGovernance, StageUploadIntent } from "../../../shared/workflowStages.js";
import { setHttpState } from "../../http/requestState.js";
import { registerFilesHttpRoutes } from "./http.js";
import { filesRouter } from "./router.js";
import { createFilesModule, type FilesModule, type FileUploadSlot, type UploadOptions } from "./index.js";
import type { ApiCaller, PublicApiProviders } from "../publicApi/ports.js";
import { createObjectStorage } from "./storage.js";
import { fileAccessLog, fileDownloadTickets, filePlaybackGrants, orderFileCustomerRemovals, orderFileCustomerVersions, orderFileLocks, orderFiles } from "./schema.js";
import { ROLE_CAPABILITIES, type Capability } from "../../../shared/capabilities.js";
import { exampleDocx, exampleMp4, examplePdf, exampleWav, exampleWebm } from "./fixtures.test-support.js";

const orderPublicId = `01JTEST${"0".repeat(19)}`;
const userPublicId = `01JTEST${"0".repeat(18)}1`;
const orderId = 201;
const lockRows = mysqlTable("test_file_order_locks", { id: int("id").primaryKey() });
const upload: UploadOptions = { category: "supporting", visibility: "customer_visible" };
const voiceSlot: FileUploadSlot = {
  key: "voice_evidence", label: "Voice evidence", kind: "audio", maxCount: 1, allowedTypes: ["wav", "webm"],
  task: { kind: "upload", taskKey: "voice_evidence" }, acceptsUpload: true, acceptsEdit: false,
};
let t: TestDb;
let h: TestHarness;
let files: FilesModule;
let owner: SessionPrincipal;
let grantee: SessionPrincipal;
let stranger: SessionPrincipal;
let staff: SessionPrincipal;
let grant: false | "viewer" | "contributor";
let locked: "none" | "imported_read_only" | "legal_hold";
let orderOwner: SessionPrincipal;
let orderStage: string;
let orderOrigin: "portal" | "import";
let revokedSession: string | null;
let persistedAdminStepUp: Date | null | undefined;
let holdAtPurgeLock: boolean;
let slotEnabled: boolean;
let phaseLocked: boolean;
let acceptanceRequired: boolean;
let agreementRequired: boolean;
let extraSlots: FileUploadSlot[];
  let gateActions: { action: string; statusKey: string | null }[];

beforeAll(async () => {
  t = await createTestDb({ schema: { users, orders, orderFiles, fileDownloadTickets, filePlaybackGrants, fileAccessLog, orderFileCustomerRemovals, orderFileCustomerVersions, orderFileLocks, lockRows, auditEvents } });
  await t.db.insert(lockRows).values({ id: orderId });
  await t.db.insert(users).values({ id: 1, publicId: userPublicId, emailEnc: "synthetic", emailIndex: "a".repeat(64), nameEnc: "synthetic", role: "customer" });
  await t.db.insert(orders).values({ id: orderId, publicId: orderPublicId, reference: "RP-TEST", projectName: "Synthetic", ownerUserId: 1,
    workflowVersionId: 1, statusKey: "intake", subtotalMinor: 0, totalMinor: 0, currency: "USD" });
});
afterAll(() => t?.cleanup());
beforeEach(async () => {
  for (const table of [fileDownloadTickets, filePlaybackGrants, fileAccessLog, orderFileCustomerVersions, orderFileLocks, orderFiles]) await t.db.delete(table);
  h = createTestDeps({ db: t.db });
  h.services.trash = createTrashRegistry();
  files = createFilesModule(h.deps);
  h.services.files = files;
  owner = fakePrincipal({ userPublicId });
  grantee = fakePrincipal();
  stranger = fakePrincipal();
  staff = fakePrincipal({ role: "staff" });
  grant = false;
  locked = "none";
  orderOwner = owner;
  orderStage = "intake";
  orderOrigin = "portal";
  revokedSession = null;
  persistedAdminStepUp = undefined;
  holdAtPurgeLock = false;
  slotEnabled = false;
  phaseLocked = false;
  acceptanceRequired = false;
  agreementRequired = false;
  extraSlots = [];
  gateActions = [];
  const read = async (principal: SessionPrincipal, id: number | string) => {
    if (id !== orderPublicId && id !== orderId) throw notFound("ORDER_NOT_FOUND");
    const accessRole = principal.role !== "customer" ? principal.role
      : principal.userId === orderOwner.userId ? "owner"
      : principal.userId === grantee.userId && grant ? grant : null;
    if (!accessRole || principal.state !== "full") throw notFound("ORDER_NOT_FOUND");
    return {
      id: orderId, publicId: orderPublicId, reference: "RP-TEST", ownerPublicId: orderOwner.userPublicId, ownerUserId: orderOwner.userId,
      lockState: locked, statusKey: orderStage, origin: orderOrigin, accessRole, canWrite: locked === "none", locked: locked !== "none",
      readOnlyImported: locked === "imported_read_only",
    };
  };
  const write = async (principal: SessionPrincipal, id: number | string, options?: { tx?: Tx; forUpdate?: boolean }) => {
    if (options?.forUpdate && options.tx) await options.tx.select().from(lockRows).where(eq(lockRows.id, orderId)).for("update");
    const view = await read(principal, id);
    if (locked !== "none") throw new DomainError("LOCKED", "ORDER_LOCKED", "This order is locked.");
    if (view.accessRole === "viewer") throw new DomainError("FORBIDDEN", "GRANT_READ_ONLY", "This grant is read-only.");
    return view;
  };
  h.services.orders = {
    assertCanReadOrder: read, assertCanWriteOrder: write, assertCanReadOrderById: read, assertCanWriteOrderById: write,
    gates: {
      async assertCustomerMayWork({ action, statusKey }: { action: string; statusKey: string | null }) {
        gateActions.push({ action, statusKey });
        if (agreementRequired) throw new DomainError("CONFLICT", "AGREEMENT_REQUIRED", "Accept the order agreement.",
          { policyPublicId: userPublicId, signatureMode: "checkbox" });
        if (acceptanceRequired) throw new DomainError("CONFLICT", "ORDER_ACCEPTANCE_REQUIRED", "Accept the required order policy.");
      },
    },
    async getOrderRefByPublicId(id: string) {
      if (id !== orderPublicId) return null;
      return { id: orderId, publicId: id, name: "Synthetic order", reference: "RP-TEST", ownerUserId: orderOwner.userId, lockState: locked, statusKey: orderStage, workflowVersionId: 1 };
    },
    async getOrderRefById(id: number, tx?: Tx, options?: { forUpdate?: boolean }) {
      if (id !== orderId) return null;
      if (tx && options?.forUpdate && holdAtPurgeLock) locked = "legal_hold";
      return { id, publicId: orderPublicId, name: "Synthetic order", reference: "RP-TEST", ownerUserId: orderOwner.userId, lockState: locked, statusKey: orderStage, workflowVersionId: 1 };
    },
    async getFileUploadSlots(principal: SessionPrincipal, id: string) {
      await write(principal, id);
      return { statusKey: orderStage, slots: phaseLocked ? [] :
        [...(slotEnabled && principal.role === "customer" ? [voiceSlot] : []), ...extraSlots] };
    },
    async assertFileStatusWritable() {
      if (phaseLocked) throw new DomainError("FORBIDDEN", "PHASE_LOCKED", "This phase is locked.");
    },
    async isStatusPhaseLocked() { return phaseLocked; },
    async getFileSlotForCustody() { return slotEnabled ? voiceSlot : null; },
  } as unknown as TestHarness["services"]["orders"];
  h.services.identity = {
    async getUser(userId: number) { return userId === orderOwner.userId ?
      { id: userId, publicId: orderOwner.userPublicId, name: "Synthetic customer", customerRef: "SAMPLE", status: "active" } : null; },
    sessions: {
      async assertCurrent(principal: SessionPrincipal) {
        if (principal.sessionId === revokedSession) throw new DomainError("UNAUTHENTICATED", "SESSION_NOT_CURRENT", "Please sign in again.");
        return { pendingSteps: [], role: principal.role, stepUpAt: persistedAdminStepUp === undefined ? principal.stepUpAt : persistedAdminStepUp };
      },
    },
  } as unknown as TestHarness["services"]["identity"];
});

async function add(principal = owner, options = upload, filename = "synthetic.wav") {
  const plan = await files.beginUpload(principal, orderPublicId, options);
  const stage = await files.stageUpload(filename, Readable.from([exampleWav()]), plan.rules);
  return files.commitUpload(principal, plan, stage).finally(() => files.cleanUpload(stage));
}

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
  // Test harness deliberately leaves shared production middleware and its tests to HTTP Security.
  const errors: express.ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    if (error instanceof DomainError) {
      const status = error.code === "AUDIT_UNAVAILABLE" ? 503 : error.code === "NOT_FOUND" ? 404 : error.code === "CONFLICT" ? 409 : 400;
      res.status(status).json({ reason: error.reasonCode, details: error.details });
    } else res.status(500).json({ reason: "INTERNAL" });
  };
  return app.use(errors);
}

describe("private file admission and authorization", () => {
  it("enforces recording task capture, detected audio, duration and platform intersection", async () => {
    const root = await mkdtemp(join(tmpdir(), "rp-files-record-task-"));
    try {
      h.deps.storage = createObjectStorage({ config: { storageDir: root }, logger: h.deps.logger });
      h.deps.config = { ...h.deps.config, ffmpegPath: join(root, "missing-ffmpeg") };
      files = createFilesModule(h.deps);
      h.services.files = files;
      const slot: FileUploadSlot = {
        ...voiceSlot, task: { kind: "record", taskKey: voiceSlot.key }, capture: "record", maxMinutes: 1, allowedTypes: ["wav", "mp4"],
      };
      extraSlots = [slot];
      const options = { ...upload, slotKey: slot.key, statusKey: "intake" };
      await expect(files.beginUpload(owner, orderPublicId, options)).rejects.toMatchObject({ reasonCode: "UPLOAD_TASK_METHOD" });
      await expect(files.recordingPreflight(owner, orderPublicId, slot.key)).resolves.toMatchObject({
        enabled: true, conversionAvailable: false, acceptedTypes: ["wav", "mp4"], maxMinutes: 1,
      });
      const path = `/api/files/upload/${orderPublicId}?slotKey=${slot.key}&statusKey=intake&source=recording`;
      const video = await request(appFor(owner)).post(path).attach("files", exampleMp4("video"), "video.mp4").expect(200);
      expect(video.body.results[0]).toMatchObject({ outcome: "refused", reason: "UPLOAD_RECORDING_TYPE" });
      const tooLong = await request(appFor(owner)).post(path).attach("files", exampleWav(61 * 8000), "long.wav").expect(200);
      expect(tooLong.body.results[0]).toMatchObject({ outcome: "refused", reason: "AUDIO_DURATION_EXCEEDED" });
      const admissible = await request(appFor(owner)).post(path).attach("files", exampleWav(8000), "short.wav").expect(200);
      expect(admissible.body.results[0]).toMatchObject({ outcome: "completed", file: { durationSeconds: 1, conversionState: "converting" } });
      const admin = fakePrincipal({ role: "admin", stepUpAt: h.clock.now() });
      const { rules } = await files.adminOverview(admin);
      await files.setTypeRules(admin, { ...rules, extensions: ["mp4"] });
      await expect(files.recordingPreflight(owner, orderPublicId, slot.key)).resolves.toMatchObject({ acceptedTypes: ["mp4"] });
      await expect(files.countFilesInSlot(orderId, slot.key, undefined, { statusKey: "intake" })).resolves.toBe(1);
    } finally { await rm(root, { force: true, recursive: true }); }
  });

  it("opens authorised Word blobs and saves immutable, linked versions under the current owner, phase and agreement", async () => {
    const initial = await request(appFor(owner)).post(`/api/files/upload/${orderPublicId}`).attach("files", exampleDocx(), "sample.docx").expect(200);
    const source = initial.body.results[0].file.publicId as string;
    const locator = { orderPublicId, filePublicId: source };
    const path = `/api/files/orders/${orderPublicId}/${source}/document`;
    await request(appFor(stranger)).get(path).expect(404);
    const blob = await request(appFor(owner)).get(path).expect(200).expect("Cache-Control", "no-store");
    expect(blob.headers["content-disposition"]).toContain("attachment;");
    expect(Number(blob.headers["content-length"])).toBe(exampleDocx().length);
    grant = "contributor";
    await expect(files.documentStatus(grantee, locator)).resolves.toMatchObject({ canEdit: false });
    agreementRequired = true;
    await expect(files.documentStatus(owner, locator)).resolves.toMatchObject({
      canEdit: false, agreementPolicyPublicId: userPublicId, agreementSignatureMode: "checkbox",
    });
    await request(appFor(owner)).post(path).attach("files", exampleDocx("Refused"), "edited.docx").expect(409);
    agreementRequired = false;
    await request(appFor(owner)).post(path).attach("files", exampleWav(), "misleading.docx").expect(400);
    await request(appFor(owner)).post(path).field("transcript", "not a document field").attach("files", exampleDocx(), "edited.docx").expect(400);
    const result = await request(appFor(owner)).post(path).attach("files", exampleDocx("Edited text"), "edited.docx").expect(200);
    expect(result.body).toMatchObject({ version: 2, derivedFromFileId: source, extension: "docx", visibility: "customer_visible" });
    // Increment 21 (R21): a customer sees only the customer version; staff still see the whole chain.
    const versions = await files.listDocumentVersions(owner, { orderPublicId, filePublicId: result.body.publicId });
    expect(versions.map((version) => version.publicId)).toEqual([result.body.publicId]);
    await expect(files.listDocumentVersions(owner, locator)).rejects.toMatchObject({ reasonCode: "FILE_NOT_FOUND" });
    const staffVersions = await files.listDocumentVersions(staff, { orderPublicId, filePublicId: result.body.publicId });
    expect(staffVersions).toEqual(expect.arrayContaining([
      expect.objectContaining({ publicId: source, supersededAt: expect.any(Date) }),
      expect.objectContaining({ publicId: result.body.publicId, derivedFromFileId: source, supersededAt: null }),
    ]));
    await expect(files.openDocumentForEditing(owner, locator)).rejects.toMatchObject({ reasonCode: "FILE_NOT_FOUND" });
    const original = await files.openDocumentForEditing(staff, locator);
    expect(await buffer(original.stream)).toEqual(exampleDocx());
    await request(appFor(owner)).post(path).attach("files", exampleDocx(), "stale.docx").expect(404);
    expect(h.audit.named("file.edited_version_created")).toHaveLength(1);
    expect(gateActions).toContainEqual({ action: "edit_document", statusKey: "intake" });
  });

  it("keeps a staff task source current when the customer creates a Word response", async () => {
    const task = "review_document";
    const reply = `${task}_reply`;
    extraSlots = [
      { key: task, kind: "document", label: "Source", maxCount: 1, allowedTypes: ["docx"], task: { kind: "document_source", taskKey: task } },
      { key: reply, kind: "document", label: "Reply", maxCount: 5, allowedTypes: ["docx"], acceptsUpload: false, acceptsEdit: true,
        sourceSlotKey: task, task: { kind: "document_reply", taskKey: task } },
    ];
    const initial = await request(appFor(staff)).post(`/api/files/upload/${orderPublicId}?category=deliverable&slotKey=${task}&statusKey=intake`)
      .attach("files", exampleDocx(), "source.docx").expect(200);
    const id = initial.body.results[0].file.publicId as string;
    const plan = await files.beginEditedVersion(owner, { orderPublicId, filePublicId: id, taskKey: task });
    const staged = await files.stageUpload("reply.docx", Readable.from([exampleDocx("Reply")]), plan.rules);
    agreementRequired = true;
    await expect(files.saveEditedVersion(owner, plan, staged)).rejects.toMatchObject({ reasonCode: "AGREEMENT_REQUIRED" });
    agreementRequired = false;
    const saved = await files.saveEditedVersion(owner, plan, staged).finally(() => files.cleanUpload(staged));
    expect(saved).toMatchObject({ category: "supporting", slotKey: reply, version: 1, derivedFromFileId: id });
    await expect(files.assertCanReadFile(owner, id)).resolves.toMatchObject({ supersededAt: null });
    await expect(files.listDocumentVersions(owner, { orderPublicId, filePublicId: id, taskKey: task })).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ publicId: saved.publicId, derivedFromFileId: id })]));
    await expect(files.beginEditedVersion(owner, { orderPublicId, filePublicId: id, taskKey: task })).rejects.toMatchObject({ reasonCode: "DOCUMENT_REPLY_EXISTS" });
    await expect(files.countFilesInSlot(orderId, reply, undefined, { statusKey: "intake" })).resolves.toBe(1);
  });

  it("enforces scope, actor, classified slot kind, capacity and phase policy before and after staging", async () => {
    slotEnabled = true;
    const slot = { ...upload, statusKey: "intake", slotKey: "voice_evidence" } as const;
    await expect(files.beginUpload(stranger, orderPublicId, slot)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(files.beginUpload(staff, orderPublicId, slot)).rejects.toMatchObject({ reasonCode: "UPLOAD_SLOT_UNAVAILABLE" });
    await expect(files.beginUpload(owner, orderPublicId, { ...slot, statusKey: "different" }))
      .rejects.toMatchObject({ reasonCode: "UPLOAD_SLOT_STATUS_CHANGED" });
    const plan = await files.beginUpload(owner, orderPublicId, slot);
    await expect(files.stageUpload("not-audio.pdf", Readable.from([examplePdf()]), plan.rules)).rejects.toMatchObject({ reasonCode: "FILE_TYPE_DISABLED" });
    const staged = await files.stageUpload("slot.wav", Readable.from([exampleWav()]), plan.rules);
    phaseLocked = true;
    await expect(files.commitUpload(owner, plan, staged)).rejects.toMatchObject({ reasonCode: "PHASE_LOCKED" });
    phaseLocked = false;
    const original = await files.commitUpload(owner, plan, staged);
    expect(original).toMatchObject({ slotKey: "voice_evidence", statusKey: "intake", conversionState: "converting" });
    expect(h.jobs.enqueued).toContainEqual(expect.objectContaining({ type: "files.audio_conversion", payload: { filePublicId: original.publicId } }));
    await expect(files.countFilesInSlot(orderId, "voice_evidence", undefined, { statusKey: "intake" })).resolves.toBe(1);
    await expect(files.countFilesInSlot(orderId, "voice_evidence", undefined, { statusKey: "new_status" })).resolves.toBe(0);
    await expect(add(owner, slot)).rejects.toMatchObject({ reasonCode: "UPLOAD_SLOT_FULL" });
    const replacement = await add(owner, { ...slot, versionOf: original.publicId });
    expect(replacement).toMatchObject({ version: 2, slotKey: slot.slotKey });
    await expect(files.countFilesInSlot(orderId, "voice_evidence")).resolves.toBe(1);
    await files.remove(staff, replacement.publicId);
    const other = await add(owner, slot);
    await expect(files.restore(staff, replacement.publicId)).rejects.toMatchObject({ reasonCode: "UPLOAD_SLOT_FULL" });
    await files.remove(staff, other.publicId);
    await expect(files.restore(staff, replacement.publicId)).resolves.toMatchObject({ deletedAt: null });
  });

  it("lists only bounded current, customer-visible metadata for a scoped API key", async () => {
    let provider!: PublicApiProviders["orderFiles"];
    Object.assign(h.services, { publicApi: { registerProvider: (name: string, registered: typeof provider) => {
      expect(name).toBe("orderFiles");
      provider = registered;
    } } });
    files.init?.();
    expect(h.services.trash.participants().map((participant) => participant.module)).toEqual(["files"]);
    const v1 = await add(owner);
    const v2 = await add(owner, { ...upload, versionOf: v1.publicId });
    const active = await add(owner);
    await add(staff, { ...upload, visibility: "staff_only" });
    const removed = await add(owner);
    await files.remove(staff, removed.publicId);
    const caller: ApiCaller = { kind: "api_key", keyPublicId: orderPublicId, scopes: ["files:read"], requestId: orderPublicId, replay: false };
    const query = { limit: 1, cursor: null, filter: {} };
    await expect(provider.list(orderPublicId, query, { ...caller, scopes: ["orders:read"] })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(provider.list(v1.publicId, query, caller)).resolves.toBeNull();
    const first = await provider.list(orderPublicId, query, caller);
    expect(first!.nextCursor).not.toBeNull();
    const second = await provider.list(orderPublicId, { ...query, cursor: first!.nextCursor }, caller);
    expect([first!.items[0]!.id, second!.items[0]!.id].sort()).toEqual([v2.publicId, active.publicId].sort());
    expect(second!.nextCursor).toBeNull();
    expect(Object.keys(first!.items[0]!).sort()).toEqual(["category", "contentType", "createdAt", "displayName", "id", "orderId", "size", "version"]);
    orderOwner = stranger;
    await expect(provider.list(orderPublicId, query, caller)).resolves.toEqual({ items: [], nextCursor: null });
  });

  it("keeps the original, adds one verified derivative, and applies custody changes to both", async () => {
    const root = await mkdtemp(join(tmpdir(), "rp-files-audio-"));
    try {
      h.deps.storage = createObjectStorage({ config: { storageDir: root }, logger: h.deps.logger });
      files = createFilesModule(h.deps);
      h.services.files = files;
      const rules = { enabled: true, maxMinutes: 1, bitrateKbps: 48, keepOriginal: true } as const;
      await expect(files.setAudioRules(staff, rules)).rejects.toMatchObject({ code: "FORBIDDEN" });
      const admin = fakePrincipal({ role: "admin", stepUpAt: h.clock.now() });
      await expect(files.setAudioRules(admin, rules)).resolves.toEqual(rules);
      expect(h.audit.named("file.audio.rules.changed")).toHaveLength(1);
      slotEnabled = true;
      const stageOrderFile = vi.fn(async (publicId: string, tx: Tx, scope: { orderPublicId: string }) => {
        expect(scope).toEqual({ orderPublicId });
        await expect(files.getOrderFileCopySource(publicId, tx)).resolves.toMatchObject({
          filePublicId: publicId, orderName: "Synthetic order", orderPublicId, statusKey: "intake", slotKey: "voice_evidence", createdAt: expect.any(Date),
        });
      });
      h.services.storageConnections = { stageOrderFile } as unknown as TestHarness["services"]["storageConnections"];
      const result = await request(appFor(owner)).post(`/api/files/upload/${orderPublicId}?statusKey=intake&slotKey=voice_evidence&source=recording`)
        .field("transcript", "Synthetic audio transcript").attach("files", exampleWav(8000), "source.wav").expect(200);
      const id = result.body.results[0].file.publicId as string;
      expect(stageOrderFile).toHaveBeenCalledExactlyOnceWith(id, expect.anything(), { orderPublicId });
      await t.db.transaction(async (tx) => {
        await expect(files.listOrderFileCopyCandidates(orderPublicId, tx, id)).resolves.toEqual([id]);
        await expect(files.listOrderFileCopyCandidates(orderPublicId, tx)).resolves.toEqual([id]);
      });
      expect(gateActions).toEqual([{ action: "record", statusKey: "intake" }, { action: "record", statusKey: "intake" }]);
      expect(h.audit.named("file.uploaded")).toContainEqual(expect.objectContaining({
        orderPublicId, attributes: expect.objectContaining({ file_source: "recording", file_visibility: "customer_visible" }),
      }));
      expect(result.body.results[0]).toMatchObject({ outcome: "completed", file: { conversionState: "converting" } });
      await expect(files.readTranscript(stranger, id)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(files.readTranscript(owner, id)).resolves.toEqual({ transcript: "Synthetic audio transcript" });
      expect((await t.db.select().from(orderFiles))[0]?.transcriptEnc).not.toContain("Synthetic audio transcript");
      const queued = h.jobs.enqueued.find((entry) => entry.type === "files.audio_conversion")!;
      const execute = h.jobs.handlers.get(queued.type)!;
      const claim = {
        jobId: queued.jobId, correlationId: queued.jobId, payload: queued.payload as never,
        type: queued.type, attempt: 1, fencingToken: 1, signal: new AbortController().signal,
      };
      let fence = 0;
      await expect(execute({ ...claim, assertStillOwned: async () => {
        if (++fence === 3) throw new Error("synthetic lease loss before publication");
      } })).rejects.toThrow("synthetic lease loss");
      expect((await files.list(owner, orderPublicId, {})).items).toHaveLength(1);
      const originalRecord = h.audit.record.bind(h.audit);
      const record = vi.spyOn(h.audit, "record").mockImplementation(async (event, tx) => {
        if (event.eventName === "file.audio.conversion" && event.outcome === "completed") throw new Error("synthetic audit interruption");
        return originalRecord(event, tx);
      });
      try {
        await expect(execute({ ...claim, assertStillOwned: async () => {} })).rejects.toThrow("synthetic audit interruption");
      } finally { record.mockRestore(); }
      expect((await files.list(owner, orderPublicId, {})).items).toHaveLength(1);
      phaseLocked = true;
      await expect(h.jobs.runAll("files.audio_conversion")).resolves.toEqual([{ outcome: "completed", safeCounts: { converted: 1 } }]);
      phaseLocked = false;
      await expect(execute({ ...claim, assertStillOwned: async () => {} })).resolves.toEqual({ outcome: "completed" });
      const found = await files.list(owner, orderPublicId, {});
      const derived = found.items.find((item) => item.derivedFromPublicId === id)!;
      expect(derived).toMatchObject({ contentType: "audio/webm", extension: "webm", slotKey: "voice_evidence" });
      await expect(files.listDeliverableFiles(owner, { orderPublicId })).resolves.toMatchObject({
        items: [expect.objectContaining({ publicId: derived.publicId })],
      });
      expect(stageOrderFile.mock.calls.map(([publicId]) => publicId).filter((publicId) => publicId === derived.publicId)).toHaveLength(1);
      expect(stageOrderFile.mock.calls.map(([publicId]) => publicId).filter((publicId) => publicId === id)).toHaveLength(1);
      expect(found.items.find((item) => item.publicId === id)).toMatchObject({ extension: "wav", conversionState: "converted" });
      await expect(files.list(owner, orderPublicId, { preferConvertedAudio: true })).resolves.toMatchObject({ items: [expect.objectContaining({ publicId: derived.publicId })] });
      await t.db.transaction(async (tx) => {
        await expect(files.listOrderFileCopyCandidates(orderPublicId, tx, id)).resolves.toEqual([id, derived.publicId]);
        await expect(files.listOrderFileCopyCandidates(orderPublicId, tx)).resolves.toEqual([id, derived.publicId].sort());
        await expect(files.listOrderFileCopyMetadata(orderPublicId, [id, derived.publicId], tx)).resolves.toEqual(
          expect.arrayContaining([
            expect.objectContaining({ filePublicId: id, displayName: expect.stringContaining("(unconverted)") }),
            expect.objectContaining({ filePublicId: derived.publicId, displayName: expect.stringContaining("(WebM)") }),
          ]),
        );
        await tx.update(orderFiles).set({ deletedAt: h.clock.now() }).where(eq(orderFiles.publicId, derived.publicId));
        await expect(files.listOrderFileCopyCandidates(orderPublicId, tx, id)).resolves.toEqual([id]);
        await tx.update(orderFiles).set({ deletedAt: null }).where(eq(orderFiles.publicId, derived.publicId));
      });
      await expect(files.countFilesInSlot(orderId, "voice_evidence")).resolves.toBe(1);
      await expect(files.remove(staff, derived.publicId)).rejects.toMatchObject({ reasonCode: "AUDIO_DERIVATIVE_READ_ONLY" });
      await files.setVisibility(staff, id, "staff_only");
      await expect(files.assertCanReadFile(owner, derived.publicId)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(files.readTranscript(owner, id)).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(h.audit.named("file.audio.conversion").map((event) => event.outcome)).toEqual(["attempted", "attempted", "attempted", "completed"]);
      expect(h.audit.named("file.audio.conversion").at(-1)).toMatchObject({
        orderPublicId, attributes: { file_visibility: "customer_visible" },
      });
    } finally { await rm(root, { force: true, recursive: true }); }
  });

  it("keeps the original available when the configured FFmpeg executable does not exist", async () => {
    const root = await mkdtemp(join(tmpdir(), "rp-files-no-audio-"));
    try {
      h.deps.storage = createObjectStorage({ config: { storageDir: root }, logger: h.deps.logger });
      h.deps.config = { ...h.deps.config, ffmpegPath: join(root, "missing-ffmpeg") };
      files = createFilesModule(h.deps);
      const admin = fakePrincipal({ role: "admin", stepUpAt: h.clock.now() });
      await files.setAudioRules(admin, { enabled: true, maxMinutes: 1, bitrateKbps: 48, keepOriginal: true });
      const stageOrderFile = vi.fn();
      h.services.storageConnections = { stageOrderFile } as unknown as TestHarness["services"]["storageConnections"];
      expect(await files.health?.()).toContainEqual(expect.objectContaining({ component: "files.audio", state: "degraded" }));
      const original = await add(owner);
      expect(stageOrderFile).toHaveBeenCalledExactlyOnceWith(original.publicId, expect.anything(), { orderPublicId });
      await expect(h.jobs.runAll("files.audio_conversion")).resolves.toEqual([
        { outcome: "failed", reasonCode: "AUDIO_CONVERSION_UNAVAILABLE", retryable: false },
      ]);
      const list = await files.list(owner, orderPublicId, {});
      expect(list.items).toHaveLength(1);
      expect(list.items[0]).toMatchObject({ publicId: original.publicId, conversionState: "failed", conversionReason: "AUDIO_CONVERSION_UNAVAILABLE" });
      // Terminal failure reoffers the original through the same idempotent storage hook.
      expect(stageOrderFile).toHaveBeenCalledTimes(2);
      expect(stageOrderFile).toHaveBeenLastCalledWith(original.publicId, expect.anything(), { orderPublicId });
      await t.db.transaction(async (tx) => {
        await expect(files.getOrderFileCopySource(original.publicId, tx)).resolves.toMatchObject({ displayName: expect.stringContaining("(unconverted)") });
        await expect(files.listOrderFileCopyCandidates(orderPublicId, tx)).resolves.toEqual([original.publicId]);
      });
      const { ticket } = await files.issueDownloadTicket(owner, original.publicId);
      const download = await files.redeemDownloadTicket(owner, ticket);
      expect(await buffer(download.stream)).toEqual(exampleWav());
    } finally { await rm(root, { force: true, recursive: true }); }
  });
  it("admits only current customer-visible file versions to automation copy batches", async () => {
    await files.setAudioRules(fakePrincipal({ role: "admin", stepUpAt: h.clock.now() }),
      { enabled: false, maxMinutes: 30, bitrateKbps: 128, keepOriginal: true });
    const first = await add();
    const latest = await add(owner, { ...upload, versionOf: first.publicId });
    const privateFile = await add(staff, { ...upload, visibility: "staff_only" });
    expect(latest).toMatchObject({ conversionState: "failed", conversionReason: "AUDIO_CONVERSION_DISABLED" });
    expect(h.audit.named("file.uploaded").map((event) => sanitiseAttribute("file_visibility", event.attributes?.file_visibility)))
      .toEqual(["customer_visible", "customer_visible", "staff_only"]);
    await expect(files.getUploadAutomationContext(privateFile.publicId, t.db)).resolves.toBeNull();
    await expect(files.getUploadAutomationContext(first.publicId, t.db)).resolves.toBeNull();
    await expect(files.getUploadAutomationContext(latest.publicId, t.db)).resolves.toMatchObject({ orderPublicId, category: "supporting" });
    await t.db.transaction(async (tx) => {
      await expect(files.listOrderFileCopyCandidates(orderPublicId, tx)).resolves.toEqual([latest.publicId]);
      await expect(files.listOrderFileCopyCandidates(orderPublicId, tx, latest.publicId)).resolves.toEqual([latest.publicId]);
      await expect(files.listOrderFileCopyCandidates(orderPublicId, tx, first.publicId)).resolves.toBeNull();
      await expect(files.listOrderFileCopyCandidates(orderPublicId, tx, privateFile.publicId)).resolves.toBeNull();
      for (const reason of ["AUDIO_SOURCE_INTEGRITY", "FILE_BYTES_UNAVAILABLE"]) {
        await tx.update(orderFiles).set({ conversionReason: reason }).where(eq(orderFiles.publicId, latest.publicId));
        await expect(files.listOrderFileCopyCandidates(orderPublicId, tx)).resolves.toEqual([]);
        await expect(files.listOrderFileCopyCandidates(orderPublicId, tx, latest.publicId)).resolves.toBeNull();
      }
    });
  });

  it("lists current sync sources before any copy exists, without exposing private storage metadata", async () => {
    const first = await add(owner, upload, "superseded.wav");
    const current = await add(owner, { ...upload, versionOf: first.publicId }, "current.wav");
    const privateFile = await add(staff, { ...upload, visibility: "staff_only" }, "staff.wav");
    const deleted = await add(owner, upload, "deleted.wav");
    const purged = await add(owner, upload, "purged.wav");
    await t.db.update(orderFiles).set({ deletedAt: h.clock.now() }).where(eq(orderFiles.publicId, deleted.publicId));
    await t.db.update(orderFiles).set({ purgedAt: h.clock.now() }).where(eq(orderFiles.publicId, purged.publicId));
    await t.db.update(orderFiles).set({ conversionState: "failed", conversionReason: "AUDIO_SOURCE_INTEGRITY" })
      .where(eq(orderFiles.publicId, privateFile.publicId));

    await t.db.transaction(async (tx) => {
      const visible = (filePublicId: string, displayName: string, conversionState: string, sourceAvailable: boolean) => ({
        filePublicId, displayName, contentType: "audio/wav", statusKey: "intake", slotKey: null, stageKey: null,
        conversionState, sourceAvailable, createdAt: expect.any(Date),
      });
      // Same createdAt: database ID breaks ties newest first. Exact keys rule out storage keys and hashes.
      await expect(files.listOrderFilesForSync!(orderPublicId, tx)).resolves.toEqual([
        visible(privateFile.publicId, "staff (unconverted).wav", "failed", false),
        visible(current.publicId, "current (unconverted).wav", "converting", true),
      ]);
      locked = "legal_hold";
      await expect(files.listOrderFilesForSync!(orderPublicId, tx)).resolves.toEqual([
        visible(privateFile.publicId, "staff (unconverted).wav", "failed", false),
        visible(current.publicId, "current (unconverted).wav", "converting", false),
      ]);
      orderOwner = stranger;
      await expect(files.listOrderFilesForSync!(orderPublicId, tx)).resolves.toEqual([]);
      await expect(files.listOrderFilesForSync!(userPublicId, tx)).resolves.toEqual([]);
    });
  });

  it("stages cloud copy work in the active upload transaction and rolls back admission if staging fails", async () => {
    const stageOrderFile = vi.fn(async (publicId: string, tx: Tx) => {
      expect((await tx.select().from(orderFiles)).some((candidate) => candidate.publicId === publicId)).toBe(true);
      throw new Error("synthetic outbox failure");
    });
    h.services.storageConnections = { stageOrderFile } as unknown as TestHarness["services"]["storageConnections"];
    const plan = await files.beginUpload(owner, orderPublicId, upload);
    const staged = await files.stageUpload("synthetic.pdf", Readable.from([examplePdf()]), plan.rules);
    await expect(files.commitUpload(owner, plan, staged).finally(() => files.cleanUpload(staged))).rejects.toThrow("synthetic outbox failure");
    expect(stageOrderFile).toHaveBeenCalledOnce();
    expect(await t.db.select().from(orderFiles)).toEqual([]);
    expect(h.storage.objects.size).toBe(0);
  });

  it("stages a clean scanned document with its order and original status, and reports bounded metadata", async () => {
    const scan = vi.fn(async ({ stream }: { stream: Readable }) => {
      await buffer(stream);
      return "clean" as const;
    });
    files = createFilesModule(h.deps, { scanner: { scan, health: async () => "ok" } });
    const stageOrderFile = vi.fn(async (publicId: string, tx: Tx, scope: { orderPublicId: string }) => {
      expect(scan).toHaveBeenCalledOnce();
      expect(scope).toEqual({ orderPublicId });
      await expect(files.getOrderFileCopySource(publicId, tx)).resolves.toMatchObject({
        orderPublicId, orderName: "Synthetic order", filePublicId: publicId, displayName: "clean.pdf", statusKey: "intake", slotKey: null,
      });
    });
    h.services.storageConnections = { stageOrderFile } as unknown as TestHarness["services"]["storageConnections"];
    const plan = await files.beginUpload(owner, orderPublicId, upload);
    const staged = await files.stageUpload("clean.pdf", Readable.from([examplePdf()]), plan.rules);
    const accepted = await files.commitUpload(owner, plan, staged);
    expect(stageOrderFile).toHaveBeenCalledExactlyOnceWith(accepted.publicId, expect.anything(), { orderPublicId });
    orderStage = "production";
    await t.db.transaction(async (tx) => {
      await expect(files.listOrderFileCopyMetadata(orderPublicId, [accepted.publicId], tx)).resolves.toEqual([{
        filePublicId: accepted.publicId, displayName: "clean.pdf", statusKey: "intake", slotKey: null, stageKey: null, sourceAvailable: true,
      }]);
      await expect(files.listOrderFileCopyMetadata(userPublicId, [accepted.publicId], tx)).resolves.toEqual([]);
    });
    await files.remove(staff, accepted.publicId);
    await t.db.transaction(async (tx) => {
      await expect(files.listOrderFileCopyMetadata(orderPublicId, [accepted.publicId], tx)).resolves.toEqual([
        expect.objectContaining({ sourceAvailable: false }),
      ]);
    });
  });

  it("refuses customer upload before staging and rechecks acceptance after bytes have been staged", async () => {
    acceptanceRequired = true;
    await expect(files.list(owner, orderPublicId, {})).resolves.toMatchObject({ canUpload: false, items: [], audio: null });
    await expect(files.beginUpload(owner, orderPublicId, upload)).rejects.toMatchObject({ code: "CONFLICT", reasonCode: "ORDER_ACCEPTANCE_REQUIRED" });
    expect(h.storage.objects.size).toBe(0);
    acceptanceRequired = false;
    const plan = await files.beginUpload(owner, orderPublicId, upload);
    const staged = await files.stageUpload("clean.pdf", Readable.from([examplePdf()]), plan.rules);
    acceptanceRequired = true;
    try {
      await expect(files.commitUpload(owner, plan, staged)).rejects.toMatchObject({ code: "CONFLICT", reasonCode: "ORDER_ACCEPTANCE_REQUIRED" });
    } finally { await files.cleanUpload(staged); }
    expect(await t.db.select().from(orderFiles)).toEqual([]);
    expect(h.storage.objects.size).toBe(0);
    await expect(add(staff)).resolves.toMatchObject({ orderPublicId });
    expect(gateActions).toEqual(Array.from({ length: 4 }, () => ({ action: "upload", statusKey: null })));
  });

  it("binds owner and current order stage before and after a streamed upload", async () => {
    await expect(files.beginUpload(stranger, orderPublicId, upload)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const remediation = { ...owner, state: "remediation" as const };
    await expect(files.beginUpload(remediation, orderPublicId, upload)).rejects.toMatchObject({ code: "REMEDIATION_REQUIRED" });
    grant = "viewer";
    await expect(files.beginUpload(grantee, orderPublicId, upload)).rejects.toMatchObject({ reasonCode: "GRANT_READ_ONLY" });
    await expect(files.beginUpload(owner, orderPublicId, { ...upload, visibility: "staff_only" })).rejects.toMatchObject({ reasonCode: "FILE_STAFF_ONLY" });
    grant = "contributor";
    const plan = await files.beginUpload(grantee, orderPublicId, upload);
    const staged = await files.stageUpload("synthetic.wav", Readable.from([exampleWav()]), plan.rules);
    locked = "legal_hold";
    await expect(files.commitUpload(grantee, plan, staged)).rejects.toMatchObject({ code: "LOCKED" });
    locked = "none";
    orderStage = "concierge";
    await expect(files.commitUpload(grantee, plan, staged)).rejects.toMatchObject({ reasonCode: "ORDER_ACCESS_CHANGED" });
    orderStage = "intake";
    grant = false;
    await expect(files.commitUpload(grantee, plan, staged)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await t.db.select().from(orderFiles)).toEqual([]);
    await files.cleanUpload(staged);
    expect(h.storage.objects.size).toBe(0);
  });

  it("rejects empty, extension/magic mismatch, and disallowed types without retaining staged bytes", async () => {
    const plan = await files.beginUpload(owner, orderPublicId, upload);
    await expect(files.stageUpload("fake.pdf", Readable.from([exampleWav()]), plan.rules)).rejects.toMatchObject({ reasonCode: "FILE_TYPE_MISMATCH" });
    await expect(files.stageUpload("empty.wav", Readable.from([]), plan.rules)).rejects.toMatchObject({ reasonCode: "INVALID_FILE_SIZE" });
    await expect(files.stageUpload("unsafe.svg", Readable.from([Buffer.from("<svg/>")]), plan.rules)).rejects.toMatchObject({ reasonCode: "FILE_TYPE_DISABLED" });
    expect(h.storage.objects.size).toBe(0);
  });

  it("records version chains, honors visibility, and makes remove/restore transactions audit-dependent", async () => {
    const first = await add();
    const next = await add(owner, { ...upload, versionOf: first.publicId });
    expect(next.logicalPublicId).toBe(first.publicId);
    expect(next.version).toBe(2);
    expect((await files.list(owner, orderPublicId, {})).items.map((row) => row.publicId)).toEqual([next.publicId]);
    // Increment 21 (R21): includeVersions gives a customer only the customer version; staff page through the chain.
    expect((await files.list(owner, orderPublicId, { includeVersions: true })).items.map((row) => row.publicId)).toEqual([next.publicId]);
    const page = await files.list(staff, orderPublicId, { includeVersions: true, limit: 1 });
    expect(page.nextCursor).toBeTruthy();
    expect((await files.list(staff, orderPublicId, { includeVersions: true, limit: 1, cursor: page.nextCursor! })).items.length).toBe(1);
    await expect(add(owner, { ...upload, versionOf: first.publicId })).rejects.toMatchObject({ reasonCode: "FILE_NOT_FOUND" });
    await expect(add(staff, { ...upload, versionOf: first.publicId })).rejects.toMatchObject({ reasonCode: "FILE_VERSION_CHANGED" });
    await files.setVisibility(staff, next.publicId, "staff_only");
    await expect(files.assertCanReadFile(owner, next.publicId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(files.remove(owner, first.publicId)).rejects.toMatchObject({ code: "FORBIDDEN" });
    h.audit.failRecords = true;
    await expect(files.remove(staff, next.publicId)).rejects.toMatchObject({ code: "AUDIT_UNAVAILABLE" });
    await expect(files.assertCanReadFile(staff, next.publicId)).resolves.toMatchObject({ deletedAt: null });
    h.audit.failRecords = false;
    await files.remove(staff, next.publicId);
    await expect(files.assertCanReadFile(staff, next.publicId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await files.restore(staff, next.publicId);
    await expect(files.assertCanReadFile(staff, next.publicId)).resolves.toMatchObject({ deletedAt: null });
    expect(h.audit.recordedInTx.every(Boolean)).toBe(true);
  });

  it("records object-level write denials after rollback and precise visibility/removal outcomes (review F-1, F-2)", async () => {
    const file = await add();
    await files.setVisibility(staff, file.publicId, "staff_only");
    const changed = h.audit.named("file.visibility.changed");
    expect(changed.map((e) => [e.outcome, e.attributes])).toEqual([["completed", { from_visibility: "customer_visible", to_visibility: "staff_only" }]]);

    await files.remove(staff, file.publicId);
    await files.remove(staff, file.publicId);
    expect(h.audit.named("file.removed").map((e) => [e.outcome, e.reasonCode])).toEqual([["completed", undefined], ["refused", "ALREADY_REMOVED"]]);
    await files.restore(staff, file.publicId);
    expect(h.audit.recordedInTx.every(Boolean)).toBe(true);

    h.audit.recordedInTx = [];
    locked = "legal_hold";
    await expect(files.setVisibility(staff, file.publicId, "customer_visible")).rejects.toMatchObject({ code: "LOCKED" });
    locked = "none";
    orderOwner = grantee; // the file's recorded owner no longer matches the order: object-level refusal inside the tx
    await expect(files.remove(staff, file.publicId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const denied = h.audit.named("file.access.denied");
    expect(denied.map((e) => [e.category, e.outcome, e.action, e.reasonCode, e.resource])).toEqual([
      ["security", "denied", "update", "ORDER_LOCKED", { type: "file", publicId: file.publicId }],
      ["security", "denied", "delete", "FILE_NOT_FOUND", { type: "file", publicId: file.publicId }],
    ]);
    expect(h.audit.recordedInTx).toEqual([false, false]); // durable, after rollback, never on the held transaction
    expect(h.audit.named("file.visibility.changed")).toHaveLength(1);

    h.audit.failRecords = true; // the refusal itself never depends on the denial record
    await expect(files.remove(staff, file.publicId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    h.audit.failRecords = false;
  });

  it("refuses commit without durable audit and requires fresh step-up for type rules", async () => {
    const plan = await files.beginUpload(owner, orderPublicId, upload);
    const staged = await files.stageUpload("synthetic.wav", Readable.from([exampleWav()]), plan.rules);
    h.audit.failRecords = true;
    await expect(files.commitUpload(owner, plan, staged)).rejects.toMatchObject({ code: "AUDIT_UNAVAILABLE" });
    expect(await t.db.select().from(orderFiles)).toHaveLength(0);
    expect([...h.storage.objects.keys()].every((key) => key.startsWith("staging/"))).toBe(true);
    const admin = fakePrincipal({ role: "admin" });
    await expect(files.setTypeRules(admin, plan.rules)).rejects.toMatchObject({ code: "STEP_UP_REQUIRED" });
    h.audit.failRecords = false;
    await files.setTypeRules({ ...admin, stepUpAt: h.clock.now() }, { ...plan.rules, extensions: ["pdf"] });
    await expect(add()).rejects.toMatchObject({ reasonCode: "FILE_TYPE_DISABLED" });
    expect((await files.adminOverview(admin)).antivirus).toBe("not_configured");
  });

  it("refuses staged objects if the authenticated session was revoked during upload", async () => {
    const plan = await files.beginUpload(owner, orderPublicId, upload);
    const staged = await files.stageUpload("synthetic.wav", Readable.from([exampleWav()]), plan.rules);
    revokedSession = owner.sessionId;
    await expect(files.commitUpload(owner, plan, staged)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect(await t.db.select().from(orderFiles)).toHaveLength(0);
    await files.cleanUpload(staged);
  });

  it("rejects rule changes after session revocation or loss of persisted step-up", async () => {
    const admin = fakePrincipal({ role: "admin", stepUpAt: h.clock.now() });
    const { rules } = await files.adminOverview(admin);
    revokedSession = admin.sessionId;
    await expect(files.setTypeRules(admin, { ...rules, extensions: ["pdf"] })).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    revokedSession = null;
    persistedAdminStepUp = null;
    await expect(files.setTypeRules(admin, { ...rules, extensions: ["pdf"] })).rejects.toMatchObject({ code: "STEP_UP_REQUIRED" });
    expect((await files.adminOverview(admin)).rules).toEqual(rules);
    expect(h.audit.named("file.rules.changed")).toEqual([]);
  });

  it("requires a configured scan to consume all bytes and fails closed on incomplete scanning", async () => {
    const integrated = createFilesModule(h.deps, { scanner: {
      async health() { return "ok"; },
      async scan() { return "clean"; },
    } });
    const plan = await files.beginUpload(owner, orderPublicId, upload);
    await expect(integrated.stageUpload("synthetic.wav", Readable.from([exampleWav()]), plan.rules))
      .rejects.toMatchObject({ reasonCode: "FILE_SCANNER_UNAVAILABLE" });
    expect(h.storage.objects.size).toBe(0);
    expect(await integrated.health?.()).toEqual(expect.arrayContaining([expect.objectContaining({ component: "files.antivirus", state: "ok" })]));
  });
});

describe("retention custody", () => {
  it("rechecks holds under lock and refuses to unlink without durable intent", async () => {
    const file = await add();
    await files.remove(staff, file.publicId);
    h.clock.advance(31 * 86_400_000);
    const run = async () => {
      await h.jobs.enqueue("files.retention", {});
      return h.jobs.runAll("files.retention");
    };
    holdAtPurgeLock = true;
    await expect(run()).resolves.toMatchObject([{ safeCounts: { purged: 0 } }]);
    expect(h.storage.objects.size).toBe(1);
    expect(h.audit.named("file.retention.purged").map(({ outcome }) => outcome)).toEqual(["attempted"]);
    holdAtPurgeLock = false;
    locked = "none";
    h.audit.failRecords = true;
    await expect(run()).rejects.toMatchObject({ code: "AUDIT_UNAVAILABLE" });
    expect(h.storage.objects.size).toBe(1);
    h.audit.failRecords = false;
    const originalRecord = h.audit.record.bind(h.audit);
    const record = vi.spyOn(h.audit, "record").mockImplementation(async (event, tx) => {
      if (event.outcome === "completed") {
        throw new DomainError("AUDIT_UNAVAILABLE", "AUDIT_UNAVAILABLE", "Audit is temporarily unavailable.");
      }
      await originalRecord(event, tx);
    });
    await expect(run()).rejects.toMatchObject({ code: "AUDIT_UNAVAILABLE" });
    expect(h.storage.objects.size).toBe(1);
    record.mockRestore();
    await expect(run()).resolves.toMatchObject([{ safeCounts: { purged: 1 } }]);
    expect(h.storage.objects.size).toBe(0);
    expect((await t.db.select().from(orderFiles))[0]?.purgedAt).toEqual(h.clock.now());
    expect(h.audit.named("file.retention.purged").map(({ outcome }) => outcome)).toEqual(["attempted", "attempted", "attempted", "completed"]);
    expect(h.audit.recordedInTx.slice(-2)).toEqual([false, true]);
  });
});

describe("download ticket custody", () => {
  it("stores only a hash, denies other people/sessions, and redeems exactly once", async () => {
    const file = await add();
    const issued = await files.issueDownloadTicket(owner, file.publicId);
    const [stored] = await t.db.select().from(fileDownloadTickets);
    expect(stored?.tokenHash).toBe(h.deps.crypto.hashToken(issued.ticket));
    expect(stored?.tokenHash).not.toBe(issued.ticket);
    expect(issued.expiresAt.getTime() - h.clock.now().getTime()).toBe(60_000);
    await expect(files.redeemDownloadTicket(stranger, issued.ticket)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(files.redeemDownloadTicket({ ...owner, sessionId: grantee.sessionId }, issued.ticket)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const simultaneous = await Promise.allSettled([files.redeemDownloadTicket(owner, issued.ticket), files.redeemDownloadTicket(owner, issued.ticket)]);
    expect(simultaneous.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const success = simultaneous.find((result) => result.status === "fulfilled")!;
    expect(await buffer(success.value.stream)).toEqual(exampleWav());
    await expect(files.redeemDownloadTicket(owner, issued.ticket)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const logged = await t.db.select().from(fileAccessLog);
    expect(logged.filter((row) => row.outcome === "attempted")).toHaveLength(1);
    expect(logged.filter((row) => row.outcome === "denied")).toHaveLength(4);
  });

  it("rechecks live grants and reassignment, preserves read-only locked reads, and expires tickets at 60 s", async () => {
    const file = await add();
    grant = "viewer";
    const stale = await files.issueDownloadTicket(grantee, file.publicId);
    grant = false;
    await expect(files.redeemDownloadTicket(grantee, stale.ticket)).rejects.toMatchObject({ code: "NOT_FOUND" });
    locked = "imported_read_only";
    const lockedTicket = await files.issueDownloadTicket(owner, file.publicId);
    expect(await buffer((await files.redeemDownloadTicket(owner, lockedTicket.ticket)).stream)).toEqual(exampleWav());
    const expired = await files.issueDownloadTicket(owner, file.publicId);
    h.clock.advance(60_000);
    await expect(files.redeemDownloadTicket(owner, expired.ticket)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const beforeReassign = await files.issueDownloadTicket(owner, file.publicId);
    await t.db.transaction((tx) => files.reassignOrderFiles(orderId, stranger.userId, tx));
    orderOwner = stranger;
    await expect(files.redeemDownloadTicket(owner, beforeReassign.ticket)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(files.assertCanReadFile(stranger, file.publicId)).resolves.toMatchObject({ publicId: file.publicId });
    await expect(files.assertCanReadFile(stranger, `${file.publicId.slice(0, -1)}I`)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("returns no bytes and retains the unconsumed ticket if the durable access audit fails", async () => {
    const file = await add();
    const { ticket } = await files.issueDownloadTicket(owner, file.publicId);
    h.audit.failRecords = true;
    await request(appFor(owner)).post("/api/files/download").send({ ticket }).expect(503);
    expect(await t.db.select().from(fileAccessLog)).toHaveLength(0);
    expect(await t.db.select().from(fileDownloadTickets)).toHaveLength(1);
    h.audit.failRecords = false;
    expect(await buffer((await files.redeemDownloadTicket(owner, ticket)).stream)).toEqual(exampleWav());
  });

  it("sets safe attachment headers and records the actual HTTP response attempt and result", async () => {
    const file = await add(owner, upload, "Résumé\r\n/X-Synthetic: marker.wav");
    const { ticket } = await files.issueDownloadTicket(owner, file.publicId);
    const result = await request(appFor(owner)).post("/api/files/download").send({ ticket }).expect(200)
      .expect("X-Content-Type-Options", "nosniff").expect("Cache-Control", "no-store").expect("Content-Security-Policy", /sandbox/);
    expect(result.headers["content-disposition"]).toMatch(/^attachment; filename="[^"\r\n]+"; filename\*=UTF-8''/u);
    expect(result.headers).not.toHaveProperty("x-synthetic");
    expect(h.audit.named("file.download").map((event) => event.outcome)).toEqual(["attempted"]);
    // The result is recorded after flushing the response. Wait for the asynchronous result record.
    await vi.waitFor(() => expect(h.audit.named("file.download.result").map((event) => event.outcome)).toEqual(["completed"]));
  });
});

describe("phase files", () => {
  const stageKey = "intake_phase";
  const documentUpload = { ...upload, stageKey, intent: "document" } as const;
  function setPhase(governance: StageGovernance, { visible = true, teamReview = true, implicit = false }:
    { visible?: boolean; teamReview?: boolean; implicit?: boolean } = {}) {
    h.services.orders.stages = {
      async resolveStageForUpload(input: { stageKey?: string; intent: StageUploadIntent; actor: SessionPrincipal }) {
        if (!input.stageKey && !implicit) throw new DomainError("CONFLICT", "STAGE_REQUIRED", "Select a phase.");
        if (input.stageKey && input.stageKey !== stageKey) throw notFound("STAGE_NOT_FOUND");
        if (phaseLocked && input.actor.role === "customer") throw new DomainError("FORBIDDEN", "STAGE_LOCKED", "Phase locked.");
        return { stageKey, statusKey: "intake", governance };
      },
      async listForOrder() {
        return { format: 3, stages: [{ key: stageKey, customerLabel: "Intake", staffLabel: "Intake", viewable: visible, governance }], statusToStage: { intake: stageKey } };
      },
      async assertStageAccess() { return { stage: { actions: { teamFileReview: teamReview }, governance } }; },
    } as unknown as TestHarness["services"]["orders"]["stages"];
  }
  async function prepare(principal = owner, options: UploadOptions = documentUpload, name = "item.pdf", input = examplePdf()) {
    const plan = await files.beginUpload(principal, orderPublicId, options);
    const staged = await files.stageUpload(name, Readable.from([input]), plan.rules);
    return () => files.commitUpload(principal, plan, staged).finally(() => files.cleanUpload(staged));
  }

  it("admits enabled custom extensions for phase intent 'document' (and new versions) while refusing audio intents and disabled extensions (P1)", async () => {
    setPhase({});
    const admin = fakePrincipal({ role: "admin", stepUpAt: h.clock.now() });
    const overview = await files.adminOverview(admin);
    await files.setTypeRules(admin, { ...overview.rules, customExtensions: ["csv"] });

    const safeCsv = Buffer.from("name,reference\nZeus Greene,RPCUS-ZEUGREE-A1B2C3D4\n");
    const committed = await (await prepare(owner, documentUpload, "phase-ledger.csv", safeCsv))();
    expect(committed.extension).toBe("csv");
    expect(committed.contentType).toBe("application/octet-stream");
    expect(committed.stageKey).toBe(stageKey);

    // New version of a custom-extension phase file commits cleanly as application/octet-stream
    const updatedCsv = Buffer.from("name,reference\nZeus Greene,RPCUS-ZEUGREE-A1B2C3D4-V2\n");
    const v2 = await (await prepare(owner, { ...documentUpload, versionOf: committed.publicId }, "phase-ledger-v2.csv", updatedCsv))();
    expect(v2.extension).toBe("csv");
    expect(v2.contentType).toBe("application/octet-stream");
    expect(v2.version).toBe(2);

    // Same custom file is refused for prerecorded_audio and recording intents
    const prerecordedPlan = await files.beginUpload(owner, orderPublicId, { ...upload, stageKey, intent: "prerecorded_audio" });
    expect(prerecordedPlan.rules.customExtensions).toEqual([]);
    await expect(files.stageUpload("phase-ledger.csv", Readable.from([safeCsv]), prerecordedPlan.rules))
      .rejects.toMatchObject({ reasonCode: "FILE_TYPE_DISABLED" });
    // Even if staged under document rules, commitUpload refuses mismatched prerecorded_audio intent
    const docPlan = await files.beginUpload(owner, orderPublicId, documentUpload);
    const stagedCsv = await files.stageUpload("phase-ledger.csv", Readable.from([safeCsv]), docPlan.rules);
    try {
      await expect(files.commitUpload(owner, prerecordedPlan, stagedCsv))
        .rejects.toMatchObject({ reasonCode: "UPLOAD_PHASE_FILE_TYPE" });
      const recPlan = await files.beginUpload(owner, orderPublicId, { ...upload, stageKey, intent: "recording" });
      await expect(files.commitUpload(owner, recPlan, stagedCsv))
        .rejects.toMatchObject({ reasonCode: "UPLOAD_RECORDING_TYPE" });
    } finally {
      await files.cleanUpload(stagedCsv);
    }

    // Disabled custom extension is refused on phase document upload
    await expect(files.stageUpload("unknown.xyz", Readable.from([safeCsv]), docPlan.rules))
      .rejects.toMatchObject({ reasonCode: "FILE_TYPE_DISABLED" });
  });

  it("pages customer-visible phase uploads newest first, excluding team deliverables and previous versions", async () => {
    setPhase({});
    const oldest = await (await prepare(owner, documentUpload, "oldest.pdf"))();
    h.clock.advance(1000);
    const retired = await (await prepare(owner, documentUpload, "retired.pdf"))();
    h.clock.advance(1000);
    const current = await (await prepare(owner, { ...documentUpload, versionOf: retired.publicId }, "current.pdf"))();
    await (await prepare(staff, { ...documentUpload, visibility: "staff_only" }, "private.pdf"))();
    await (await prepare(staff, { ...documentUpload, category: "deliverable" }, "deliverable.pdf"))();
    // Publication IDs and display dates can differ for restored history.
    await t.db.update(orderFiles).set({ createdAt: new Date(current.createdAt.getTime() + 1000) }).where(eq(orderFiles.publicId, oldest.publicId));
    const options = { stageKey, phaseUploadKind: "document", limit: 1 } as const;
    const first = await files.list(staff, orderPublicId, options);
    expect(first.items.map(({ publicId }) => publicId)).toEqual([oldest.publicId]);
    expect(first.nextCursor).not.toBeNull();
    const next = await files.list(staff, orderPublicId, { ...options, cursor: first.nextCursor! });
    expect(next.items.map(({ publicId }) => publicId)).toEqual([current.publicId]);
    expect(next.nextCursor).toBeNull();
    await expect(files.list(owner, orderPublicId, { stageKey, phaseUploadKind: "audio" })).resolves.toMatchObject({ items: [] });
  });

  it("binds stable phases and serializes concurrent quota checks before publication", async () => {
    setPhase({ documentCount: 1 });
    await expect(files.beginUpload(owner, orderPublicId, upload)).rejects.toMatchObject({ reasonCode: "STAGE_REQUIRED" });
    await expect(prepare(owner, documentUpload, "voice.wav", exampleWav())).rejects.toMatchObject({ reasonCode: "FILE_TYPE_DISABLED" });
    const [first, second] = await Promise.all([prepare(), prepare()]);
    const results = await Promise.allSettled([first(), second()]);
    expect(results).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "fulfilled", value: expect.objectContaining({ stageKey }) }),
      expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ reasonCode: "PHASE_FILE_COUNT_LIMIT" }) }),
    ]));
    expect((await files.list(owner, orderPublicId, { stageKey })).items).toHaveLength(1);
    const [only] = await t.db.select().from(orderFiles);
    expect(only?.stageKey).toBe(stageKey);
    const replace = await prepare(owner, { ...documentUpload, versionOf: only!.publicId });
    await expect(replace()).resolves.toMatchObject({ stageKey, version: 2 });
    const selected = await files.listDeliverableFiles(owner, { orderPublicId, stageKey });
    expect(selected.items.map(({ version }) => version)).toEqual([2]);
    await expect(files.openDeliverableFile(owner, { orderPublicId, stageKey, filePublicId: only!.publicId }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
    const current = selected.items[0]!;
    await files.remove(staff, current.publicId);
    const standIn = await (await prepare())();
    await expect(files.restore(staff, current.publicId)).rejects.toMatchObject({ reasonCode: "PHASE_FILE_COUNT_LIMIT" });
    await files.remove(staff, standIn.publicId);
    await expect(files.restore(staff, current.publicId)).resolves.toMatchObject({ stageKey, deletedAt: null });
  });

  it("verifies audio from staged bytes and enforces individual and combined phase limits", async () => {
    const root = await mkdtemp(join(tmpdir(), "rp-phase-audio-"));
    try {
      h.deps.storage = createObjectStorage({ config: { storageDir: root }, logger: h.deps.logger });
      files = createFilesModule(h.deps);
      setPhase({ audioCount: 4, recordingMaxSeconds: 1, totalAudioMaxSeconds: 2 });
      const recording = { ...upload, stageKey, intent: "recording" } as const;
      const prerecorded = { ...upload, stageKey, intent: "prerecorded_audio" } as const;
      await expect((await prepare(owner, recording, "too-long.wav", exampleWav(8001)))())
        .rejects.toMatchObject({ reasonCode: "AUDIO_DURATION_EXCEEDED" });
      await expect((await prepare(owner, recording, "recorded.wav", exampleWav(8000)))())
        .resolves.toMatchObject({ durationSeconds: 1, stageKey });
      await expect((await prepare(owner, prerecorded, "over-total.wav", exampleWav(8001)))())
        .rejects.toMatchObject({ reasonCode: "PHASE_AUDIO_DURATION_LIMIT" });
      await expect((await prepare(owner, prerecorded, "at-total.wav", exampleWav(8000)))())
        .resolves.toMatchObject({ durationSeconds: 1, stageKey });
      await expect(files.recordingPreflight(owner, orderPublicId, undefined, stageKey))
        .resolves.toMatchObject({ enabled: false, maxSeconds: 0 });
    } finally { await rm(root, { force: true, recursive: true }); }
  });

  it("accepts explicit phase document intent over multipart and refuses incomplete bindings", async () => {
    setPhase({}, { implicit: true });
    await expect(files.beginUpload(owner, orderPublicId, { ...upload, statusKey: "intake", slotKey: "legacy_slot" }))
      .rejects.toMatchObject({ reasonCode: "STAGE_REQUIRED" });
    await expect(files.list(owner, orderPublicId, {})).resolves.toMatchObject({ currentStageKey: stageKey, stageUploadsRequired: true });
    const url = `/api/files/upload/${orderPublicId}`;
    await request(appFor(owner)).post(`${url}?stageKey=${stageKey}`)
      .attach("files", examplePdf(), "phase.pdf").expect(400);
    await request(appFor(owner)).post(`${url}?stageKey=${stageKey}&intent=document&source=recording`)
      .attach("files", examplePdf(), "phase.pdf").expect(400);
    const response = await request(appFor(owner)).post(`${url}?stageKey=${stageKey}&intent=document`)
      .attach("files", examplePdf(), "phase.pdf").expect(200);
    expect(response.body.results).toMatchObject([{ outcome: "completed", file: { stageKey } }]);
    const pending = await prepare();
    phaseLocked = true;
    await expect(pending()).rejects.toMatchObject({ reasonCode: "STAGE_LOCKED" });
    expect(h.audit.named("file.uploaded")).toHaveLength(1);
    expect(h.audit.named("file.uploaded")[0]?.attributes).toMatchObject({ stage_key: stageKey, file_source: "document" });
  });

  it("increment 21 (R21 f/g): team files and archive reads follow the customer version", async () => {
    setPhase({});
    const deliverable = { ...documentUpload, category: "deliverable" } as const;
    const first = await (await prepare(staff, deliverable))();
    const head = await (await prepare(staff, { ...deliverable, versionOf: first.publicId, customerVersion: "original", customerVersionLock: 0 }))();
    const ids = (list: { items: Array<{ publicId: string }> }) => list.items.map(({ publicId }) => publicId);
    expect(ids(await files.teamFiles(owner, orderPublicId, stageKey))).toEqual([first.publicId]);
    expect(ids(await files.teamFiles(staff, orderPublicId, stageKey))).toEqual([first.publicId]);
    // archives.ts builds customer ZIPs from listDeliverableFiles + openDeliverableFile.
    expect(ids(await files.listDeliverableFiles(owner, { orderPublicId, stageKey }))).toEqual([first.publicId]);
    const opened = await files.openDeliverableFile(owner, { orderPublicId, stageKey, filePublicId: first.publicId });
    opened.stream.destroy();
    await expect(files.openDeliverableFile(owner, { orderPublicId, stageKey, filePublicId: head.publicId })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("selects only active, authorized bytes and gates team review separately", async () => {
    setPhase({});
    const publicFile = await (await prepare(staff, { ...documentUpload, category: "deliverable" }))();
    const privateFile = await (await prepare(staff, { ...documentUpload, category: "deliverable", visibility: "staff_only" }))();
    const supportFile = await (await prepare())();
    const ids = (list: { items: Array<{ publicId: string }> }) => list.items.map(({ publicId }) => publicId);
    expect(ids(await files.teamFiles(owner, orderPublicId, stageKey))).toEqual([publicFile.publicId]);
    expect(ids(await files.listDeliverableFiles(owner, { orderPublicId, stageKey }))).toEqual([publicFile.publicId, supportFile.publicId].sort());
    await expect(files.openDeliverableFile(owner, { orderPublicId, filePublicId: privateFile.publicId }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
    const opened = await files.openDeliverableFile(owner, { orderPublicId, stageKey, filePublicId: publicFile.publicId });
    expect(await buffer(opened.stream)).toEqual(examplePdf());
    expect(h.audit.named("file.deliverable.open")).toHaveLength(1);
    setPhase({}, { teamReview: false });
    await expect(files.teamFiles(owner, orderPublicId, stageKey)).rejects.toMatchObject({ code: "NOT_FOUND" });
    setPhase({}, { visible: false });
    await expect(files.listDeliverableFiles(owner, { orderPublicId, stageKey })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(files.issueDownloadTicket(owner, publicFile.publicId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("playback grant custody and HTTP", () => {
  async function token(filePublicId: string) {
    return files.issuePlaybackTicket(owner, orderPublicId, filePublicId);
  }
  it("rekeys a single-use ticket to a path-scoped cookie and handles only GET ranges", async () => {
    const file = await add();
    const { ticket } = await token(file.publicId);
    expect((await t.db.select().from(filePlaybackGrants))[0]?.tokenHash).toBe(h.deps.crypto.hashToken(ticket));
    await request(appFor({ ...owner, sessionId: grantee.sessionId })).post("/api/files/playback").send({ ticket }).expect(404);
    const app = appFor(owner);
    const opened = await request(app).post("/api/files/playback").send({ ticket }).expect(200);
    const path = `/api/files/playback/${opened.body.grantPublicId as string}`;
    const cookieHeader = (opened.headers["set-cookie"] as unknown as string[])[0]!;
    expect(cookieHeader).toContain(`Path=${path}`);
    expect(cookieHeader).toContain("HttpOnly");
    expect(cookieHeader).toContain("SameSite=Strict");
    expect(cookieHeader).not.toContain(ticket);
    const cookie = cookieHeader.split(";")[0]!;
    await request(app).post("/api/files/playback").send({ ticket }).expect(404);
    await request(app).get(path).set("Range", "bytes=0-3").expect(404);
    await request(appFor(grantee)).get(path).set("Cookie", cookie).expect(404);
    const partial = await request(app).get(path).set("Cookie", cookie).set("Range", "bytes=0-3")
      .buffer(true)
      .expect(206).expect("Content-Range", `bytes 0-3/${file.size}`).expect("Cache-Control", "private, no-store");
    expect(partial.body).toEqual(exampleWav().subarray(0, 4));
    await vi.waitFor(() => expect(h.audit.named("file.playback.result")).toContainEqual(expect.objectContaining({
      orderPublicId, outcome: "completed", attributes: { bytes_sent: 4 },
    })));
    await request(app).get(path).set("Cookie", cookie).set("Range", "bytes=0-2,4-").expect(416).expect("Content-Range", `bytes */${file.size}`);
    await request(app).head(path).set("Cookie", cookie).set("Range", "bytes=0-3").expect(200).expect("Content-Length", String(file.size));
    await request(app).get(path).set("Cookie", cookie).set("Range", "bytes=0-3").set("If-Range", "\"stale\"")
      .expect(200).expect("Content-Length", String(file.size));
    expect((await t.db.select().from(fileAccessLog)).some((event) =>
      event.action === "playback" && event.orderPublicId === orderPublicId && event.reasonCode === "PLAYBACK_RANGE_INVALID")).toBe(true);
  });

  it("rechecks session and expires or revokes grants on visibility, replacement and removal", async () => {
    const file = await add();
    async function grantFor(fileId: string) { return files.redeemPlaybackTicket(owner, (await token(fileId)).ticket); }
    const first = await grantFor(file.publicId);
    revokedSession = owner.sessionId;
    await expect(files.openPlayback(owner, first.grantPublicId, first.secret, undefined, false)).rejects.toMatchObject({ code: "NOT_FOUND" });
    revokedSession = null;
    h.clock.advance(10 * 60_000);
    await expect(files.openPlayback(owner, first.grantPublicId, first.secret, undefined, false)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const hidden = await grantFor(file.publicId);
    await files.setVisibility(staff, file.publicId, "staff_only");
    await expect(files.openPlayback(owner, hidden.grantPublicId, hidden.secret, undefined, false)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await files.setVisibility(staff, file.publicId, "customer_visible");
    const replaced = await grantFor(file.publicId);
    const next = await add(owner, { ...upload, versionOf: file.publicId });
    await expect(files.openPlayback(owner, replaced.grantPublicId, replaced.secret, undefined, false)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const removed = await grantFor(next.publicId);
    await files.remove(staff, next.publicId);
    await expect(files.openPlayback(owner, removed.grantPublicId, removed.secret, undefined, false)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("raw multipart admission", () => {
  it("commits strong-format files and distinguishes refused files in one request", async () => {
    const result = await request(appFor(owner)).post(`/api/files/upload/${orderPublicId}`)
      .attach("files", exampleWav(), "good.wav")
      .attach("files", exampleWav(), "misleading.pdf")
      .expect(200);
    expect(result.body).toMatchObject({ results: [
      { index: 0, outcome: "completed", file: { extension: "wav" } },
      { index: 1, outcome: "refused", reason: "FILE_TYPE_MISMATCH" },
    ] });
    expect([...h.storage.objects.keys()].every((key) => key.startsWith("files/"))).toBe(true);
  });

  it("refuses too many or unexpected parts without publishing any bytes", async () => {
    const plan = await files.beginUpload(owner, orderPublicId, upload);
    await files.setTypeRules(fakePrincipal({ role: "admin", stepUpAt: h.clock.now() }), { ...plan.rules, maxFiles: 1 });
    await request(appFor(owner)).post(`/api/files/upload/${orderPublicId}`)
      .attach("files", exampleWav(), "first.wav")
      .attach("files", exampleWav(), "second.wav")
      .expect(400);
    await request(appFor(owner)).post(`/api/files/upload/${orderPublicId}`)
      .field("ownerId", "invalid").attach("files", exampleWav(), "first.wav").expect(400);
    expect(await t.db.select().from(orderFiles)).toHaveLength(0);
    expect(h.storage.objects.size).toBe(0);
  });

  it("refuses excessive per-file and total request sizes without retaining staged bytes", async () => {
    const plan = await files.beginUpload(owner, orderPublicId, upload);
    await files.setTypeRules(fakePrincipal({ role: "admin", stepUpAt: h.clock.now() }), {
      ...plan.rules, maxFileBytes: 1024, maxRequestBytes: 4096,
    });
    const badPart = await request(appFor(owner)).post(`/api/files/upload/${orderPublicId}`)
      .timeout({ response: 3000, deadline: 5000 })
      .attach("files", Buffer.alloc(1026), "too-large.wav").expect(200);
    expect(badPart.body).toMatchObject({ results: [{ outcome: "refused", reason: "FILE_TOO_LARGE" }] });
    const badRequest = await request(appFor(owner)).post(`/api/files/upload/${orderPublicId}`)
      .timeout({ response: 3000, deadline: 5000 })
      .attach("files", Buffer.alloc(5000), "too-large.wav").expect(400);
    expect(badRequest.body).toMatchObject({ reason: "UPLOAD_REQUEST_TOO_LARGE" });
    expect(h.storage.objects.size).toBe(0);
  });
});

describe("portable classification and backup traversal", () => {
  it("lists a trashed order in a read-only Portable snapshot, but excludes it after purge starts", async () => {
    owner = fakePrincipal({ userId: 1, userPublicId });
    orderOwner = owner;
    const saved = await add(owner);
    const now = h.clock.now();
    const admin = fakePrincipal({ role: "admin", stepUpAt: now });
    const sessionCheck = vi.spyOn(h.services.identity.sessions, "assertCurrent");
    const list = (includeTrashedOrders: boolean) => t.db.transaction(
      (tx) => files.portableFiles(tx, { principal: admin, limit: 10, includeTrashedOrders }),
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    try {
      await t.db.update(orders).set({ trashedAt: now, trashBatchId: orderPublicId }).where(eq(orders.id, orderId));
      await expect(list(false)).resolves.toMatchObject({ items: [] });
      await expect(list(true)).resolves.toMatchObject({ items: [{ publicId: saved.publicId }] });
      expect(sessionCheck).not.toHaveBeenCalled();
      await t.db.update(orders).set({ purgeStartedAt: now }).where(eq(orders.id, orderId));
      await expect(list(true)).resolves.toMatchObject({ items: [] });
    } finally {
      await t.db.update(orders).set({ trashedAt: null, trashBatchId: null, purgeStartedAt: null }).where(eq(orders.id, orderId));
    }
  });

  it("reclassifies staged bytes canonically and binds the owner/order on adoption", async () => {
    const admin = fakePrincipal({ role: "admin", stepUpAt: h.clock.now() });
    orderOrigin = "import";
    locked = "imported_read_only";
    const stagedObject = await h.storage.put(h.storage.newKey("staging"), exampleWebm("audio", true));
    const input = {
      principal: admin, orderId, orderPublicId, ownerUserId: owner.userId,
      displayName: "browser-capture.webm", category: "intake_attachment" as const, visibility: "customer_visible" as const,
      stagedObject, destinationKey: h.storage.newKey("files"), contentType: "video/webm",
      createdAt: new Date("2025-07-01T13:00:00.000Z"),
    };
    await expect(files.validatePortableObject(input)).resolves.toEqual({ extension: "webm", contentType: "audio/webm" });
    await expect(t.db.transaction((tx) => files.adoptVerifiedObject({ ...input, ownerUserId: stranger.userId }, tx))).rejects.toMatchObject({ code: "NOT_FOUND" });
    const settingGet = vi.spyOn(h.deps.settings, "get");
    const imported = await t.db.transaction(async (tx) => {
      const file = await files.adoptVerifiedObject(input, tx);
      expect(settingGet.mock.calls[0]?.[3]).toBe(tx);
      const auditSpy = vi.spyOn(h.deps.audit, "record");
      const opened = await files.openForExport(admin, file.publicId, orderPublicId, tx);
      expect(auditSpy.mock.calls.at(-1)?.[1]).toBe(tx);
      expect(await buffer(opened.stream)).toEqual(exampleWebm("audio", true));
      return file;
    });
    expect(imported.contentType).toBe("audio/webm");
    expect(imported.createdAt).toEqual(input.createdAt);
    const exported = await t.db.transaction((tx) => files.portableFiles(tx, { principal: admin, limit: 10 }));
    expect(exported.items[0]).toMatchObject({ publicId: imported.publicId, ownerPublicId: userPublicId, contentType: "audio/webm" });
    const collected = await t.db.transaction((tx) => files.backupFiles(tx, { limit: 10 }));
    expect(collected.items[0]).toMatchObject({ sha256: stagedObject.sha256, storageKey: input.destinationKey });
  });

  it("Increment 16 (D/E): getOrderFileCopySource and listOrderFilesForSync resolve via customerRefForOrder (ownerRefHistoryId + createdAt), preserve null-to-publicId fallback, and fail closed with one name-free error on ORDER_REF_ANCHOR_INVALID or erased tokens", async () => {
    const saved = await add();
    const orderCreatedAt = new Date("2026-06-15T10:30:00.123Z");
    let currentRefHistoryId: number | null = 77;

    const origGetOrderRefById = h.services.orders.getOrderRefById.bind(h.services.orders);
    const origGetOrderRefByPub = h.services.orders.getOrderRefByPublicId.bind(h.services.orders);
    h.services.orders.getOrderRefById = async (id, tx, options) => {
      const base = await origGetOrderRefById(id, tx, options);
      return base ? { ...base, createdAt: orderCreatedAt, ownerRefHistoryId: currentRefHistoryId } : null;
    };
    h.services.orders.getOrderRefByPublicId = async (pubId, tx, options) => {
      const base = await origGetOrderRefByPub(pubId, tx, options);
      return base ? { ...base, createdAt: orderCreatedAt, ownerRefHistoryId: currentRefHistoryId } : null;
    };

    let forOrderResult: string | null = "RPCUS-OLD123456";
    let throwInvalidAnchor = false;
    const currentOwnerRef = "RPCUS-SYNTHET-F8DU0JR2";
    const forOrderCalls: Array<{ userId: number; refHistoryId?: number | null; createdAt?: Date }> = [];
    h.services.identity.getUser = async (userId: number) =>
      userId === orderOwner.userId
        ? ({
            id: userId,
            publicId: orderOwner.userPublicId,
            name: "Synthetic CustomerSecretName",
            customerRef: currentOwnerRef,
            status: "active",
          } as Awaited<ReturnType<typeof h.services.identity.getUser>>)
        : null;
    h.services.identity.customerRefForOrder = async (userId, anchor) => {
      forOrderCalls.push({ userId, refHistoryId: anchor.refHistoryId, createdAt: anchor.createdAt });
      if (throwInvalidAnchor) {
        throw new DomainError("CONFLICT", "ORDER_REF_ANCHOR_INVALID", "This order's customer ID could not be confirmed.");
      }
      return forOrderResult;
    };

    // 1. Durable sequence anchor (`ownerRefHistoryId = 77`) resolves historical customer ID
    const historicalSource = await t.db.transaction((tx) => files.getOrderFileCopySource(saved.publicId, tx));
    expect(historicalSource.customerReference).toBe("RPCUS-OLD123456");
    expect(forOrderCalls).toEqual([{ userId: orderOwner.userId, refHistoryId: 77, createdAt: orderCreatedAt }]);

    // 2. Null customer ID (outside erasure) falls back to owner.publicId even when current customerRef is non-null
    forOrderResult = null;
    const nullFallbackSource = await t.db.transaction((tx) => files.getOrderFileCopySource(saved.publicId, tx));
    expect(nullFallbackSource.customerReference).toBe(orderOwner.userPublicId);

    // 3. Post-purge `erased:` token is treated as customer deleted (STORAGE_COPY_SOURCE_INACTIVE, sourceAvailable: false)
    forOrderResult = "erased:abcdefghijklmnopqrstuvwxy";
    await expect(
      t.db.transaction((tx) => files.getOrderFileCopySource(saved.publicId, tx)),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      reasonCode: "STORAGE_COPY_SOURCE_INACTIVE",
    });
    const erasedSyncList = await t.db.transaction((tx) => files.listOrderFilesForSync!(orderPublicId, tx));
    expect(erasedSyncList.every((row) => row.sourceAvailable === false)).toBe(true);

    // 4. `ORDER_REF_ANCHOR_INVALID` fails closed, marks sync rows unavailable without breaking lists, and logs ONE name-free error with orderPublicId + correlationId
    forOrderResult = "RPCUS-OLD123456";
    throwInvalidAnchor = true;
    currentRefHistoryId = 999_999;
    const errSpy = vi.spyOn(h.deps.logger, "error");
    const reqCtx = newRequestContext("http", { correlationId: "corr-files-inc16-anchor" });
    await runWithRequestContext(reqCtx, async () => {
      const syncRows = await t.db.transaction((tx) => files.listOrderFilesForSync!(orderPublicId, tx));
      expect(syncRows.length).toBeGreaterThan(0);
      expect(syncRows.every((row) => row.sourceAvailable === false)).toBe(true);
      await expect(
        t.db.transaction((tx) => files.getOrderFileCopySource(saved.publicId, tx)),
      ).rejects.toMatchObject({
        code: "NOT_FOUND",
        reasonCode: "STORAGE_COPY_SOURCE_INACTIVE",
      });
    });
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errSpy.mock.calls[0]?.[1]).toEqual({
      reasonCode: "ORDER_REF_ANCHOR_INVALID",
      orderPublicId,
      correlationId: "corr-files-inc16-anchor",
    });
    const serializedLog = JSON.stringify(errSpy.mock.calls);
    expect(serializedLog).not.toContain("CustomerSecretName");
    expect(serializedLog).not.toContain("RPCUS-SYNTHET");
    expect(serializedLog).not.toContain("RPCUS-OLD123456");
    errSpy.mockRestore();
  });
});

describe("increment 21 customer version (R20-R23)", () => {
  const ids = (page: { items: Array<{ publicId: string }> }) => page.items.map(({ publicId }) => publicId);
  async function keepOriginal(previous: { publicId: string }, lock = 0) {
    return add(staff, { ...upload, versionOf: previous.publicId, customerVersion: "original", customerVersionLock: lock });
  }

  it("default 'updated' shows customers the new version and marks staff rows", async () => {
    const first = await add();
    const next = await add(staff, { ...upload, versionOf: first.publicId });
    expect(ids(await files.list(owner, orderPublicId, {}))).toEqual([next.publicId]);
    const staffPage = await files.list(staff, orderPublicId, { includeVersions: true });
    expect(staffPage.items.map((row) => [row.publicId, row.isCustomerVersion, row.customerVersionLock]).sort())
      .toEqual([[first.publicId, false, null], [next.publicId, true, null]].sort());
    expect(h.audit.named("file.customer_version.changed")).toHaveLength(0);
  });

  async function pinned() {
    const first = await add();
    const head = await keepOriginal(first);
    return { first, head };
  }

  it("'original' stores the pointer, makes the new row staff-only and audits the change", async () => {
    const { first, head } = await pinned();
    expect(head.visibility).toBe("staff_only");
    const [pointer] = await t.db.select().from(orderFileCustomerVersions);
    expect(pointer).toMatchObject({ logicalPublicId: first.publicId, fileId: expect.any(Number), version: 1 });
    expect(h.audit.named("file.customer_version.changed")).toEqual([
      expect.objectContaining({ attributes: expect.objectContaining({ from_version: 1, to_version: 1 }) }),
    ]);
  });

  it("a. files.list with and without includeVersions shows customers only the pinned original", async () => {
    const { first, head } = await pinned();
    expect(ids(await files.list(owner, orderPublicId, {}))).toEqual([first.publicId]);
    expect(ids(await files.list(owner, orderPublicId, { includeVersions: true }))).toEqual([first.publicId]);
    const staffPage = await files.list(staff, orderPublicId, {});
    expect(staffPage.items).toEqual([expect.objectContaining({ publicId: head.publicId, isCustomerVersion: false, customerVersionLock: 1 })]);
  });

  it("c. download tickets: the pinned original issues and redeems, the hidden head is not found", async () => {
    const { first, head } = await pinned();
    const { ticket } = await files.issueDownloadTicket(owner, first.publicId);
    const download = await files.redeemDownloadTicket(owner, ticket);
    download.stream.destroy();
    await expect(files.issueDownloadTicket(owner, head.publicId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("d. playback: the pinned (superseded) original plays, the hidden head is not found", async () => {
    const { first, head } = await pinned();
    await expect(files.issuePlaybackTicket(owner, orderPublicId, first.publicId)).resolves.toMatchObject({ ticket: expect.any(String) });
    await expect(files.issuePlaybackTicket(owner, orderPublicId, head.publicId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("f. deliverable selection (archives/zip): customers get the pinned original, staff the head", async () => {
    const { first, head } = await pinned();
    expect(ids(await files.listDeliverableFiles(owner, { orderPublicId }))).toEqual([first.publicId]);
    expect(ids(await files.listDeliverableFiles(staff, { orderPublicId }))).toEqual([head.publicId]);
  });

  it("h. assertCanReadFile (message attachments): the hidden head is refused with no uploader exception", async () => {
    const { first, head } = await pinned();
    await expect(files.assertCanReadFile(owner, first.publicId)).resolves.toMatchObject({ publicId: first.publicId });
    await expect(files.assertCanReadFile(owner, head.publicId)).rejects.toMatchObject({ reasonCode: "FILE_NOT_FOUND" });
    // The owner uploaded v1 and still cannot read a hidden later row.
    await expect(files.assertCanReadFile(owner, head.publicId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("i. the public API lists only the customer version", async () => {
    let provider!: PublicApiProviders["orderFiles"];
    Object.assign(h.services, { publicApi: { registerProvider: (_name: string, registered: typeof provider) => { provider = registered; } } });
    files.init?.();
    const first = await add();
    await keepOriginal(first);
    const caller: ApiCaller = { kind: "api_key", keyPublicId: orderPublicId, scopes: ["files:read"], requestId: orderPublicId, replay: false };
    const listed = await provider.list(orderPublicId, { limit: 10, cursor: null, filter: {} } as never, caller);
    expect(listed?.items.map((item) => item.id)).toEqual([first.publicId]);
  });

  it("customer edit/replace: pinned row → FILE_EDIT_UNAVAILABLE, hidden head → FILE_NOT_FOUND", async () => {
    const first = await add();
    const head = await keepOriginal(first);
    await expect(add(owner, { ...upload, versionOf: first.publicId })).rejects.toMatchObject({ code: "CONFLICT", reasonCode: "FILE_EDIT_UNAVAILABLE" });
    await expect(add(owner, { ...upload, versionOf: head.publicId })).rejects.toMatchObject({ code: "NOT_FOUND", reasonCode: "FILE_NOT_FOUND" });
    // Customers cannot send the staff choice: it is ignored.
    const plan = await files.beginUpload(owner, orderPublicId, { ...upload, customerVersion: "original", customerVersionLock: 1 });
    expect(plan.customerVersion).toBeUndefined();
  });

  it("b/e. Word editing, document status and versions: a pinned document is read-only for the customer and the hidden head is not found", async () => {
    const initial = await request(appFor(owner)).post(`/api/files/upload/${orderPublicId}`).attach("files", exampleDocx(), "sample.docx").expect(200);
    const source = initial.body.results[0].file.publicId as string;
    const staffEdit = await request(appFor(staff))
      .post(`/api/files/orders/${orderPublicId}/${source}/document?customerVersion=original&customerVersionLock=0`)
      .attach("files", exampleDocx("Staff draft"), "draft.docx").expect(200);
    expect(staffEdit.body).toMatchObject({ visibility: "staff_only", version: 2 });
    const head = staffEdit.body.publicId as string;
    await request(appFor(owner)).get(`/api/files/orders/${orderPublicId}/${source}/document`).expect(200);
    await request(appFor(owner)).get(`/api/files/orders/${orderPublicId}/${head}/document`).expect(404);
    const refused = await request(appFor(owner)).post(`/api/files/orders/${orderPublicId}/${source}/document`)
      .attach("files", exampleDocx("Customer"), "edited.docx").expect(409);
    expect(refused.body.reason).toBe("FILE_EDIT_UNAVAILABLE");
    await expect(files.documentStatus(owner, { orderPublicId, filePublicId: source })).resolves.toMatchObject({
      canEdit: false, disabledReason: "This file can't be changed right now. Please contact our team.",
    });
    expect((await files.listDocumentVersions(owner, { orderPublicId, filePublicId: source })).map((row) => row.publicId)).toEqual([source]);
    await expect(files.documentStatus(owner, { orderPublicId, filePublicId: head })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("H-F1: a staff edit of a staff-only Word document stays hidden from the customer unless 'updated' is chosen (capability + audit)", async () => {
    // Asserted through the customer's own router (list, download ticket) and HTTP document endpoint.
    const customer = filesRouter.createCaller({ services: h.services, session: owner, request: newRequestContext("test"), transport: { issue() {}, clear() {} } });
    const customerIds = async () => (await customer.list({ orderId: orderPublicId, includeVersions: true })).items.map((item) => item.publicId);
    const hidden = async (fileId: string) => {
      await expect(customer.issueDownloadTicket({ fileId })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await request(appFor(owner)).get(`/api/files/orders/${orderPublicId}/${fileId}/document`).expect(404);
    };
    const edit = (from: string, query = "") => request(appFor(staff))
      .post(`/api/files/orders/${orderPublicId}/${from}/document${query}`).attach("files", exampleDocx(`Edit of ${from}`), "internal.docx");
    const initial = await request(appFor(staff)).post(`/api/files/upload/${orderPublicId}?visibility=staff_only`)
      .attach("files", exampleDocx("Internal"), "internal.docx").expect(200);
    const source = initial.body.results[0].file.publicId as string;
    expect(initial.body.results[0].file.visibility).toBe("staff_only");
    const before = await customerIds();
    expect(before).not.toContain(source);
    // Two routine edits with no choice: every version stays staff only; the customer sees no change.
    const v2 = (await edit(source).expect(200)).body;
    expect(v2).toMatchObject({ visibility: "staff_only", version: 2 });
    const v3 = (await edit(v2.publicId).expect(200)).body;
    expect(v3).toMatchObject({ visibility: "staff_only", version: 3 });
    expect(await customerIds()).toEqual(before);
    for (const fileId of [source, v2.publicId, v3.publicId]) await hidden(fileId);
    expect(await t.db.select().from(orderFileCustomerVersions)).toHaveLength(0);
    // Staff without files.visibility.change can still make a routine edit, but not show it.
    const grants = ROLE_CAPABILITIES.staff as Set<Capability>;
    grants.delete("files.visibility.change");
    let v4: string;
    try {
      const routine = (await edit(v3.publicId).expect(200)).body;
      expect(routine).toMatchObject({ visibility: "staff_only", version: 4 });
      v4 = routine.publicId;
      const refused = await edit(v4, "?customerVersion=updated");
      expect(refused.status).not.toBe(200);
      expect(refused.body).toMatchObject({ reason: "CAPABILITY_NOT_GRANTED" });
    } finally {
      grants.add("files.visibility.change");
    }
    expect(await customerIds()).toEqual(before);
    // Explicit "updated" with the capability: the new version becomes customer visible (by design, not refused), audited.
    const shown = (await edit(v4, "?customerVersion=updated").expect(200)).body;
    expect(shown).toMatchObject({ visibility: "customer_visible", version: 5 });
    expect(await customerIds()).toContain(shown.publicId);
    await expect(customer.issueDownloadTicket({ fileId: shown.publicId })).resolves.toBeTruthy();
    for (const fileId of [source, v2.publicId, v3.publicId, v4]) await hidden(fileId);
    expect(h.audit.named("file.uploaded").at(-1)?.attributes).toMatchObject({ file_visibility: "customer_visible" });
  });

  it("Show this version: expectedVersion lock, clearing on head, and an invalid pointer shows nothing", async () => {
    const first = await add();
    const head = await keepOriginal(first);
    await expect(files.setCustomerVersion(staff, { orderPublicId, filePublicId: first.publicId, expectedVersion: null }))
      .rejects.toMatchObject({ code: "CONFLICT", reasonCode: "FILE_CUSTOMER_VERSION_CHANGED" });
    await expect(files.setCustomerVersion(staff, { orderPublicId, filePublicId: head.publicId, expectedVersion: 1 }))
      .rejects.toMatchObject({ reasonCode: "FILE_CUSTOMER_VERSION_HIDDEN" });
    await files.setVisibility(staff, head.publicId, "customer_visible");
    // The pointer still wins over a customer-visible head.
    expect(ids(await files.list(owner, orderPublicId, {}))).toEqual([first.publicId]);
    await expect(files.setCustomerVersion(owner, { orderPublicId, filePublicId: head.publicId, expectedVersion: 1 }))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(files.setCustomerVersion(staff, { orderPublicId, filePublicId: head.publicId, expectedVersion: 1 }))
      .resolves.toEqual({ filePublicId: head.publicId, customerVersionLock: null });
    expect(await t.db.select().from(orderFileCustomerVersions)).toEqual([]);
    expect(ids(await files.list(owner, orderPublicId, {}))).toEqual([head.publicId]);
    await expect(files.setCustomerVersion(staff, { orderPublicId, filePublicId: first.publicId, expectedVersion: null }))
      .resolves.toEqual({ filePublicId: first.publicId, customerVersionLock: 1 });
    expect(h.audit.named("file.customer_version.changed").map((event) => event.attributes)).toEqual([
      expect.objectContaining({ from_version: 1, to_version: 1 }),
      expect.objectContaining({ from_version: 1, to_version: 2 }),
      expect.objectContaining({ from_version: 2, to_version: 1 }),
    ]);
    // Invalid pointer: the chosen row is hidden → customers see no version (no fallback to the visible head).
    await files.setVisibility(staff, first.publicId, "staff_only");
    expect(ids(await files.list(owner, orderPublicId, {}))).toEqual([]);
    await expect(files.assertCanReadFile(owner, head.publicId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("'updated' on a pinned file clears the pointer; a stale lock on 'original' conflicts", async () => {
    const first = await add();
    const second = await keepOriginal(first);
    await expect(keepOriginal(second, 0)).rejects.toMatchObject({ reasonCode: "FILE_CUSTOMER_VERSION_CHANGED" });
    const third = await add(staff, { ...upload, versionOf: second.publicId });
    expect(third.visibility).toBe("customer_visible");
    expect(await t.db.select().from(orderFileCustomerVersions)).toEqual([]);
    expect(ids(await files.list(owner, orderPublicId, {}))).toEqual([third.publicId]);
    expect(h.audit.named("file.customer_version.changed").at(-1)?.attributes).toMatchObject({ from_version: 1, to_version: 3 });
  });

  it("slot/task files get no choice (L12) and 'original' needs a replaced file and a lock", async () => {
    await expect(files.beginUpload(staff, orderPublicId, { ...upload, customerVersion: "original", customerVersionLock: 0 }))
      .rejects.toMatchObject({ reasonCode: "FILE_CUSTOMER_VERSION_UNAVAILABLE" });
    const first = await add();
    await expect(files.beginUpload(staff, orderPublicId, { ...upload, versionOf: first.publicId, customerVersion: "original" }))
      .rejects.toMatchObject({ reasonCode: "FILE_CUSTOMER_VERSION_LOCK_REQUIRED" });
    await expect(files.beginUpload(staff, orderPublicId, { ...upload, versionOf: first.publicId, slotKey: "voice_evidence", statusKey: "intake",
      customerVersion: "original", customerVersionLock: 0 })).rejects.toMatchObject({ reasonCode: "FILE_CUSTOMER_VERSION_UNAVAILABLE" });
    await t.db.update(orderFiles).set({ slotKey: "voice_evidence", statusKey: "intake" }).where(eq(orderFiles.publicId, first.publicId));
    await expect(files.setCustomerVersion(staff, { orderPublicId, filePublicId: first.publicId, expectedVersion: null }))
      .rejects.toMatchObject({ reasonCode: "FILE_CUSTOMER_VERSION_UNAVAILABLE" });
  });

  it("j. notifications and counts: an 'original' upload triggers nothing customer-facing", async () => {
    const first = await add();
    const head = await keepOriginal(first);
    expect(await files.getUploadAutomationContext(head.publicId, t.db)).toBeNull();
    expect(await files.getUploadAutomationContext(first.publicId, t.db)).toBeNull();
    expect(h.audit.named("file.uploaded").at(-1)?.attributes).toMatchObject({ file_visibility: "staff_only" });
    expect((await files.list(owner, orderPublicId, {})).items).toHaveLength(1);
  });

  it("a pointer to a deleted or purged row hides the file and never falls back", async () => {
    const first = await add();
    const head = await keepOriginal(first);
    await files.setVisibility(staff, head.publicId, "customer_visible");
    await files.remove(staff, first.publicId);
    expect(ids(await files.list(owner, orderPublicId, {}))).toEqual([]);
    await expect(files.assertCanReadFile(owner, head.publicId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await files.restore(staff, first.publicId);
    expect(ids(await files.list(owner, orderPublicId, {}))).toEqual([first.publicId]);
    await t.db.update(orderFiles).set({ purgedAt: new Date() }).where(eq(orderFiles.publicId, first.publicId));
    expect(ids(await files.list(owner, orderPublicId, {}))).toEqual([]);
    await expect(files.issueDownloadTicket(owner, head.publicId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("L-F1: a replacement cannot change visibility without files.visibility.change", async () => {
    const first = await add();
    const grants = ROLE_CAPABILITIES.staff as Set<Capability>;
    grants.delete("files.visibility.change");
    try {
      await expect(add(staff, { ...upload, versionOf: first.publicId, visibility: "staff_only" }))
        .rejects.toMatchObject({ reasonCode: "CAPABILITY_NOT_GRANTED" });
      const next = await add(staff, { ...upload, versionOf: first.publicId });
      expect(next.visibility).toBe("customer_visible");
    } finally {
      grants.add("files.visibility.change");
    }
    expect(ids(await files.list(owner, orderPublicId, {}))).toHaveLength(1);
  });

  it("L-F5: a document hidden while its edit upload streams stays hidden; the saved version is staff only", async () => {
    const customer = filesRouter.createCaller({ services: h.services, session: owner, request: newRequestContext("test"), transport: { issue() {}, clear() {} } });
    const initial = await request(appFor(staff)).post(`/api/files/upload/${orderPublicId}`)
      .attach("files", exampleDocx("Shared"), "shared.docx").expect(200);
    const source = initial.body.results[0].file.publicId as string;
    const plan = await files.beginEditedVersion(staff, { orderPublicId, filePublicId: source });
    expect(plan.visibility).toBe("customer_visible");
    const staged = await files.stageUpload("shared.docx", Readable.from([exampleDocx("Shared v2")]), plan.rules);
    // Another staff member hides the document while the edit is streaming.
    await files.setVisibility(staff, source, "staff_only");
    const saved = await files.saveEditedVersion(staff, plan, staged).finally(() => files.cleanUpload(staged));
    expect(saved).toMatchObject({ visibility: "staff_only", version: 2 });
    const listed = (await customer.list({ orderId: orderPublicId, includeVersions: true })).items.map((item) => item.publicId);
    expect(listed).not.toContain(source);
    expect(listed).not.toContain(saved.publicId);
    for (const fileId of [source, saved.publicId]) {
      await expect(customer.issueDownloadTicket({ fileId })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await request(appFor(owner)).get(`/api/files/orders/${orderPublicId}/${fileId}/document`).expect(404);
    }
    expect(h.audit.named("file.uploaded").at(-1)).toMatchObject({ attributes: expect.objectContaining({ file_visibility: "staff_only" }) });
    // An explicit 'updated' keeps its meaning and its capability check against the re-read row.
    const shownPlan = await files.beginEditedVersion(staff, { orderPublicId, filePublicId: saved.publicId });
    const grants = ROLE_CAPABILITIES.staff as Set<Capability>;
    const again = await files.stageUpload("shared.docx", Readable.from([exampleDocx("Shared v3")]), shownPlan.rules);
    grants.delete("files.visibility.change");
    try {
      await expect(files.saveEditedVersion(staff, { ...shownPlan, customerVersion: "updated" }, again))
        .rejects.toMatchObject({ reasonCode: "CAPABILITY_NOT_GRANTED" });
    } finally {
      grants.add("files.visibility.change");
      await files.cleanUpload(again);
    }
  });

  it("L-F4: with a customer pointer, a staff-only replacement of a visible head still needs files.visibility.change", async () => {
    const first = await add();
    const head = await keepOriginal(first);
    await files.setVisibility(staff, head.publicId, "customer_visible");
    expect(ids(await files.list(owner, orderPublicId, {}))).toEqual([first.publicId]);
    const grants = ROLE_CAPABILITIES.staff as Set<Capability>;
    grants.delete("files.visibility.change");
    try {
      await expect(add(staff, { ...upload, versionOf: head.publicId, visibility: "staff_only" }))
        .rejects.toMatchObject({ reasonCode: "CAPABILITY_NOT_GRANTED" });
    } finally {
      grants.add("files.visibility.change");
    }
    expect(ids(await files.list(owner, orderPublicId, {}))).toEqual([first.publicId]);
  });

  it("two concurrent 'Show this version' calls end with one pointer; the loser conflicts", async () => {
    const first = await add();
    const second = await add(staff, { ...upload, versionOf: first.publicId });
    await add(staff, { ...upload, versionOf: second.publicId });
    const results = await Promise.allSettled([
      files.setCustomerVersion(staff, { orderPublicId, filePublicId: first.publicId, expectedVersion: null }),
      files.setCustomerVersion(staff, { orderPublicId, filePublicId: second.publicId, expectedVersion: null }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: { code: "CONFLICT", reasonCode: "FILE_CUSTOMER_VERSION_CHANGED" } });
    expect(await t.db.select().from(orderFileCustomerVersions)).toHaveLength(1);
  });

  it("derivatives follow their source: a pinned original's superseded derivative stays readable and playable", async () => {
    const first = await add();
    const [source] = await t.db.select().from(orderFiles).where(eq(orderFiles.publicId, first.publicId));
    const derivativeId = `01JDERV${"0".repeat(19)}`;
    const head = await keepOriginal(first);
    await t.db.insert(orderFiles).values({ ...source!, id: undefined, publicId: derivativeId, logicalPublicId: derivativeId, previousVersionId: null,
      derivedFromPublicId: first.publicId, storageKey: `files/${"d".repeat(32)}`, supersededAt: new Date(), version: 1,
      displayNameEnc: h.deps.crypto.encrypt("synthetic.webm", `order_files.display_name:${derivativeId}`) });
    await expect(files.assertCanReadFile(owner, derivativeId)).resolves.toMatchObject({ publicId: derivativeId });
    await expect(files.issuePlaybackTicket(owner, orderPublicId, derivativeId)).resolves.toMatchObject({ ticket: expect.any(String) });
    await files.setVisibility(staff, head.publicId, "customer_visible");
    await files.setCustomerVersion(staff, { orderPublicId, filePublicId: head.publicId, expectedVersion: 1 });
    await expect(files.assertCanReadFile(owner, derivativeId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(files.issuePlaybackTicket(owner, orderPublicId, derivativeId)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("admits configured custom document extensions as opaque octet-stream, exposes live split policy, and blocks dangerous bytes and audio slots (R6+R4)", async () => {
    const admin = fakePrincipal({ role: "admin", stepUpAt: h.clock.now() });
    const overview = await files.adminOverview(admin);
    expect(overview.supported.maxCustomExtensions).toBe(200);
    expect(overview.supported.deniedExtensions).toContain("exe");
    expect(overview.supported.deniedExtensions).toContain("svg");
    expect(overview.supported.archiveExtensions).toContain("zip");

    await files.setTypeRules(admin, { ...overview.rules, customExtensions: ["csv", "dwg"] });
    const afterAdd = h.audit.named("file.rules.changed");
    expect(afterAdd[afterAdd.length - 1]?.attributes).toMatchObject({
      custom_extensions_added_count: 2,
      custom_extensions_removed_count: 0,
      custom_extensions_count: 2,
    });
    const addDetails = h.audit.named("file.rules.custom_extensions.changed");
    expect(addDetails[addDetails.length - 1]?.attributes).toMatchObject({
      change: "added",
      values: "csv,dwg",
      part: 1,
      parts: 1,
    });

    // Saving unchanged custom extensions emits zero detail events
    const detailCountBeforeNoop = h.audit.named("file.rules.custom_extensions.changed").length;
    await files.setTypeRules(admin, { ...overview.rules, customExtensions: ["csv", "dwg"] });
    expect(h.audit.named("file.rules.custom_extensions.changed")).toHaveLength(detailCountBeforeNoop);

    // Literal "none" custom extension is recorded unambiguously
    await files.setTypeRules(admin, { ...overview.rules, customExtensions: ["csv", "none"] });
    const swapSummary = h.audit.named("file.rules.changed").at(-1)!;
    expect(swapSummary.attributes).toMatchObject({
      custom_extensions_added_count: 1,
      custom_extensions_removed_count: 1,
      custom_extensions_count: 2,
    });
    const swapDetails = h.audit.named("file.rules.custom_extensions.changed").filter((e) => e.correlationId === swapSummary.correlationId);
    expect(swapDetails.map((e) => e.attributes)).toEqual([
      { change: "added", values: "none", part: 1, parts: 1 },
      { change: "removed", values: "dwg", part: 1, parts: 1 },
    ]);

    // P2: Test 200 sixteen-character extensions added and then all 200 removed through the REAL buildEnvelope sanitiser
    const twoHundred16Char = Array.from({ length: 200 }, (_, i) => `x${String(i).padStart(15, "0")}`);
    await files.setTypeRules(admin, { ...overview.rules, customExtensions: [] });
    const before200 = h.audit.events.length;
    await files.setTypeRules(admin, { ...overview.rules, customExtensions: twoHundred16Char });
    const addBatchEvents = h.audit.events.slice(before200);
    const beforeRemove200 = h.audit.events.length;
    await files.setTypeRules(admin, { ...overview.rules, customExtensions: [] });
    const removeBatchEvents = h.audit.events.slice(beforeRemove200);

    const sanitiseBatch = (rawEvents: typeof addBatchEvents) => rawEvents.map((ev, idx) => {
      const env = buildEnvelope(ev, {
        config: { serviceName: "portal", installationId: "inst-test", releaseRef: "test", deploymentProfile: "local" },
        crypto: h.deps.crypto,
        request: undefined,
        eventId: `01JTEST${String(idx).padStart(19, "0")}`,
        observedAt: h.clock.now(),
        durability: "durable",
      });
      // Zero attributes dropped by the real sanitiser
      expect(Object.keys(env.attributes ?? {}).length).toBe(Object.keys(ev.attributes ?? {}).length);
      return env;
    });

    const addEnvelopes = sanitiseBatch(addBatchEvents);
    const addSummary = addEnvelopes.find((e) => e.event_name === "file.rules.changed")!;
    expect(addSummary.attributes).toEqual({
      custom_extensions_added_count: 200,
      custom_extensions_removed_count: 0,
      custom_extensions_count: 200,
    });
    const addDetailEnvelopes = addEnvelopes.filter((e) => e.event_name === "file.rules.custom_extensions.changed");
    expect(addDetailEnvelopes.length).toBeGreaterThan(1);
    expect(addDetailEnvelopes.every((e) => e.correlation_id === addSummary.correlation_id)).toBe(true);
    expect(addDetailEnvelopes.every((e) => String(e.attributes?.values).length <= 128)).toBe(true);
    const recoveredAdded = addDetailEnvelopes.flatMap((e) => String(e.attributes?.values).split(","));
    expect(recoveredAdded).toEqual(twoHundred16Char);

    const removeEnvelopes = sanitiseBatch(removeBatchEvents);
    const removeSummary = removeEnvelopes.find((e) => e.event_name === "file.rules.changed")!;
    expect(removeSummary.attributes).toEqual({
      custom_extensions_added_count: 0,
      custom_extensions_removed_count: 200,
      custom_extensions_count: 0,
    });
    const removeDetailEnvelopes = removeEnvelopes.filter((e) => e.event_name === "file.rules.custom_extensions.changed");
    expect(removeDetailEnvelopes.every((e) => e.correlation_id === removeSummary.correlation_id)).toBe(true);
    expect(removeDetailEnvelopes.every((e) => String(e.attributes?.values).length <= 128)).toBe(true);
    const recoveredRemoved = removeDetailEnvelopes.flatMap((e) => String(e.attributes?.values).split(","));
    expect(recoveredRemoved).toEqual(twoHundred16Char);

    // Restore ["csv", "dwg"] for the upload assertions below
    await files.setTypeRules(admin, { ...overview.rules, customExtensions: ["csv", "dwg"] });

    // Live UploadPolicy exposes documentExtensions (including custom), audioExtensions (no custom), and customExtensions
    const listed = await files.list(owner, orderPublicId, {});
    expect(listed.uploadPolicy?.customExtensions).toEqual(["csv", "dwg"]);
    expect(listed.uploadPolicy?.documentExtensions).toEqual(expect.arrayContaining(["pdf", "csv", "dwg"]));
    expect(listed.uploadPolicy?.audioExtensions).not.toContain("csv");
    expect(listed.uploadPolicy?.audioExtensions).not.toContain("dwg");

    // Unrestricted document task slot offers and accepts custom extensions end-to-end;
    // named-type document task slot excludes custom extensions.
    extraSlots = [
      { key: "any_doc", kind: "document", label: "Any document", maxCount: 5, allowedTypes: [] },
      { key: "pdf_only", kind: "document", label: "PDF only", maxCount: 5, allowedTypes: ["pdf"] },
    ];
    const safeCsv = Buffer.from("name,reference\nZeus Greene,RPCUS-ZEUGREE-A1B2C3D4\n");
    const unrestrictedPlan = await files.beginUpload(owner, orderPublicId, {
      category: "supporting", visibility: "customer_visible", slotKey: "any_doc", statusKey: "intake",
    });
    expect(unrestrictedPlan.rules.customExtensions).toEqual(["csv", "dwg"]);
    const stagedUnrestricted = await files.stageUpload("slot-ledger.csv", Readable.from([safeCsv]), unrestrictedPlan.rules);
    try {
      const committed = await files.commitUpload(owner, unrestrictedPlan, stagedUnrestricted);
      expect(committed.extension).toBe("csv");
      expect(committed.contentType).toBe("application/octet-stream");
    } finally {
      await files.cleanUpload(stagedUnrestricted);
    }

    const restrictedPlan = await files.beginUpload(owner, orderPublicId, {
      category: "supporting", visibility: "customer_visible", slotKey: "pdf_only", statusKey: "intake",
    });
    expect(restrictedPlan.rules.customExtensions).toEqual([]);
    await expect(files.stageUpload("slot-ledger.csv", Readable.from([safeCsv]), restrictedPlan.rules))
      .rejects.toMatchObject({ reasonCode: "FILE_TYPE_DISABLED" });
    extraSlots = [];

    // Safe custom document upload succeeds as application/octet-stream
    const plan = await files.beginUpload(owner, orderPublicId, { category: "supporting", visibility: "customer_visible" });
    const staged = await files.stageUpload("ledger.csv", Readable.from([safeCsv]), plan.rules);
    try {
      const committed = await files.commitUpload(owner, plan, staged);
      expect(committed.extension).toBe("csv");
      expect(committed.contentType).toBe("application/octet-stream");
    } finally {
      await files.cleanUpload(staged);
    }

    // Dangerous executable / HTML bytes disguised as .csv are rejected
    await expect(files.stageUpload("bad.csv", Readable.from([Buffer.from("MZ\x90\x00executable", "latin1")]), plan.rules))
      .rejects.toMatchObject({ reasonCode: "FILE_TYPE_MISMATCH" });
    await expect(files.stageUpload("bad.csv", Readable.from([Buffer.from("<html><script>alert(1)</script></html>")]), plan.rules))
      .rejects.toMatchObject({ reasonCode: "FILE_TYPE_MISMATCH" });

    // Custom extensions are never allowed on audio recordings
    const audioPlan = await files.beginUpload(owner, orderPublicId, {
      category: "supporting",
      visibility: "customer_visible",
      source: "recording",
    });
    expect(audioPlan.rules.customExtensions).toEqual([]);
    await expect(files.stageUpload("ledger.csv", Readable.from([safeCsv]), audioPlan.rules))
      .rejects.toMatchObject({ reasonCode: "FILE_TYPE_DISABLED" });
  });
});
