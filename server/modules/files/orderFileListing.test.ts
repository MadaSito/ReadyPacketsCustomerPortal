import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestDeps, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { DomainError } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { SessionPrincipal } from "../../core/types.js";
import { setHttpState } from "../../http/requestState.js";
import { createAuditEmitter } from "../audit/emitter.js";
import { auditEvents } from "../audit/schema.js";
import { users } from "../identity/schema.js";
import { createOrdersModule } from "../orders/index.js";
import { orderGrants, orders, orderWorkflows, orderWorkflowVersions } from "../orders/schema.js";
import { STANDARD_V3_DEFINITION } from "../orders/stageModel.js";
import { fakeIdentity, insertUser, ordersTestSchema } from "../orders/testSupport.js";
import { workflowDefinitionSchema } from "../orders/workflowTypes.js";
import { exampleDocx, examplePdf, exampleWav } from "./fixtures.test-support.js";
import { registerFilesHttpRoutes } from "./http.js";
import { createFilesModule } from "./index.js";
import { filesRouter } from "./router.js";
import { fileAccessLog, fileDownloadTickets, orderFileCustomerRemovals, orderFileCustomerVersions, orderFileLocks, orderFiles } from "./schema.js";
import { createObjectStorage } from "./storage.js";

let db: TestDb;
let h: TestHarness;
let root: string;
let customer: SessionPrincipal;
let staff: SessionPrincipal;

beforeAll(async () => {
  db = await createTestDb({ schema: { ...ordersTestSchema, orderFiles, fileAccessLog, fileDownloadTickets, orderFileCustomerRemovals, orderFileCustomerVersions, orderFileLocks, auditEvents } });
  root = await mkdtemp(join(tmpdir(), "rp-order-file-list-"));
  h = createTestDeps({ db: db.db, config: { storageDir: root } });
  h.deps.storage = createObjectStorage(h.deps);
  h.deps.audit = createAuditEmitter(h.deps);
  Object.assign(h.services, { identity: fakeIdentity(h, db.db), orders: createOrdersModule(h.deps), files: createFilesModule(h.deps) });
  customer = (await insertUser(h, db.db)).principal;
  staff = (await insertUser(h, db.db, { role: "staff" })).principal;
});

afterAll(async () => {
  if (root) await rm(root, { force: true, recursive: true });
  await db?.cleanup();
});

function appFor(session: SessionPrincipal) {
  const app = express();
  app.use(express.json({ limit: "4kb" }));
  app.use((req, _res, next) => {
    setHttpState(req, { context: newRequestContext("test"), session, cspNonce: "synthetic", transport: { issue() {}, clear() {} } });
    next();
  });
  const router = express.Router();
  registerFilesHttpRoutes(router, h.services);
  app.use("/api/files", router);
  const errors: express.ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    if (error instanceof DomainError) res.status(400).json({ reason: error.reasonCode });
    else res.status(500).json({ reason: "INTERNAL" });
  };
  return app.use(errors);
}

const as = (session: SessionPrincipal) => filesRouter.createCaller({
  services: h.services, session, request: newRequestContext("test"), transport: { issue() {}, clear() {} },
});
type ListedFile = Awaited<ReturnType<ReturnType<typeof as>["list"]>>["items"][number];

const derivedPhases = Array.from({ length: 7 }, (_, index) => ({ key: `phase_${index}`, label: `Phase ${index}` }));
const derivedDefinition = workflowDefinitionSchema.parse({
  phases: derivedPhases,
  states: derivedPhases.map((phase, index) => ({
    key: `status_${index}`, phase: phase.key, label: phase.label, customerLabel: phase.label,
    tone: "info", kind: index === 0 ? "initial" : index === 6 ? "terminal" : "active",
  })),
  transitions: derivedPhases.slice(1).map((_, index) => ({
    from: `status_${index}`, to: `status_${index + 1}`, allowedBy: ["customer", "staff"], notifyCustomer: false,
  })),
});

it.each([false, true])("publishes uploads to the order library for both roles (explicit phase actions: %s)", async (explicit) => {
  const orderId = ulid();
  const statusKey = explicit ? "intake_open" : "status_0";
  const phase = explicit ? "phase_1_intake" : "phase_0";
  const [workflow] = await db.db.insert(orderWorkflows).values({
    publicId: ulid(), workflowKey: explicit ? "synthetic_explicit" : "synthetic_derived", name: "Synthetic phases",
  }).$returningId();
  const [pinned] = await db.db.insert(orderWorkflowVersions).values({
    publicId: ulid(), workflowId: workflow!.id, versionNumber: 1,
    definition: explicit ? workflowDefinitionSchema.parse(STANDARD_V3_DEFINITION) : derivedDefinition,
  }).$returningId();
  await db.db.insert(orders).values({
    publicId: orderId, reference: explicit ? "RP-A1B2-ZEUGRE-ICEQUEEN-002" : "RP-A1B2-ZEUGRE-ICEQUEEN-001",
    projectName: "Ice Queen", ownerUserId: customer.userId, workflowVersionId: pinned!.id,
    statusKey, subtotalMinor: 0, totalMinor: 0, currency: "USD",
  });

  const listInput = { orderId, limit: 25, includeVersions: false, includeDeleted: false };
  const uploadPath = `/api/files/upload/${orderId}?category=supporting&visibility=customer_visible`;
  const documentPath = uploadPath + (explicit ? `&stageKey=${phase}&intent=document` : "");
  const recordingPath = uploadPath + (explicit ? `&stageKey=${phase}&intent=recording` : "&source=recording");
  if (explicit) {
    for (const actor of [customer, staff]) {
      const refused = await request(appFor(actor)).post(uploadPath).attach("files", examplePdf(), "no-phase.pdf").expect(400);
      expect(refused.body).toEqual({ reason: "STAGE_REQUIRED" });
    }
  }
  const visible = (displayName: string, uploadedByTeam = false) => ({
    displayName, statusKey, stageKey: explicit ? phase : null, groupStageKey: phase, slotKey: null,
    category: "supporting", visibility: "customer_visible", uploadedByTeam,
  }) as const;
  const expectInBoth = async (...items: Partial<ListedFile>[]) => {
    for (const actor of [customer, staff]) {
      const page = await as(actor).list(listInput);
      expect(page.stageUploadsRequired).toBe(explicit);
      expect(page.phases).toEqual(expect.arrayContaining([expect.objectContaining({ key: phase })]));
      expect(page.items).toHaveLength(items.length);
      expect(page.items).toEqual(expect.arrayContaining(items.map((item) => expect.objectContaining(item))));
      for (const file of page.items) expect(file).not.toHaveProperty("uploadedByUserId");
    }
  };

  const pdf = examplePdf();
  const customerUpload = await request(appFor(customer)).post(documentPath).attach("files", pdf, "customer.pdf").expect(200);
  expect(customerUpload.body.results).toMatchObject([{ outcome: "completed", file: { displayName: "customer.pdf" } }]);
  await expectInBoth(visible("customer.pdf"));
  const recording = await request(appFor(customer)).post(recordingPath).attach("files", exampleWav(8000), "captured.wav").expect(200);
  expect(recording.body.results).toMatchObject([{ outcome: "completed", file: { conversionState: "converting" } }]);
  await expectInBoth(visible("customer.pdf"), { ...visible("captured.wav"), conversionState: "converting" });
  const staffUpload = await request(appFor(staff)).post(documentPath).attach("files", pdf, "staff.pdf").expect(200);
  expect(staffUpload.body.results).toMatchObject([{ outcome: "completed", file: { displayName: "staff.pdf" } }]);
  const published = [visible("customer.pdf"), { ...visible("captured.wav"), conversionState: "converting" }, visible("staff.pdf", true)] as const;
  await expectInBoth(...published);

  // Different status in a later phase; the original documents and recording stay in the order-wide library.
  await db.db.update(orders).set({ statusKey: explicit ? "in_progress" : "status_1" }).where(eq(orders.publicId, orderId));
  await expectInBoth(...published);
  for (const actor of [customer, staff]) {
    const { ticket } = await as(actor).issueDownloadTicket({ fileId: staffUpload.body.results[0].file.publicId });
    const downloaded = await request(appFor(actor)).post("/api/files/download").send({ ticket }).expect(200);
    expect(downloaded.headers["content-disposition"]).toMatch(/^attachment;/u);
    expect(downloaded.body).toEqual(pdf);
  }

  if (!explicit) {
    // Changing the account role after publication does not change provenance.
    await db.db.update(users).set({ role: "customer" }).where(eq(users.id, staff.userId));
    try {
      expect((await as(customer).list(listInput)).items).toEqual(expect.arrayContaining([
        expect.objectContaining(visible("staff.pdf", true)),
      ]));
    } finally {
      await db.db.update(users).set({ role: "staff" }).where(eq(users.id, staff.userId));
    }
    const word = exampleDocx("a".repeat(213 * 1024 - exampleDocx("").length));
    const accepted = await request(appFor(customer)).post(documentPath).attach("files", word, "supporting.docx").expect(200);
    expect(accepted.body.results).toMatchObject([{ outcome: "completed", file: { displayName: "supporting.docx", size: 213 * 1024 } }]);
    const malformed = Buffer.concat([exampleDocx("a".repeat(220_000)), Buffer.from("trailing bytes")]);
    const refusal = await request(appFor(customer)).post(documentPath).attach("files", malformed, "invalid.docx").expect(200);
    expect(refusal.body.results).toMatchObject([{ outcome: "refused", reason: "FILE_TYPE_MISMATCH",
      message: "The file contents do not match an approved file type and extension." }]);
  }
});

it("returns server-owned phaseLabel and per-caller uploadedByLabel with no staff identity leak and shared-order privacy (F2/F3)", async () => {
  const owner = await insertUser(h, db.db, { role: "customer" });
  const contributor = await insertUser(h, db.db, { role: "customer" });
  const viewer = await insertUser(h, db.db, { role: "customer" });
  const staffMember = await insertUser(h, db.db, { role: "staff" });
  const adminMember = await insertUser(h, db.db, { role: "admin" });
  for (const [u, label] of [
    [owner, "Zeus Greene"],
    [contributor, "Sample Contributor"],
    [viewer, "Sample Viewer"],
    [staffMember, "Sample Staff"],
    [adminMember, "Sample Admin"],
  ] as const) {
    await db.db.update(users).set({ nameEnc: h.deps.crypto.encrypt(label, `users.name:${u.publicId}`) }).where(eq(users.id, u.id));
  }

  const futureStageKey = (STANDARD_V3_DEFINITION.stages ?? []).at(-1)!.key;
  const customV3 = workflowDefinitionSchema.parse({
    ...STANDARD_V3_DEFINITION,
    stages: (STANDARD_V3_DEFINITION.stages ?? []).map((s) => {
      if (s.key === "phase_1_intake") return { ...s, staffLabel: "Staff Intake Desk", customerLabel: "Customer Initial Pitch" };
      if (s.key === futureStageKey) return { ...s, staffLabel: "Hidden Future Staff Stage", customerLabel: "Hidden Future Customer Stage" };
      return s;
    }),
  });
  const [workflow] = await db.db.insert(orderWorkflows).values({
    publicId: ulid(), workflowKey: "order_files_list", name: "Order Files List Test",
  }).$returningId();
  const [pinned] = await db.db.insert(orderWorkflowVersions).values({
    publicId: ulid(), workflowId: workflow!.id, versionNumber: 1, definition: customV3,
  }).$returningId();
  const orderId = ulid();
  const [insertedOrder] = await db.db.insert(orders).values({
    publicId: orderId, reference: "RP-F2F3-ZEUGRE-PROJA-001",
    projectName: "Synthetic Shared Order", ownerUserId: owner.id, workflowVersionId: pinned!.id,
    statusKey: "intake_open", subtotalMinor: 0, totalMinor: 0, currency: "USD",
  }).$returningId();

  // Active contributor and viewer grants on the shared order.
  for (const [member, role] of [[contributor, "contributor"], [viewer, "viewer"]] as const) {
    const grantPublicId = ulid();
    await db.db.insert(orderGrants).values({
      publicId: grantPublicId,
      orderId: insertedOrder!.id,
      grantedByUserId: owner.id,
      granteeUserId: member.id,
      inviteeEmailEnc: h.deps.crypto.encrypt(member.email, `order_grants.invitee_email:${grantPublicId}`),
      inviteeEmailIndex: h.deps.crypto.blindIndex(member.email, "order_grants.invitee_email"),
      role,
      status: "active",
      acceptedAt: new Date(),
    });
  }

  const baseUpload = `/api/files/upload/${orderId}?category=supporting&visibility=customer_visible&stageKey=phase_1_intake&intent=document`;
  const pdf = examplePdf();
  await request(appFor(owner.principal)).post(baseUpload).attach("files", pdf, "owner-file.pdf").expect(200);
  await request(appFor(contributor.principal)).post(baseUpload).attach("files", pdf, "contrib-file.pdf").expect(200);
  await request(appFor(staffMember.principal)).post(baseUpload).attach("files", pdf, "staff-file.pdf").expect(200);
  const adminUp = await request(appFor(adminMember.principal))
    .post(`/api/files/upload/${orderId}?category=deliverable&visibility=customer_visible&stageKey=phase_1_intake&intent=document`)
    .attach("files", pdf, "admin-deliverable.pdf").expect(200);
  expect(adminUp.body.results[0]?.outcome).toBe("completed");

  // Converted audio row derived from staffMember's original upload inherits original provenance.
  const audioOriginal = await request(appFor(staffMember.principal))
    .post(`/api/files/upload/${orderId}?category=supporting&visibility=customer_visible&stageKey=phase_1_intake&intent=recording`)
    .attach("files", exampleWav(8000), "team-note.wav").expect(200);
  const audioOriginalId = audioOriginal.body.results[0].file.publicId as string;
  const convertedPublicId = ulid();
  await db.db.insert(orderFiles).values({
    publicId: convertedPublicId,
    logicalPublicId: ulid(),
    orderId: insertedOrder!.id,
    orderPublicId: orderId,
    ownerUserId: owner.id,
    statusKey: "intake_open",
    stageKey: "phase_1_intake",
    derivedFromPublicId: audioOriginalId,
    uploadedByUserId: staffMember.id,
    storageKey: `synthetic/${convertedPublicId}`,
    displayNameEnc: h.deps.crypto.encrypt("team-note.webm", `order_files.display_name:${convertedPublicId}`),
    category: "supporting",
    visibility: "customer_visible",
    byteSize: 128,
    sha256: "a".repeat(64),
    contentType: "audio/webm",
    extension: "webm",
    version: 1,
  });

  // Unphased file without a durable file.uploaded audit event (e.g. legacy/imported) -> "No phase" and "Not recorded".
  const legacyPublicId = ulid();
  await db.db.insert(orderFiles).values({
    publicId: legacyPublicId,
    logicalPublicId: ulid(),
    orderId: insertedOrder!.id,
    orderPublicId: orderId,
    ownerUserId: owner.id,
    statusKey: "intake_open",
    stageKey: null,
    uploadedByUserId: staffMember.id,
    storageKey: `synthetic/${legacyPublicId}`,
    displayNameEnc: h.deps.crypto.encrypt("legacy-import.pdf", `order_files.display_name:${legacyPublicId}`),
    category: "deliverable",
    visibility: "customer_visible",
    byteSize: 64,
    sha256: "b".repeat(64),
    contentType: "application/pdf",
    extension: "pdf",
    version: 1,
  });

  // Non-viewable future stage file: customers must receive "No phase" (never the future stage's label), staff receive staffLabel (C2).
  const futureFileId = ulid();
  await db.db.insert(orderFiles).values({
    publicId: futureFileId,
    logicalPublicId: ulid(),
    orderId: insertedOrder!.id,
    orderPublicId: orderId,
    ownerUserId: owner.id,
    statusKey: "intake_open",
    stageKey: futureStageKey,
    uploadedByUserId: staffMember.id,
    storageKey: `synthetic/${futureFileId}`,
    displayNameEnc: h.deps.crypto.encrypt("future-stage.pdf", `order_files.display_name:${futureFileId}`),
    category: "deliverable",
    visibility: "customer_visible",
    byteSize: 64,
    sha256: "c".repeat(64),
    contentType: "application/pdf",
    extension: "pdf",
    version: 1,
  });

  // Synthetic audit-event helpers for C3 (multi-event), C4 (unresolvable uploader name), and C5 (system + api_key actorRole).
  const [templateAudit] = await db.db.select().from(auditEvents)
    .where(eq(auditEvents.orderPublicId, orderId)).limit(1);
  expect(templateAudit).toBeDefined();
  const insertAuditUpload = async (filePublicId: string, actorRole: string, actorUserId: number | null) => {
    const { id: _ignored, ...base } = templateAudit!;
    const eid = ulid();
    await db.db.insert(auditEvents).values({
      ...base,
      eventId: eid,
      eventName: "file.uploaded",
      outcome: "completed",
      durability: "durable",
      resourceType: "file",
      resourcePublicId: filePublicId,
      orderPublicId: orderId,
      actorRole,
      actorUserId,
    });
  };
  const insertSyntheticFile = async (displayName: string, uploadedByUserId: number) => {
    const pid = ulid();
    await db.db.insert(orderFiles).values({
      publicId: pid,
      logicalPublicId: ulid(),
      orderId: insertedOrder!.id,
      orderPublicId: orderId,
      ownerUserId: owner.id,
      statusKey: "intake_open",
      stageKey: "phase_1_intake",
      uploadedByUserId,
      storageKey: `synthetic/${pid}`,
      displayNameEnc: h.deps.crypto.encrypt(displayName, `order_files.display_name:${pid}`),
      category: "deliverable",
      visibility: "customer_visible",
      byteSize: 64,
      sha256: "d".repeat(64),
      contentType: "application/pdf",
      extension: "pdf",
      version: 1,
    });
    return pid;
  };

  // C3: multiple durable completed file.uploaded events for one file -> deterministic earliest label + uploadedByTeam=true if ANY is team.
  const multiEventId = await insertSyntheticFile("multi-event.pdf", owner.id);
  await insertAuditUpload(multiEventId, "customer", owner.id);
  await insertAuditUpload(multiEventId, "staff", staffMember.id);

  // C4: unresolvable uploader id -> truthful fallback "Team member" / "Customer" (never "Deleted account").
  const missingStaffId = await insertSyntheticFile("unresolvable-team.pdf", staffMember.id);
  await insertAuditUpload(missingStaffId, "staff", 999999);
  const missingCustomerId = await insertSyntheticFile("unresolvable-customer.pdf", owner.id);
  await insertAuditUpload(missingCustomerId, "customer", 999998);

  // C5: non-human actor roles ("system" and "api_key") -> customer sees "ReadyPackets team", staff sees "Automation" / "API key", uploadedByTeam stays false.
  const systemFileId = await insertSyntheticFile("automation-output.pdf", staffMember.id);
  await insertAuditUpload(systemFileId, "system", null);
  const apiKeyFileId = await insertSyntheticFile("api-key-output.pdf", staffMember.id);
  await insertAuditUpload(apiKeyFileId, "api_key", null);

  const byName = (items: ListedFile[]) => new Map(items.map((item) => [item.displayName, item]));

  // Owner view: customerLabel, "You" for own, "Order member" for contributor, "ReadyPackets team" for staff/admin/converted audio/system/api_key, "Not recorded" for missing provenance.
  const ownerPage = await as(owner.principal).list({ orderId, limit: 50 });
  const ownerMap = byName(ownerPage.items);
  expect(ownerMap.get("owner-file.pdf")).toMatchObject({ phaseLabel: "Customer Initial Pitch", uploadedByLabel: "You", uploadedByTeam: false });
  expect(ownerMap.get("contrib-file.pdf")).toMatchObject({ phaseLabel: "Customer Initial Pitch", uploadedByLabel: "Order member", uploadedByTeam: false });
  expect(ownerMap.get("staff-file.pdf")).toMatchObject({ phaseLabel: "Customer Initial Pitch", uploadedByLabel: "ReadyPackets team", uploadedByTeam: true });
  expect(ownerMap.get("admin-deliverable.pdf")).toMatchObject({ phaseLabel: "Customer Initial Pitch", uploadedByLabel: "ReadyPackets team", uploadedByTeam: true });
  expect(ownerMap.get("team-note.webm")).toMatchObject({ phaseLabel: "Customer Initial Pitch", uploadedByLabel: "ReadyPackets team", uploadedByTeam: true });
  expect(ownerMap.get("legacy-import.pdf")).toMatchObject({ phaseLabel: "No phase", uploadedByLabel: "Not recorded", uploadedByTeam: false });
  expect(ownerMap.get("future-stage.pdf")).toBeUndefined();
  expect(ownerMap.get("multi-event.pdf")).toMatchObject({ uploadedByLabel: "You", uploadedByTeam: true });
  expect(ownerMap.get("automation-output.pdf")).toMatchObject({ uploadedByLabel: "ReadyPackets team", uploadedByTeam: false });
  expect(ownerMap.get("api-key-output.pdf")).toMatchObject({ uploadedByLabel: "ReadyPackets team", uploadedByTeam: false });

  // Customer callers must NEVER receive staff/admin names, emails, user ids, or non-viewable stage labels anywhere in the list payload.
  const ownerSerialized = JSON.stringify(ownerPage.items);
  for (const forbidden of [
    "Sample Staff", staffMember.email, staffMember.publicId,
    "Sample Admin", adminMember.email, adminMember.publicId,
    "Sample Contributor", contributor.email,
    "Hidden Future Staff Stage", "Hidden Future Customer Stage",
  ]) {
    expect(ownerSerialized).not.toContain(forbidden);
  }

  // Contributor view: sees "You" for own upload and "Order member" for owner's upload.
  const contribMap = byName((await as(contributor.principal).list({ orderId, limit: 50 })).items);
  expect(contribMap.get("contrib-file.pdf")?.uploadedByLabel).toBe("You");
  expect(contribMap.get("owner-file.pdf")?.uploadedByLabel).toBe("Order member");
  expect(contribMap.get("staff-file.pdf")?.uploadedByLabel).toBe("ReadyPackets team");

  // Viewer view: sees "Order member" for both customer uploads and "ReadyPackets team" for team uploads.
  const viewerMap = byName((await as(viewer.principal).list({ orderId, limit: 50 })).items);
  expect(viewerMap.get("owner-file.pdf")?.uploadedByLabel).toBe("Order member");
  expect(viewerMap.get("contrib-file.pdf")?.uploadedByLabel).toBe("Order member");
  expect(viewerMap.get("staff-file.pdf")?.uploadedByLabel).toBe("ReadyPackets team");

  // Staff view: staffLabel + display name with "(Customer)" / "(Team)" markers; converted audio follows original; unknown stays "Not recorded".
  const staffMap = byName((await as(staffMember.principal).list({ orderId, limit: 50 })).items);
  expect(staffMap.get("owner-file.pdf")).toMatchObject({ phaseLabel: "Staff Intake Desk", uploadedByLabel: "Zeus Greene (Customer)" });
  expect(staffMap.get("contrib-file.pdf")).toMatchObject({ phaseLabel: "Staff Intake Desk", uploadedByLabel: "Sample Contributor (Customer)" });
  expect(staffMap.get("staff-file.pdf")).toMatchObject({ phaseLabel: "Staff Intake Desk", uploadedByLabel: "Sample Staff (Team)" });
  expect(staffMap.get("admin-deliverable.pdf")).toMatchObject({ phaseLabel: "Staff Intake Desk", uploadedByLabel: "Sample Admin (Team)" });
  expect(staffMap.get("team-note.webm")).toMatchObject({ phaseLabel: "Staff Intake Desk", uploadedByLabel: "Sample Staff (Team)" });
  expect(staffMap.get("legacy-import.pdf")).toMatchObject({ phaseLabel: "No phase", uploadedByLabel: "Not recorded" });
  expect(staffMap.get("future-stage.pdf")).toMatchObject({ phaseLabel: "Hidden Future Staff Stage" });
  expect(staffMap.get("multi-event.pdf")).toMatchObject({ uploadedByLabel: "Zeus Greene (Customer)", uploadedByTeam: true });
  expect(staffMap.get("unresolvable-team.pdf")).toMatchObject({ uploadedByLabel: "Team member", uploadedByTeam: true });
  expect(staffMap.get("unresolvable-customer.pdf")).toMatchObject({ uploadedByLabel: "Customer", uploadedByTeam: false });
  expect(staffMap.get("automation-output.pdf")).toMatchObject({ uploadedByLabel: "Automation", uploadedByTeam: false });
  expect(staffMap.get("api-key-output.pdf")).toMatchObject({ uploadedByLabel: "API key", uploadedByTeam: false });

  // C2: non-format-3 (status-mapped) file with stageKey=null resolves phaseLabel via statusStage from viewable stages,
  // and a non-viewable future status-mapped stage never leaks its label to the customer.
  const format2Def = workflowDefinitionSchema.parse({
    states: [
      { key: "draft", label: "Draft Intake", customerLabel: "Draft Intake", kind: "initial", tone: "info" },
      { key: "done", label: "Completed", customerLabel: "Completed", kind: "terminal", tone: "success" },
    ],
    transitions: [{ from: "draft", to: "done", allowedBy: ["staff", "admin"], notifyCustomer: true }],
  });
  const [wf2] = await db.db.insert(orderWorkflows).values({
    publicId: ulid(), workflowKey: "order_files_legacy", name: "Order Files Legacy Test",
  }).$returningId();
  const [pinned2] = await db.db.insert(orderWorkflowVersions).values({
    publicId: ulid(), workflowId: wf2!.id, versionNumber: 1, definition: format2Def,
  }).$returningId();
  const legacyOrderId = ulid();
  const [insertedLegacyOrder] = await db.db.insert(orders).values({
    publicId: legacyOrderId, reference: "RP-F2F3-ZEUGRE-PROJB-002",
    projectName: "Synthetic Format 2 Order", ownerUserId: owner.id, workflowVersionId: pinned2!.id,
    statusKey: "draft", subtotalMinor: 0, totalMinor: 0, currency: "USD",
  }).$returningId();
  const statusMappedId = ulid();
  await db.db.insert(orderFiles).values({
    publicId: statusMappedId,
    logicalPublicId: ulid(),
    orderId: insertedLegacyOrder!.id,
    orderPublicId: legacyOrderId,
    ownerUserId: owner.id,
    statusKey: "draft",
    stageKey: null,
    uploadedByUserId: owner.id,
    storageKey: `synthetic/${statusMappedId}`,
    displayNameEnc: h.deps.crypto.encrypt("status-mapped.pdf", `order_files.display_name:${statusMappedId}`),
    category: "supporting",
    visibility: "customer_visible",
    byteSize: 64,
    sha256: "e".repeat(64),
    contentType: "application/pdf",
    extension: "pdf",
    version: 1,
  });
  const futureStatusMappedId = ulid();
  await db.db.insert(orderFiles).values({
    publicId: futureStatusMappedId,
    logicalPublicId: ulid(),
    orderId: insertedLegacyOrder!.id,
    orderPublicId: legacyOrderId,
    ownerUserId: owner.id,
    statusKey: "done",
    stageKey: null,
    uploadedByUserId: staffMember.id,
    storageKey: `synthetic/${futureStatusMappedId}`,
    displayNameEnc: h.deps.crypto.encrypt("future-status-mapped.pdf", `order_files.display_name:${futureStatusMappedId}`),
    category: "deliverable",
    visibility: "customer_visible",
    byteSize: 64,
    sha256: "f".repeat(64),
    contentType: "application/pdf",
    extension: "pdf",
    version: 1,
  });
  const legacyOwnerMap = byName((await as(owner.principal).list({ orderId: legacyOrderId, limit: 50 })).items);
  expect(legacyOwnerMap.get("status-mapped.pdf")).toMatchObject({ phaseLabel: "Draft Intake" });
  expect(legacyOwnerMap.get("future-status-mapped.pdf")).toMatchObject({ phaseLabel: "No phase" });
  const legacyStaffMap = byName((await as(staffMember.principal).list({ orderId: legacyOrderId, limit: 50 })).items);
  expect(legacyStaffMap.get("future-status-mapped.pdf")).toMatchObject({ phaseLabel: "Completed" });

  // Changing the uploader's current role after upload does NOT alter uploadedByLabel.
  await db.db.update(users).set({ role: "staff" }).where(eq(users.id, owner.id));
  try {
    const afterRoleFlip = byName((await as(staffMember.principal).list({ orderId, limit: 50 })).items);
    expect(afterRoleFlip.get("owner-file.pdf")?.uploadedByLabel).toBe("Zeus Greene (Customer)");
  } finally {
    await db.db.update(users).set({ role: "customer" }).where(eq(users.id, owner.id));
  }

  // Public API-key provider deliverable output is NOT widened with phaseLabel or uploadedByLabel.
  const deliverables = await h.services.files.listDeliverableFiles(staffMember.principal, { orderPublicId: orderId });
  expect(deliverables.items.length).toBeGreaterThan(0);
  for (const item of deliverables.items) {
    expect(item).not.toHaveProperty("phaseLabel");
    expect(item).not.toHaveProperty("uploadedByLabel");
  }
});
