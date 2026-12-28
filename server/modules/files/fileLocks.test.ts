/**
 * Increment 28.5 (R-28.5-1 through R-28.5-6): file locking across all submission paths,
 * backward/reopen auto-unlock, manual lock/unlock, phase bulk lock/unlock, FILE_LOCKED 409
 * on every mutating file path, order-level precedence, custom-extension (opaque) files,
 * and staff-only files.history. Synthetic people and data only.
 */
import { Readable } from "node:stream";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDeps, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { DomainError } from "../../core/errors.js";
import { formatHttpError } from "../../http/errors.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { AuditEventInput, SessionPrincipal } from "../../core/types.js";
import { buildEnvelope } from "../audit/envelope.js";
import { auditEvents } from "../audit/schema.js";
import { createOrdersModule, type OrdersModule } from "../orders/index.js";
import { orderPhaseLocks, orders, orderWorkflows, orderWorkflowVersions } from "../orders/schema.js";
import { STANDARD_V3_DEFINITION } from "../orders/stageModel.js";
import { fakeIdentity, insertUser, ordersTestSchema, type TestUser } from "../orders/testSupport.js";
import { DEFAULT_WORKFLOW, workflowDefinitionSchema, type WorkflowDefinition } from "../orders/workflowTypes.js";
import { exampleDocx } from "./fixtures.test-support.js";
import { createFilesModule, type FilesModule } from "./index.js";
import { FILE_LOCK_BULK_CAP } from "./locks.js";
import { filesRouter } from "./router.js";
import {
  fileAccessLog,
  fileDownloadTickets,
  filePlaybackGrants,
  orderFileCustomerRemovals,
  orderFileCustomerVersions,
  orderFileLocks,
  orderFiles,
} from "./schema.js";

let db: TestDb;
let h: TestHarness;
let files: FilesModule;
let ordersMod: OrdersModule;
let admin: TestUser;
let staff: TestUser;
let owner: TestUser;
let v3VersionId: number;
let v3NextVersionId: number;
let v3UnlockedReviewVersionId: number;
let derivedVersionId: number;

const PHASE_1 = "phase_1_intake";

const v3Definition: WorkflowDefinition = {
  ...STANDARD_V3_DEFINITION,
  states: STANDARD_V3_DEFINITION.states.map((state) =>
    state.key === "intake_open"
      ? {
          ...state,
          requirements: {
            uploads: [
              {
                key: "evidence",
                label: "Evidence",
                kind: "document",
                minCount: 1,
                maxCount: 10,
                allowedTypes: ["pdf", "docx"],
                uploadedBy: ["customer"],
              },
            ],
            acknowledgements: [],
          },
        }
      : state,
  ),
  stages: STANDARD_V3_DEFINITION.stages!.map((stage) =>
    stage.key === PHASE_1 ? { ...stage, acknowledgement: { policy: "none" } } : stage,
  ),
};

const v3NextDefinition: WorkflowDefinition = {
  ...v3Definition,
  stages: v3Definition.stages!.map((stage) =>
    stage.key === PHASE_1 ? { ...stage, progression: "next" as const } : stage,
  ),
};

const v3UnlockedReviewDefinition: WorkflowDefinition = {
  ...v3Definition,
  stages: v3Definition.stages!.map((stage) =>
    stage.key === PHASE_1 ? { ...stage, progression: "next" as const, completesOn: "customer" as const } : stage,
  ),
};

const minimalPdf = Buffer.from("%PDF-1.4\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n");
const minimalDocx = Buffer.from("504b03041400000008000000000000000000000000000000000000000000", "hex");

function principalFor(user: TestUser, overrides?: Partial<SessionPrincipal>): SessionPrincipal {
  return {
    ...user.principal,
    stepUpAt: h.clock.now(),
    ...overrides,
  };
}

function filesCaller(user: TestUser | null, overrides?: Partial<SessionPrincipal>) {
  return filesRouter.createCaller({
    services: h.services,
    session: user ? principalFor(user, overrides) : null,
    request: newRequestContext("test"),
    transport: { issue() {}, clear() {} },
  });
}

function validateEnvelope(ev: AuditEventInput) {
  return buildEnvelope(ev, {
    config: {
      serviceName: "readypackets-test",
      installationId: "inst-test",
      releaseRef: "test",
      deploymentProfile: "local",
    },
    crypto: h.deps.crypto,
    request: undefined,
    eventId: ulid(),
    observedAt: h.clock.now(),
    durability: "durable",
  });
}

interface SeededOrder {
  id: number;
  publicId: string;
}

async function seedOrder(opts: {
  workflowVersionId?: number;
  statusKey?: string;
  lockState?: "none" | "legal_hold" | "imported_read_only" | "review";
} = {}): Promise<SeededOrder> {
  const publicId = ulid();
  const [inserted] = await db.db
    .insert(orders)
    .values({
      publicId,
      reference: publicId,
      projectName: "Zeus Greene Lock Test",
      ownerUserId: owner.id,
      workflowVersionId: opts.workflowVersionId ?? v3VersionId,
      statusKey: opts.statusKey ?? "intake_open",
      ...(opts.lockState ? { lockState: opts.lockState } : {}),
      subtotalMinor: 0,
      totalMinor: 0,
      currency: "USD",
      paymentState: "paid",
    })
    .$returningId();
  return { id: inserted!.id, publicId };
}

async function orderVersion(orderId: number): Promise<number> {
  const [row] = await db.db.select({ version: orders.version }).from(orders).where(eq(orders.id, orderId));
  return row!.version;
}

let fileSeq = 0;
async function seedFile(opts: {
  order: SeededOrder;
  stageKey?: string | null;
  statusKey?: string;
  slotKey?: string | null;
  uploader?: TestUser;
  visibility?: "customer_visible" | "staff_only";
  filename?: string;
  contentType?: string;
  extension?: string;
  deletedAt?: Date | null;
  version?: number;
  logicalPublicId?: string;
}) {
  fileSeq += 1;
  const publicId = ulid();
  const logicalPublicId = opts.logicalPublicId ?? publicId;
  const isDocx = opts.contentType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  const body = isDocx ? minimalDocx : minimalPdf;
  const filename = opts.filename ?? (isDocx ? `zeus-draft-${fileSeq}.docx` : `zeus-packet-${fileSeq}.pdf`);
  const storageKey = `synthetic/${publicId}`;
  await h.storage.put(storageKey, body);
  await db.db.insert(orderFiles).values({
    publicId,
    logicalPublicId,
    orderId: opts.order.id,
    orderPublicId: opts.order.publicId,
    ownerUserId: owner.id,
    statusKey: opts.statusKey ?? "intake_open",
    stageKey: opts.stageKey === undefined ? PHASE_1 : opts.stageKey,
    slotKey: opts.slotKey === undefined ? "evidence" : opts.slotKey,
    uploadedByUserId: (opts.uploader ?? owner).id,
    storageKey,
    displayNameEnc: h.deps.crypto.encrypt(filename, `order_files.display_name:${publicId}`),
    category: "supporting",
    visibility: opts.visibility ?? "customer_visible",
    byteSize: body.length,
    sha256: "a".repeat(64),
    contentType: opts.contentType ?? "application/pdf",
    extension: opts.extension ?? (isDocx ? "docx" : "pdf"),
    version: opts.version ?? 1,
    deletedAt: opts.deletedAt ?? null,
    createdAt: h.clock.now(),
  });
  const [stored] = await db.db.select().from(orderFiles).where(eq(orderFiles.publicId, publicId));
  return stored!;
}

async function expectFileLocked(fn: () => Promise<unknown>) {
  try {
    await fn();
    throw new Error("Expected FILE_LOCKED DomainError but call succeeded");
  } catch (err) {
    const cause = (err as { cause?: unknown })?.cause ?? err;
    expect(cause).toBeInstanceOf(DomainError);
    const domainErr = cause as DomainError;
    expect(domainErr.code).toBe("CONFLICT");
    expect(formatHttpError(domainErr, "req-test").status).toBe(409);
    expect(domainErr.reasonCode).toBe("FILE_LOCKED");
  }
}

beforeAll(async () => {
  db = await createTestDb({
    schema: {
      ...ordersTestSchema,
      orderFiles,
      fileAccessLog,
      fileDownloadTickets,
      filePlaybackGrants,
      orderFileCustomerRemovals,
      orderFileCustomerVersions,
      orderFileLocks,
      auditEvents,
    },
  });
  h = createTestDeps({ db: db.db });
  files = createFilesModule(h.deps);
  ordersMod = createOrdersModule(h.deps);
  Object.assign(h.services, { identity: fakeIdentity(h, db.db), orders: ordersMod, files });

  admin = await insertUser(h, db.db, { role: "admin" });
  staff = await insertUser(h, db.db, { role: "staff" });
  owner = await insertUser(h, db.db);

  const registerVersion = async (body: WorkflowDefinition) => {
    const [wf] = await db.db
      .insert(orderWorkflows)
      .values({ publicId: ulid(), workflowKey: `wf_${ulid().slice(-8).toLowerCase()}`, name: "Synthetic Lock WF" })
      .$returningId();
    const [ver] = await db.db
      .insert(orderWorkflowVersions)
      .values({
        publicId: ulid(),
        workflowId: wf!.id,
        versionNumber: 1,
        createdByUserId: admin.id,
        definition: workflowDefinitionSchema.parse(body),
      })
      .$returningId();
    return ver!.id;
  };

  v3VersionId = await registerVersion(v3Definition);
  v3NextVersionId = await registerVersion(v3NextDefinition);
  v3UnlockedReviewVersionId = await registerVersion(v3UnlockedReviewDefinition);
  derivedVersionId = await registerVersion(DEFAULT_WORKFLOW);
});

afterAll(async () => {
  await db?.cleanup();
});

describe("Increment 28.5 — Auto-lock on all submission paths (R-28.5-1)", () => {
  it("auto-locks phase files on orders.stages.submit in the same tx with per-file + summary audit events sharing correlationId", async () => {
    h.audit.events.length = 0;
    const order = await seedOrder();
    const f1 = await seedFile({ order, filename: "one.pdf" });
    const f2 = await seedFile({ order, filename: "two.pdf" });
    const deleted = await seedFile({ order, filename: "deleted.pdf", deletedAt: new Date() });

    await ordersMod.stages.submit(principalFor(owner), {
      orderId: order.publicId,
      stageKey: PHASE_1,
      expectedVersion: await orderVersion(order.id),
    });

    const lockRows = await db.db
      .select()
      .from(orderFileLocks)
      .where(eq(orderFileLocks.orderId, order.id));
    expect(lockRows.map((r) => r.logicalPublicId).sort()).toEqual([f1.logicalPublicId, f2.logicalPublicId].sort());
    expect(lockRows.every((r) => r.source === "auto_submission")).toBe(true);
    expect(lockRows.find((r) => r.logicalPublicId === deleted.logicalPublicId)).toBeUndefined();

    const lockEvents = h.audit.events.filter((e) => e.eventName === "file.locked");
    const summaryEvents = h.audit.events.filter((e) => e.eventName === "file.phase.auto_locked");
    expect(lockEvents).toHaveLength(2);
    expect(summaryEvents).toHaveLength(1);
    const corrId = summaryEvents[0]!.correlationId;
    expect(corrId).toBeTruthy();
    expect(lockEvents.every((e) => e.correlationId === corrId && e.actor?.role === "system")).toBe(true);
    expect(summaryEvents[0]!.actor?.role).toBe("system");
    expect(summaryEvents[0]!.attributes?.locked_count).toBe(2);

    for (const ev of [...lockEvents, ...summaryEvents]) {
      expect(() => validateEnvelope(ev as AuditEventInput)).not.toThrow();
    }
  });

  it("auto-locks phase files on orders.stages.next", async () => {
    const order = await seedOrder({ workflowVersionId: v3NextVersionId });
    const f1 = await seedFile({ order });

    await ordersMod.stages.next(principalFor(owner), {
      orderId: order.publicId,
      stageKey: PHASE_1,
      expectedVersion: await orderVersion(order.id),
    });

    const [lockRow] = await db.db
      .select()
      .from(orderFileLocks)
      .where(eq(orderFileLocks.orderId, order.id));
    expect(lockRow?.logicalPublicId).toBe(f1.logicalPublicId);
    expect(lockRow?.source).toBe("auto_submission");
  });

  it("auto-locks phase files on forward orders.transition for both format-3 and derived/format-2 workflows", async () => {
    // Format-3 workflow (staff forward transition OUT of phase_1_intake: in_review -> in_progress)
    const v3Order = await seedOrder({ workflowVersionId: v3VersionId, statusKey: "in_review" });
    const v3File = await seedFile({ order: v3Order, stageKey: PHASE_1 });
    await ordersMod.orders.transition(principalFor(staff), {
      orderId: v3Order.publicId,
      expectedVersion: await orderVersion(v3Order.id),
      toStatus: "in_progress",
      note: "Staff advances out of intake phase",
    });
    const [v3Lock] = await db.db.select().from(orderFileLocks).where(eq(orderFileLocks.orderId, v3Order.id));
    expect(v3Lock?.logicalPublicId).toBe(v3File.logicalPublicId);
    expect(v3Lock?.source).toBe("auto_submission");

    // Derived/format-2 workflow (DEFAULT_WORKFLOW: submitted -> in_review)
    const dOrder = await seedOrder({ workflowVersionId: derivedVersionId, statusKey: "submitted" });
    const dFile = await seedFile({ order: dOrder, statusKey: "submitted", stageKey: "submitted", slotKey: null });
    await ordersMod.orders.transition(principalFor(staff), {
      orderId: dOrder.publicId,
      expectedVersion: await orderVersion(dOrder.id),
      toStatus: "in_review",
      note: "Advance derived workflow",
    });
    const [dLock] = await db.db.select().from(orderFileLocks).where(eq(orderFileLocks.orderId, dOrder.id));
    expect(dLock?.logicalPublicId).toBe(dFile.logicalPublicId);
    expect(dLock?.source).toBe("auto_submission");
  });

  it("auto-locks on forward transitionAsSystem and applyStatusInTx (override), but NOT on cancellation", async () => {
    // transitionAsSystem (awaiting_payment -> intake_open has allowedBy: ["staff", "admin", "api"])
    const sysOrder = await seedOrder({ workflowVersionId: v3VersionId, statusKey: "awaiting_payment" });
    const sysFile = await seedFile({
      order: sysOrder,
      statusKey: "awaiting_payment",
      stageKey: null,
      slotKey: null,
    });
    await ordersMod.orders.transitionAsSystem({
      orderPublicId: sysOrder.publicId,
      expectedVersion: await orderVersion(sysOrder.id),
      toStatus: "intake_open",
      note: "System payment confirmed",
      correlationId: ulid(),
    });
    const [sysLock] = await db.db.select().from(orderFileLocks).where(eq(orderFileLocks.orderId, sysOrder.id));
    expect(sysLock?.logicalPublicId).toBe(sysFile.logicalPublicId);
    expect(sysLock?.source).toBe("auto_submission");

    // applyStatusInTx override OUT of phase_1_intake (intake_open -> in_progress)
    const ovOrder = await seedOrder({ workflowVersionId: v3VersionId, statusKey: "intake_open" });
    const ovFile = await seedFile({ order: ovOrder, stageKey: PHASE_1 });
    await db.db.transaction(async (tx) => {
      await ordersMod.orders.applyStatusInTx(tx, {
        principal: principalFor(admin),
        actor: "admin",
        orderId: ovOrder.id,
        toStatus: "in_progress",
        mode: "override",
        reasonCode: "ADMIN_OVERRIDE",
        overrideReason: "Administrator forward override test",
      });
    });
    const [ovLock] = await db.db.select().from(orderFileLocks).where(eq(orderFileLocks.orderId, ovOrder.id));
    expect(ovLock?.logicalPublicId).toBe(ovFile.logicalPublicId);
    expect(ovLock?.source).toBe("auto_submission");

    // Cancel must NOT auto-lock
    const cancelOrder = await seedOrder({ workflowVersionId: derivedVersionId, statusKey: "submitted" });
    await seedFile({ order: cancelOrder, statusKey: "submitted", stageKey: "submitted", slotKey: null });
    await ordersMod.orders.transition(principalFor(staff), {
      orderId: cancelOrder.publicId,
      expectedVersion: await orderVersion(cancelOrder.id),
      toStatus: "canceled",
      note: "Cancel order test",
    });
    const cancelLocks = await db.db.select().from(orderFileLocks).where(eq(orderFileLocks.orderId, cancelOrder.id));
    expect(cancelLocks).toHaveLength(0);
  });
});

describe("Increment 28.5 — Backward move & reopen auto-unlock (R-28.5-4) and later uploads (R-28.5-5)", () => {
  it("lifts auto_submission locks on stages.reopen while preserving manual locks, and re-applies on next submit", async () => {
    const order = await seedOrder();
    const autoFile = await seedFile({ order, filename: "auto.pdf" });
    const manualFile = await seedFile({ order, filename: "manual.pdf" });

    await ordersMod.stages.submit(principalFor(owner), {
      orderId: order.publicId,
      stageKey: PHASE_1,
      expectedVersion: await orderVersion(order.id),
    });
    await filesCaller(staff).lock({ orderPublicId: order.publicId, filePublicId: manualFile.publicId });

    h.audit.events.length = 0;
    await ordersMod.stages.reopen(principalFor(admin), {
      orderId: order.publicId,
      stageKey: PHASE_1,
      reason: "Need corrected upload from customer",
      confirm: true,
      expectedVersion: await orderVersion(order.id),
    });

    const afterReopen = await db.db
      .select()
      .from(orderFileLocks)
      .where(eq(orderFileLocks.orderId, order.id));
    expect(afterReopen).toHaveLength(1);
    expect(afterReopen[0]!.logicalPublicId).toBe(manualFile.logicalPublicId);
    expect(afterReopen[0]!.source).toBe("manual");

    const unlockSummary = h.audit.events.find((e) => e.eventName === "file.phase.auto_unlocked");
    expect(unlockSummary).toBeDefined();
    expect(unlockSummary!.attributes?.unlocked_count).toBe(1);
    expect(unlockSummary!.attributes?.manual_preserved_count).toBe(1);
    expect(() => validateEnvelope(unlockSummary as AuditEventInput)).not.toThrow();

    await ordersMod.stages.submit(principalFor(owner), {
      orderId: order.publicId,
      stageKey: PHASE_1,
      expectedVersion: await orderVersion(order.id),
    });
    const afterResubmit = await db.db
      .select()
      .from(orderFileLocks)
      .where(eq(orderFileLocks.orderId, order.id));
    expect(afterResubmit).toHaveLength(2);
    expect(afterResubmit.find((r) => r.logicalPublicId === autoFile.logicalPublicId)?.source).toBe("auto_submission");
    expect(afterResubmit.find((r) => r.logicalPublicId === manualFile.logicalPublicId)?.source).toBe("manual");
  });

  it("lifts auto_submission locks on stages.review changes_requested (unlocked phase) and on backward status override", async () => {
    const order = await seedOrder({ workflowVersionId: v3UnlockedReviewVersionId });
    const f1 = await seedFile({ order, filename: "one.pdf" });
    const f2 = await seedFile({ order, filename: "two.pdf" });
    await ordersMod.stages.submit(principalFor(owner), {
      orderId: order.publicId,
      stageKey: PHASE_1,
      expectedVersion: await orderVersion(order.id),
    });
    await filesCaller(staff).lock({ orderPublicId: order.publicId, filePublicId: f2.publicId });

    await ordersMod.stages.review(principalFor(staff), {
      orderId: order.publicId,
      stageKey: PHASE_1,
      outcome: "changes_requested",
      note: "Please revise uploaded files",
      expectedVersion: await orderVersion(order.id),
    });
    const locksAfterReview = await db.db
      .select()
      .from(orderFileLocks)
      .where(eq(orderFileLocks.orderId, order.id));
    expect(locksAfterReview.map((r) => [r.logicalPublicId, r.source])).toEqual([[f2.logicalPublicId, "manual"]]);

    // Re-submit (moves to in_review) and then move backward via admin override
    await ordersMod.stages.submit(principalFor(owner), {
      orderId: order.publicId,
      stageKey: PHASE_1,
      expectedVersion: await orderVersion(order.id),
    });
    expect(
      (await db.db.select().from(orderFileLocks).where(eq(orderFileLocks.orderId, order.id))).length,
    ).toBe(2);

    await db.db.transaction(async (tx) => {
      await ordersMod.orders.applyStatusInTx(tx, {
        principal: principalFor(admin),
        actor: "admin",
        orderId: order.id,
        toStatus: "intake_open",
        mode: "override",
        reasonCode: "ADMIN_OVERRIDE",
        overrideReason: "Move order back to intake phase",
      });
    });
    const locksAfterBack = await db.db
      .select()
      .from(orderFileLocks)
      .where(eq(orderFileLocks.orderId, order.id));
    expect(locksAfterBack.map((r) => [r.logicalPublicId, r.source])).toEqual([[f2.logicalPublicId, "manual"]]);
    expect(locksAfterBack.find((r) => r.logicalPublicId === f1.logicalPublicId)).toBeUndefined();
  });

  it("does NOT auto-lock files added later to an already-submitted phase (R-28.5-5)", async () => {
    const order = await seedOrder();
    await seedFile({ order, filename: "initial.pdf" });
    await ordersMod.stages.submit(principalFor(owner), {
      orderId: order.publicId,
      stageKey: PHASE_1,
      expectedVersion: await orderVersion(order.id),
    });

    const upload = await files.beginUpload(principalFor(staff), order.publicId, {
      category: "supporting",
      visibility: "customer_visible",
      stageKey: PHASE_1,
      intent: "document",
    });
    const staged = await files.stageUpload("added-later.docx", Readable.from([exampleDocx("Added later")]), upload.rules);
    const committed = await files.commitUpload(principalFor(staff), upload, staged);

    const lockRows = await db.db
      .select()
      .from(orderFileLocks)
      .where(eq(orderFileLocks.orderId, order.id));
    expect(lockRows.find((r) => r.logicalPublicId === committed.logicalPublicId)).toBeUndefined();

    const res = await filesCaller(staff).lockPhase({ orderPublicId: order.publicId, stageKey: PHASE_1 });
    expect(res.lockedCount).toBe(1);
    expect(res.promotedCount).toBe(1);
    expect(res.alreadyLockedCount).toBe(0);
  });
});

describe("Increment 28.5 — Manual lock/unlock, phase bulk, and RBAC (R-28.5-2)", () => {
  it("enforces files.manage for lock, admin-only for unlock, idempotency, and phase bulk cap", async () => {
    const order = await seedOrder();
    const f1 = await seedFile({ order, filename: "a.pdf" });
    const f2 = await seedFile({ order, filename: "b.pdf" });

    // Customer cannot lock or unlock
    await expect(filesCaller(owner).lock({ orderPublicId: order.publicId, filePublicId: f1.publicId })).rejects.toThrow();
    await expect(filesCaller(owner).unlock({ orderPublicId: order.publicId, filePublicId: f1.publicId })).rejects.toThrow();

    // Staff can lock (idempotent)
    const first = await filesCaller(staff).lock({ orderPublicId: order.publicId, filePublicId: f1.publicId });
    expect(first.locked).toBe(true);
    expect(first.alreadyLocked).toBe(false);
    expect(first.source).toBe("manual");

    const second = await filesCaller(staff).lock({ orderPublicId: order.publicId, filePublicId: f1.publicId });
    expect(second.alreadyLocked).toBe(true);

    // Staff cannot unlock (admin-only!)
    await expect(filesCaller(staff).unlock({ orderPublicId: order.publicId, filePublicId: f1.publicId })).rejects.toThrow();

    // Admin can unlock (idempotent)
    const u1 = await filesCaller(admin).unlock({ orderPublicId: order.publicId, filePublicId: f1.publicId });
    expect(u1.locked).toBe(false);
    expect(u1.alreadyUnlocked).toBe(false);
    const u2 = await filesCaller(admin).unlock({ orderPublicId: order.publicId, filePublicId: f1.publicId });
    expect(u2.alreadyUnlocked).toBe(true);

    // Phase bulk lock & unlock
    h.audit.events.length = 0;
    const bulkLock = await filesCaller(staff).lockPhase({ orderPublicId: order.publicId, stageKey: PHASE_1 });
    expect(bulkLock.lockedCount).toBe(2);
    expect(bulkLock.items).toHaveLength(2);
    expect(bulkLock.items.map((r) => r.filePublicId).sort()).toEqual([f1.publicId, f2.publicId].sort());
    const phaseLockEvent = h.audit.events.find((e) => e.eventName === "file.phase.locked");
    expect(phaseLockEvent).toBeDefined();
    expect(() => validateEnvelope(phaseLockEvent as AuditEventInput)).not.toThrow();

    // Staff cannot unlockPhase
    await expect(filesCaller(staff).unlockPhase({ orderPublicId: order.publicId, stageKey: PHASE_1 })).rejects.toThrow();

    // Admin can unlockPhase
    h.audit.events.length = 0;
    const bulkUnlock = await filesCaller(admin).unlockPhase({ orderPublicId: order.publicId, stageKey: PHASE_1 });
    expect(bulkUnlock.unlockedCount).toBe(2);
    const phaseUnlockEvent = h.audit.events.find((e) => e.eventName === "file.phase.unlocked");
    expect(phaseUnlockEvent).toBeDefined();
    expect(() => validateEnvelope(phaseUnlockEvent as AuditEventInput)).not.toThrow();

    expect(FILE_LOCK_BULK_CAP).toBe(100);
  });
});

describe("Increment 28.5 — FILE_LOCKED 409 on every mutating file path, precedence, opaque files, and files.history (R-28.5-6)", () => {
  it("returns FILE_LOCKED 409 across every mutating file path while allowing reads", async () => {
    const order = await seedOrder();
    const pdf = await seedFile({ order, filename: "locked.pdf" });
    const docx = await seedFile({
      order,
      filename: "locked.docx",
      contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      extension: "docx",
    });

    // Lock both manually while order is still in intake_open
    await filesCaller(staff).lock({ orderPublicId: order.publicId, filePublicId: pdf.publicId });
    await filesCaller(staff).lock({ orderPublicId: order.publicId, filePublicId: docx.publicId });

    // 1. beginUpload (versionOf) — staff & customer
    await expectFileLocked(() =>
      files.beginUpload(principalFor(staff), order.publicId, {
        category: "supporting",
        visibility: "customer_visible",
        stageKey: PHASE_1,
        intent: "document",
        versionOf: pdf.publicId,
      }),
    );
    await expectFileLocked(() =>
      files.beginUpload(principalFor(owner), order.publicId, {
        category: "supporting",
        visibility: "customer_visible",
        stageKey: PHASE_1,
        intent: "document",
        versionOf: pdf.publicId,
      }),
    );

    // 2. commitUpload (versionOf) when locked between beginUpload and commitUpload
    const unlocked = await seedFile({
      order,
      filename: "race.docx",
      contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      extension: "docx",
    });
    const auth = await files.beginUpload(principalFor(staff), order.publicId, {
      category: "supporting",
      visibility: "customer_visible",
      stageKey: PHASE_1,
      intent: "document",
      versionOf: unlocked.publicId,
    });
    const raceStaged = await files.stageUpload("race-v2.docx", Readable.from([exampleDocx("Race v2")]), auth.rules);
    await filesCaller(staff).lock({ orderPublicId: order.publicId, filePublicId: unlocked.publicId });
    await expectFileLocked(() => files.commitUpload(principalFor(staff), auth, raceStaged));

    // 3. setVisibility
    await expectFileLocked(() =>
      filesCaller(staff).setVisibility({ fileId: pdf.publicId, visibility: "staff_only" }),
    );

    // 4. setCustomerVersion
    await expectFileLocked(() =>
      filesCaller(staff).setCustomerVersion({
        orderPublicId: order.publicId,
        filePublicId: pdf.publicId,
        expectedVersion: null,
      }),
    );

    // 5. remove (staff)
    await expectFileLocked(() => filesCaller(staff).remove({ fileId: pdf.publicId }));

    // 6. customerRemove (customer)
    await expectFileLocked(() =>
      filesCaller(owner).customerRemove({
        orderPublicId: order.publicId,
        filePublicId: pdf.publicId,
        idempotencyKey: `rem-${ulid()}`,
      }),
    );

    // 7. restore (staff on deleted locked file)
    const deletedLocked = await seedFile({ order, filename: "trashed.pdf", deletedAt: new Date() });
    await db.db.insert(orderFileLocks).values({
      orderId: order.id,
      logicalPublicId: deletedLocked.logicalPublicId,
      source: "manual",
      lockedByUserId: staff.id,
      lockedAt: new Date(),
    });
    await expectFileLocked(() => filesCaller(staff).restore({ fileId: deletedLocked.publicId }));

    // 8. beginEditedVersion, saveEditedVersion & documentStatus
    await expectFileLocked(() =>
      files.beginEditedVersion(principalFor(staff), { orderPublicId: order.publicId, filePublicId: docx.publicId }),
    );
    const unlockedDocx = await seedFile({
      order,
      filename: "race.docx",
      contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      extension: "docx",
    });
    const editAuth = await files.beginEditedVersion(principalFor(staff), {
      orderPublicId: order.publicId,
      filePublicId: unlockedDocx.publicId,
    });
    const editStaged = await files.stageUpload("race-edited.docx", Readable.from([exampleDocx("Race edited")]), editAuth.rules);
    await filesCaller(staff).lock({ orderPublicId: order.publicId, filePublicId: unlockedDocx.publicId });
    await expectFileLocked(() => files.saveEditedVersion(principalFor(staff), editAuth, editStaged));
    const docStatus = await filesCaller(staff).document.status({
      orderPublicId: order.publicId,
      filePublicId: docx.publicId,
    });
    expect(docStatus.canEdit).toBe(false);

    // 9. Reads (list + download ticket) STILL succeed on locked files
    const page = await filesCaller(owner).list({ orderId: order.publicId });
    const pdfItem = page.items.find((i) => i.publicId === pdf.publicId);
    expect(pdfItem?.locked).toBe(true);
    expect(pdfItem?.lockSource).toBe("manual");
    const dl = await filesCaller(owner).issueDownloadTicket({ fileId: pdf.publicId });
    expect(dl.ticket).toBeTruthy();
  });

  it("ensures order-level lock (legal_hold) always wins over FILE_LOCKED", async () => {
    const order = await seedOrder({ lockState: "legal_hold" });
    const f1 = await seedFile({ order, filename: "held.pdf" });
    await db.db.insert(orderFileLocks).values({
      orderId: order.id,
      logicalPublicId: f1.logicalPublicId,
      source: "manual",
      lockedByUserId: staff.id,
      lockedAt: new Date(),
    });

    try {
      await filesCaller(staff).remove({ fileId: f1.publicId });
      throw new Error("Expected legal_hold error");
    } catch (err) {
      const cause = (err as { cause?: unknown })?.cause ?? err;
      expect(cause).toBeInstanceOf(DomainError);
      expect((cause as DomainError).reasonCode).not.toBe("FILE_LOCKED");
    }

    try {
      await filesCaller(owner).customerRemove({
        orderPublicId: order.publicId,
        filePublicId: f1.publicId,
        idempotencyKey: `rem-${ulid()}`,
      });
      throw new Error("Expected legal_hold error");
    } catch (err) {
      const cause = (err as { cause?: unknown })?.cause ?? err;
      expect(cause).toBeInstanceOf(DomainError);
      expect((cause as DomainError).reasonCode).not.toBe("FILE_LOCKED");
    }
  });

  it("handles custom-extension (opaque) files identically under lock and in files.history", async () => {
    const order = await seedOrder();
    const opaque = await seedFile({
      order,
      filename: "cad-plan.dwg",
      contentType: "application/octet-stream",
      extension: "dwg",
    });

    await filesCaller(staff).lock({ orderPublicId: order.publicId, filePublicId: opaque.publicId });

    await expectFileLocked(() => filesCaller(staff).remove({ fileId: opaque.publicId }));
    await expectFileLocked(() =>
      filesCaller(staff).setVisibility({ fileId: opaque.publicId, visibility: "staff_only" }),
    );
    await expectFileLocked(() =>
      files.beginUpload(principalFor(staff), order.publicId, {
        category: "supporting",
        visibility: "customer_visible",
        stageKey: PHASE_1,
        intent: "document",
        versionOf: opaque.publicId,
      }),
    );

    const dl = await filesCaller(owner).issueDownloadTicket({ fileId: opaque.publicId });
    expect(dl.ticket).toBeTruthy();
    const hist = await filesCaller(staff).history({ orderPublicId: order.publicId, filePublicId: opaque.publicId });
    expect(hist.lock.locked).toBe(true);
    expect(hist.lock.source).toBe("manual");
    expect(hist.versions).toHaveLength(1);
    expect(hist.versions[0]!.filePublicId).toBe(opaque.publicId);
  });

  it("exposes files.history to staff/admin only and denies customers", async () => {
    const order = await seedOrder();
    const f1 = await seedFile({ order, filename: "audited.pdf" });
    await filesCaller(staff).lock({ orderPublicId: order.publicId, filePublicId: f1.publicId });

    await expect(
      filesCaller(owner).history({ orderPublicId: order.publicId, filePublicId: f1.publicId }),
    ).rejects.toThrow();
    await expect(
      filesCaller(null).history({ orderPublicId: order.publicId, filePublicId: f1.publicId }),
    ).rejects.toThrow();

    const hist = await filesCaller(staff).history({ orderPublicId: order.publicId, filePublicId: f1.publicId });
    expect(hist.lock.locked).toBe(true);
    expect(hist.lock.source).toBe("manual");
    expect(hist.lockLabel).toBe("Locked (manual)");
    expect(hist.versions).toHaveLength(1);
    expect(hist.versions[0]!.filePublicId).toBe(f1.publicId);
  });
});

describe("Increment 28.5 — Review corrections L1–L7", () => {
  it("L1: moving status forward within the same phase does NOT auto-lock files; customer can still replace/remove", async () => {
    const order = await seedOrder({ statusKey: "intake_open" });
    const f1 = await seedFile({ order, filename: "still-mine.pdf", stageKey: PHASE_1, statusKey: "intake_open" });

    // Staff moves forward within phase_1_intake: intake_open -> in_review
    await ordersMod.orders.transition(principalFor(staff), {
      orderId: order.publicId,
      expectedVersion: 1,
      toStatus: "in_review",
    });

    const locks = await db.db.select().from(orderFileLocks).where(eq(orderFileLocks.orderId, order.id));
    expect(locks).toHaveLength(0);

    // Customer can still upload a new version (not FILE_LOCKED)
    const up = await files.beginUpload(principalFor(owner), order.publicId, {
      category: "supporting",
      visibility: "customer_visible",
      stageKey: PHASE_1,
      intent: "document",
      versionOf: f1.publicId,
    });
    expect(up.orderId).toBe(order.id);
  });

  it("L2: backward move from phase 4 to phase 2 lifts auto_submission locks across phases 2..4 while keeping manual locks, and re-submission re-locks", async () => {
    const phase4 = "phase_4_delivery";
    const order = await seedOrder({ statusKey: "delivery_preparing" });
    const f1 = await seedFile({ order, filename: "p1.pdf", stageKey: "phase_1_intake", statusKey: "intake_open" });
    const f2 = await seedFile({ order, filename: "p2.pdf", stageKey: "phase_2_synthesis", statusKey: "in_progress" });
    const f3Auto = await seedFile({ order, filename: "p3-auto.pdf", stageKey: "phase_3_review", statusKey: "awaiting_customer" });
    const f3Manual = await seedFile({ order, filename: "p3-manual.pdf", stageKey: "phase_3_review", statusKey: "awaiting_customer" });
    const f4 = await seedFile({ order, filename: "p4.pdf", stageKey: phase4, statusKey: "delivery_preparing" });

    const now = h.clock.now();
    await db.db.insert(orderFileLocks).values([
      { orderId: order.id, logicalPublicId: f1.logicalPublicId, source: "auto_submission", stageKey: "phase_1_intake", lockedByUserId: null, lockedAt: now },
      { orderId: order.id, logicalPublicId: f2.logicalPublicId, source: "auto_submission", stageKey: "phase_2_synthesis", lockedByUserId: null, lockedAt: now },
      { orderId: order.id, logicalPublicId: f3Auto.logicalPublicId, source: "auto_submission", stageKey: "phase_3_review", lockedByUserId: null, lockedAt: now },
      { orderId: order.id, logicalPublicId: f3Manual.logicalPublicId, source: "manual", stageKey: "phase_3_review", lockedByUserId: staff.id, lockedAt: now },
      { orderId: order.id, logicalPublicId: f4.logicalPublicId, source: "auto_submission", stageKey: phase4, lockedByUserId: null, lockedAt: now },
    ]);

    // Move back from phase 4 (delivery_preparing) to phase 2 (in_progress)
    await db.db.transaction((tx) =>
      ordersMod.orders.applyStatusInTx(tx, {
        orderId: order.id,
        toStatus: "in_progress",
        principal: principalFor(admin),
        actor: "admin",
        mode: "override",
        reasonCode: "ADMIN_OVERRIDE",
        overrideReason: "Reopen work from phase 2",
      }),
    );

    const afterBack = await db.db.select().from(orderFileLocks).where(eq(orderFileLocks.orderId, order.id));
    const afterBackIds = new Set(afterBack.map((r) => r.logicalPublicId));
    // Phase 1 stays locked; phases 2, 3 (auto), and 4 are lifted; phase 3 manual stays!
    expect(afterBackIds.has(f1.logicalPublicId)).toBe(true);
    expect(afterBackIds.has(f2.logicalPublicId)).toBe(false);
    expect(afterBackIds.has(f3Auto.logicalPublicId)).toBe(false);
    expect(afterBackIds.has(f3Manual.logicalPublicId)).toBe(true);
    expect(afterBackIds.has(f4.logicalPublicId)).toBe(false);

    // Move forward from phase 2 to phase 3 -> phase 2 re-locks; phase 3 auto file is STILL unlocked (it is the current phase)
    await db.db.transaction((tx) =>
      ordersMod.orders.applyStatusInTx(tx, {
        orderId: order.id,
        toStatus: "awaiting_customer",
        principal: principalFor(admin),
        actor: "admin",
        mode: "override",
        reasonCode: "ADMIN_OVERRIDE",
        overrideReason: "Advance order to phase 3",
      }),
    );
    const atPhase3 = await db.db.select().from(orderFileLocks).where(eq(orderFileLocks.orderId, order.id));
    const atPhase3Ids = new Set(atPhase3.map((r) => r.logicalPublicId));
    expect(atPhase3Ids.has(f2.logicalPublicId)).toBe(true);
    expect(atPhase3Ids.has(f3Auto.logicalPublicId)).toBe(false);
    expect(atPhase3Ids.has(f3Manual.logicalPublicId)).toBe(true);

    // Move forward out of phase 3 to phase 4 -> phase 3 auto file re-locks!
    await db.db.transaction((tx) =>
      ordersMod.orders.applyStatusInTx(tx, {
        orderId: order.id,
        toStatus: "delivery_preparing",
        principal: principalFor(admin),
        actor: "admin",
        mode: "override",
        reasonCode: "ADMIN_OVERRIDE",
        overrideReason: "Re-submit phase 3 to phase 4",
      }),
    );
    const afterResubmit = await db.db.select().from(orderFileLocks).where(eq(orderFileLocks.orderId, order.id));
    const afterResubmitIds = new Set(afterResubmit.map((r) => r.logicalPublicId));
    expect(afterResubmitIds.has(f3Auto.logicalPublicId)).toBe(true);
    expect(afterResubmitIds.has(f3Manual.logicalPublicId)).toBe(true);
  });

  it("L3: orders.phases.unlock refuses format-3 with USE_STAGE_REOPEN (where stages.reopen lifts locks) and lifts auto_submission locks on derived workflows while keeping manual locks", async () => {
    const now = h.clock.now();
    // 1. Format-3 workflow refuses orders.phases.unlock with USE_STAGE_REOPEN (reopening uses orders.stages.reopen)
    const v3Order = await seedOrder({ statusKey: "in_progress" });
    await expect(
      ordersMod.requirements.unlockPhase(principalFor(admin), {
        orderId: v3Order.publicId,
        phaseKey: PHASE_1,
        reason: "Reopen phase for customer update",
        notifyCustomer: false,
      }),
    ).rejects.toMatchObject({ reasonCode: "USE_STAGE_REOPEN" });

    // 2. Derived workflow (files have stageKey: null, statusKey only)
    const derivedPhaseKey = DEFAULT_WORKFLOW.phases?.[0]?.key ?? DEFAULT_WORKFLOW.states[0]!.key;
    const derivedStatusKey = DEFAULT_WORKFLOW.states.find((s) => s.phase === derivedPhaseKey)?.key ?? DEFAULT_WORKFLOW.states[0]!.key;
    const derivedOrder = await seedOrder({ workflowVersionId: derivedVersionId, statusKey: derivedStatusKey });
    const dAuto = await seedFile({ order: derivedOrder, filename: "d-auto.pdf", stageKey: null, statusKey: derivedStatusKey });
    const dManual = await seedFile({ order: derivedOrder, filename: "d-manual.pdf", stageKey: null, statusKey: derivedStatusKey });
    await db.db.insert(orderPhaseLocks).values({
      orderId: derivedOrder.id,
      workflowVersionId: derivedVersionId,
      phaseKey: derivedPhaseKey,
      state: "locked",
      lockedAt: now,
      lockedFromStatus: derivedStatusKey,
    });
    await db.db.insert(orderFileLocks).values([
      { orderId: derivedOrder.id, logicalPublicId: dAuto.logicalPublicId, source: "auto_submission", stageKey: null, lockedByUserId: null, lockedAt: now },
      { orderId: derivedOrder.id, logicalPublicId: dManual.logicalPublicId, source: "manual", stageKey: null, lockedByUserId: staff.id, lockedAt: now },
    ]);

    await ordersMod.requirements.unlockPhase(principalFor(admin), {
      orderId: derivedOrder.publicId,
      phaseKey: derivedPhaseKey,
      reason: "Reopen derived phase for customer update",
      notifyCustomer: false,
    });

    const dLocks = await db.db.select().from(orderFileLocks).where(eq(orderFileLocks.orderId, derivedOrder.id));
    expect(dLocks.map((r) => r.logicalPublicId)).toEqual([dManual.logicalPublicId]);
  });

  it("L4: lockPhaseFiles and unlockPhaseFiles select only files needing the change so a second run finishes >100 rows", async () => {
    const order = await seedOrder();
    const total = FILE_LOCK_BULK_CAP + 5;
    const now = h.clock.now();
    const bulkRows = Array.from({ length: total }, (_, idx) => {
      const pid = ulid();
      return {
        publicId: pid,
        logicalPublicId: pid,
        orderId: order.id,
        orderPublicId: order.publicId,
        ownerUserId: owner.id,
        uploadedByUserId: owner.id,
        statusKey: "intake_open",
        stageKey: PHASE_1,
        category: "supporting" as const,
        visibility: "customer_visible" as const,
        version: 1,
        storageKey: `files/${pid}.pdf`,
        displayNameEnc: h.deps.crypto.encrypt(`bulk-${idx}.pdf`, `order_files.display_name:${pid}`),
        extension: "pdf",
        contentType: "application/pdf",
        byteSize: 64,
        sha256: "a".repeat(64),
        createdAt: now,
      };
    });
    await db.db.insert(orderFiles).values(bulkRows);

    // Pass 1 of lockPhase: locks 100, capped = true
    const lockPass1 = await filesCaller(staff).lockPhase({ orderPublicId: order.publicId, stageKey: PHASE_1 });
    expect(lockPass1.lockedCount).toBe(FILE_LOCK_BULK_CAP);
    expect(lockPass1.capped).toBe(true);

    // Pass 2 of lockPhase: locks remaining 5, capped = false
    const lockPass2 = await filesCaller(staff).lockPhase({ orderPublicId: order.publicId, stageKey: PHASE_1 });
    expect(lockPass2.lockedCount).toBe(5);
    expect(lockPass2.capped).toBe(false);

    // Pass 1 of unlockPhase: unlocks 100, capped = true
    const unlockPass1 = await filesCaller(admin).unlockPhase({ orderPublicId: order.publicId, stageKey: PHASE_1 });
    expect(unlockPass1.unlockedCount).toBe(FILE_LOCK_BULK_CAP);
    expect(unlockPass1.capped).toBe(true);

    // Pass 2 of unlockPhase: unlocks remaining 5, capped = false
    const unlockPass2 = await filesCaller(admin).unlockPhase({ orderPublicId: order.publicId, stageKey: PHASE_1 });
    expect(unlockPass2.unlockedCount).toBe(5);
    expect(unlockPass2.capped).toBe(false);

    const remainingLocks = await db.db.select().from(orderFileLocks).where(eq(orderFileLocks.orderId, order.id));
    expect(remainingLocks).toHaveLength(0);
  });

  it("L5: files.history refuses a principal without files.read_all", async () => {
    const order = await seedOrder();
    const f1 = await seedFile({ order, filename: "cap-check.pdf" });
    // Customer role lacks files.read_all — refused at both router and service
    await expect(
      files.history(principalFor(owner), { orderPublicId: order.publicId, filePublicId: f1.publicId }),
    ).rejects.toThrow();
    // Staff principal with customer role in DB (stale session role) — refused inside tx re-check
    await expect(
      files.history(principalFor(owner, { role: "staff" }), { orderPublicId: order.publicId, filePublicId: f1.publicId }),
    ).rejects.toThrow();
  });

  it("L6: files.history returns plain labels + actorLabel for every allowlisted change event, excludes downloads, and sets hasMore", async () => {
    const order = await seedOrder();
    const v1 = await seedFile({ order, filename: "tracked.pdf" });
    const v2Id = ulid();
    await db.db.insert(orderFiles).values({
      publicId: v2Id,
      logicalPublicId: v1.logicalPublicId,
      orderId: order.id,
      orderPublicId: order.publicId,
      ownerUserId: owner.id,
      uploadedByUserId: staff.id,
      statusKey: "intake_open",
      stageKey: PHASE_1,
      category: "supporting",
      visibility: "customer_visible",
      version: 2,
      storageKey: `files/${v2Id}.pdf`,
      displayNameEnc: h.deps.crypto.encrypt("tracked.pdf", `order_files.display_name:${v2Id}`),
      extension: "pdf",
      contentType: "application/pdf",
      byteSize: 128,
      sha256: "b".repeat(64),
      createdAt: h.clock.now(),
    });

    const baseTime = h.clock.now().getTime();
    const seededEvents: Array<{
      eventName: string;
      action: string;
      actorRole: string;
      actorUserId: number | null;
      resourcePublicId: string;
      attributes?: Record<string, unknown>;
    }> = [
      { eventName: "file.uploaded", action: "upload", actorRole: "customer", actorUserId: owner.id, resourcePublicId: v1.publicId },
      { eventName: "file.uploaded", action: "upload", actorRole: "staff", actorUserId: staff.id, resourcePublicId: v2Id },
      { eventName: "file.edited_version_created", action: "edit_document", actorRole: "staff", actorUserId: staff.id, resourcePublicId: v2Id },
      { eventName: "file.visibility.changed", action: "update", actorRole: "staff", actorUserId: staff.id, resourcePublicId: v2Id, attributes: { to_visibility: "staff_only" } },
      { eventName: "file.visibility.changed", action: "update", actorRole: "staff", actorUserId: staff.id, resourcePublicId: v2Id, attributes: { to_visibility: "customer_visible" } },
      { eventName: "file.customer_version.changed", action: "update", actorRole: "staff", actorUserId: staff.id, resourcePublicId: v1.logicalPublicId },
      { eventName: "file.removed", action: "delete", actorRole: "staff", actorUserId: staff.id, resourcePublicId: v2Id },
      { eventName: "file.restored", action: "restore", actorRole: "staff", actorUserId: staff.id, resourcePublicId: v2Id },
      { eventName: "file.removed", action: "delete", actorRole: "customer", actorUserId: owner.id, resourcePublicId: v2Id },
      { eventName: "file.locked", action: "lock", actorRole: "system", actorUserId: null, resourcePublicId: v2Id, attributes: { source: "auto_submission" } },
      { eventName: "file.unlocked", action: "unlock", actorRole: "system", actorUserId: null, resourcePublicId: v2Id, attributes: { previous_source: "auto_submission" } },
      { eventName: "file.locked", action: "lock", actorRole: "staff", actorUserId: staff.id, resourcePublicId: v2Id, attributes: { source: "manual" } },
      { eventName: "file.unlocked", action: "unlock", actorRole: "admin", actorUserId: admin.id, resourcePublicId: v2Id, attributes: { previous_source: "manual" } },
      // Non-change event that MUST be excluded!
      { eventName: "file.download.ticket_issued", action: "create", actorRole: "customer", actorUserId: owner.id, resourcePublicId: v2Id },
    ];

    await db.db.insert(auditEvents).values(
      seededEvents.map((ev, idx) => {
        const ts = new Date(baseTime + idx * 1000);
        return {
          eventId: ulid(),
          schemaVersion: "1.0",
          service: "readypackets-test",
          origin: "application",
          deploymentProfile: "local",
          installationRef: "inst-test",
          releaseRef: "test",
          sourceAddressClass: "loopback",
          occurredAt: ts,
          observedAt: ts,
          severityText: "INFO",
          severityNumber: 9,
          category: "file",
          eventName: ev.eventName,
          action: ev.action,
          outcome: "completed",
          durability: "durable",
          actorUserId: ev.actorUserId,
          actorRole: ev.actorRole,
          resourceType: "file",
          resourcePublicId: ev.resourcePublicId,
          orderPublicId: order.publicId,
          safeCounts: {},
          attributes: (ev.attributes ?? {}) as Record<string, string | number | boolean | null>,
        };
      }),
    );

    const hist = await filesCaller(staff).history({ orderPublicId: order.publicId, filePublicId: v2Id });
    expect(hist.hasMore).toBe(false);
    // 13 change events, download excluded!
    expect(hist.events).toHaveLength(13);
    const labels = hist.events.map((e) => e.label);
    expect(labels).toEqual([
      "Unlocked by administrator",
      "Locked by team",
      "Unlocked (phase reopened)",
      "Locked on submission",
      "Removed by customer",
      "Restored",
      "Moved to trash",
      "Customer-shown version changed",
      "Shown to customer",
      "Hidden from customer",
      "Edited in the portal",
      "New version uploaded",
      "Uploaded",
    ]);
    // Actor labels resolved via canonical resolver
    expect(hist.events[0]!.actorLabel).toContain("(Team)");
    expect(hist.events[2]!.actorLabel).toBe("Automation");
    expect(hist.events[3]!.actorLabel).toBe("Automation");
    expect(hist.events[12]!.actorLabel).toContain("(Customer)");
    // Version uploader labels populated
    expect(hist.versions.find((v) => v.version === 1)?.uploadedByLabel).toContain("(Customer)");
    expect(hist.versions.find((v) => v.version === 2)?.uploadedByLabel).toContain("(Team)");

    // Limit + hasMore check
    const limited = await filesCaller(staff).history({ orderPublicId: order.publicId, filePublicId: v2Id, limit: 5 });
    expect(limited.events).toHaveLength(5);
    expect(limited.hasMore).toBe(true);
  });

  it("L7: files.list returns server-owned lockLabel per caller, removeBlockedReason='locked', and list-level canLockPhase/canUnlockPhase", async () => {
    const order = await seedOrder();
    const f1 = await seedFile({ order, filename: "team-locked.pdf" });
    await filesCaller(staff).lock({ orderPublicId: order.publicId, filePublicId: f1.publicId });

    const custPage = await filesCaller(owner).list({ orderId: order.publicId });
    expect(custPage.canLockPhase).toBe(false);
    expect(custPage.canUnlockPhase).toBe(false);
    const custItem = custPage.items.find((i) => i.publicId === f1.publicId);
    expect(custItem?.lockLabel).toBe("Locked by our team");
    expect(custItem?.canRemove).toBe(false);
    expect(custItem?.removeBlockedReason).toBe("locked");

    const staffPage = await filesCaller(staff).list({ orderId: order.publicId });
    expect(staffPage.canLockPhase).toBe(true);
    expect(staffPage.canUnlockPhase).toBe(false);
    expect(staffPage.items.find((i) => i.publicId === f1.publicId)?.lockLabel).toBe("Locked (manual)");

    const adminPage = await filesCaller(admin).list({ orderId: order.publicId });
    expect(adminPage.canLockPhase).toBe(true);
    expect(adminPage.canUnlockPhase).toBe(true);
  });
});
