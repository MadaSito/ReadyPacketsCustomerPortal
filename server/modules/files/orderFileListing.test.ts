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
import { orders, orderWorkflows, orderWorkflowVersions } from "../orders/schema.js";
import { STANDARD_V3_DEFINITION } from "../orders/stageModel.js";
import { fakeIdentity, insertUser, ordersTestSchema } from "../orders/testSupport.js";
import { workflowDefinitionSchema } from "../orders/workflowTypes.js";
import { exampleDocx, examplePdf, exampleWav } from "./fixtures.test-support.js";
import { registerFilesHttpRoutes } from "./http.js";
import { createFilesModule } from "./index.js";
import { filesRouter } from "./router.js";
import { fileAccessLog, fileDownloadTickets, orderFileCustomerRemovals, orderFileCustomerVersions, orderFiles } from "./schema.js";
import { createObjectStorage } from "./storage.js";

let db: TestDb;
let h: TestHarness;
let root: string;
let customer: SessionPrincipal;
let staff: SessionPrincipal;

beforeAll(async () => {
  db = await createTestDb({ schema: { ...ordersTestSchema, orderFiles, fileAccessLog, fileDownloadTickets, orderFileCustomerRemovals, orderFileCustomerVersions, auditEvents } });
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
