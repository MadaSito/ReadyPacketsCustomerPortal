/**
 * Increment 18 (R5-R7, R27-R29): files.customerRemove and the advisory `canRemove` of files.list, against the real
 * orders module (policy, phase projection, locks) and MySQL. Synthetic people and data only.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDeps, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { DomainError } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { AuditEventInput, SessionPrincipal } from "../../core/types.js";
import { auditEvents } from "../audit/schema.js";
import { createOrdersModule } from "../orders/index.js";
import { orderGrants, orderPhaseLocks, orders, orderStageProgress, orderWorkflows, orderWorkflowVersions } from "../orders/schema.js";
import { STANDARD_V3_DEFINITION } from "../orders/stageModel.js";
import { fakeIdentity, insertUser, ordersTestSchema, type TestUser } from "../orders/testSupport.js";
import { DEFAULT_WORKFLOW, workflowDefinitionSchema, type WorkflowDefinition } from "../orders/workflowTypes.js";
import { CUSTOMER_REMOVAL_MAX_PER_MINUTE, customerRemovalUsage, EARLIER_SUBMISSION_MESSAGE } from "./customerRemoval.js";
import { createFilesModule, type FilesModule } from "./index.js";
import { filesRouter } from "./router.js";
import { fileAccessLog, fileDownloadTickets, filePlaybackGrants, orderFileCustomerRemovals, orderFileCustomerVersions, orderFileLocks, orderFiles } from "./schema.js";

let db: TestDb;
let h: TestHarness;
let files: FilesModule;
let owner: TestUser;
let contributor: TestUser;
let viewer: TestUser;
let staff: TestUser;
let outsider: TestUser;
let v3VersionId: number;
let derivedVersionId: number;

const PHASE = "phase_1_intake";
const definition: WorkflowDefinition = {
  ...STANDARD_V3_DEFINITION,
  states: STANDARD_V3_DEFINITION.states.map((state) => state.key === "intake_open" ? {
    ...state,
    requirements: { uploads: [{ key: "evidence", label: "Evidence", kind: "document", minCount: 1, maxCount: 5, allowedTypes: ["pdf"], uploadedBy: ["customer"] }], acknowledgements: [] },
  } : state),
  stages: STANDARD_V3_DEFINITION.stages!.map((stage) => stage.key === PHASE ? { ...stage, acknowledgement: { policy: "none" } } : stage),
};

beforeAll(async () => {
  db = await createTestDb({ schema: { ...ordersTestSchema, orderFiles, fileAccessLog, fileDownloadTickets, filePlaybackGrants, orderFileCustomerRemovals, orderFileCustomerVersions, orderFileLocks, auditEvents } });
  h = createTestDeps({ db: db.db });
  files = createFilesModule(h.deps);
  Object.assign(h.services, { identity: fakeIdentity(h, db.db), orders: createOrdersModule(h.deps), files });
  const admin = await insertUser(h, db.db, { role: "admin" });
  owner = await insertUser(h, db.db);
  contributor = await insertUser(h, db.db);
  viewer = await insertUser(h, db.db);
  outsider = await insertUser(h, db.db);
  staff = await insertUser(h, db.db, { role: "staff" });
  const version = async (body: WorkflowDefinition) => {
    const [workflow] = await db.db.insert(orderWorkflows).values({ publicId: ulid(), workflowKey: `wf_${ulid().slice(-8).toLowerCase()}`, name: "Synthetic removal" }).$returningId();
    const [row] = await db.db.insert(orderWorkflowVersions).values({
      publicId: ulid(), workflowId: workflow!.id, versionNumber: 1, createdByUserId: admin.id, definition: workflowDefinitionSchema.parse(body),
    }).$returningId();
    return row!.id;
  };
  v3VersionId = await version(definition);
  derivedVersionId = await version(DEFAULT_WORKFLOW);
});

afterAll(async () => {
  await db?.cleanup();
});

interface Order { id: number; publicId: string }

async function newOrder(options: { statusKey?: string; versionId?: number } = {}): Promise<Order> {
  const publicId = ulid();
  const [row] = await db.db.insert(orders).values({
    publicId, reference: publicId, projectName: "Zeus Greene removal", ownerUserId: owner.id, workflowVersionId: options.versionId ?? v3VersionId,
    statusKey: options.statusKey ?? "intake_open", subtotalMinor: 0, totalMinor: 0, currency: "USD", paymentState: "paid",
  }).$returningId();
  for (const [user, role] of [[contributor, "contributor"], [viewer, "viewer"]] as const) {
    const grantId = ulid();
    await db.db.insert(orderGrants).values({
      publicId: grantId, orderId: row!.id, granteeUserId: user.id, status: "active", role,
      inviteeEmailEnc: h.deps.crypto.encrypt(user.email, `order_grants.invitee_email:${grantId}`),
      inviteeEmailIndex: h.deps.crypto.blindIndex(user.email, "order_grants.invitee_email"),
    });
  }
  return { id: row!.id, publicId };
}

let fileSeq = 0;
type FileOverrides = Partial<typeof orderFiles.$inferInsert>;
async function addFile(order: Order, by: TestUser, overrides: FileOverrides = {}) {
  fileSeq += 1;
  const publicId = ulid();
  const row: typeof orderFiles.$inferInsert = {
    publicId, logicalPublicId: publicId, orderId: order.id, orderPublicId: order.publicId, ownerUserId: owner.id,
    statusKey: "intake_open", stageKey: PHASE, slotKey: "evidence", uploadedByUserId: by.id, storageKey: `synthetic/${ulid()}`,
    displayNameEnc: h.deps.crypto.encrypt(`zeus-greene-${fileSeq}.pdf`, `order_files.display_name:${publicId}`),
    category: "supporting", visibility: "customer_visible", byteSize: 1024, sha256: "a".repeat(64), contentType: "application/pdf",
    extension: "pdf", createdAt: h.clock.now(), ...overrides,
  };
  await db.db.insert(orderFiles).values(row);
  const [stored] = await db.db.select().from(orderFiles).where(eq(orderFiles.publicId, publicId));
  return stored!;
}

/** A version chain: each later version supersedes the previous one. */
async function addChain(order: Order, uploaders: TestUser[]) {
  const logical = ulid();
  let previous: typeof orderFiles.$inferSelect | undefined;
  const rows = [];
  for (const [index, by] of uploaders.entries()) {
    if (previous) await db.db.update(orderFiles).set({ supersededAt: h.clock.now() }).where(eq(orderFiles.id, previous.id));
    previous = await addFile(order, by, { logicalPublicId: logical, version: index + 1, previousVersionId: previous?.id ?? null });
    rows.push(previous);
  }
  return rows;
}

const key = () => `key_${ulid()}`;
const remove = (user: TestUser | SessionPrincipal, order: Order, filePublicId: string, idempotencyKey = key()) =>
  files.customerRemove("principal" in user ? user.principal : user, { orderPublicId: order.publicId, filePublicId, idempotencyKey });

async function reason(promise: Promise<unknown>) {
  try {
    await promise;
    return "OK";
  } catch (error) {
    if (error instanceof DomainError) return error.reasonCode;
    throw error;
  }
}

const removed = async (fileId: number) => (await db.db.select().from(orderFiles).where(eq(orderFiles.id, fileId)))[0]!.deletedAt !== null;
const audits = () => (h.audit as unknown as { events: AuditEventInput[] }).events;
const removalAudits = () => audits().filter((event) => event.eventName === "file.removed" && event.attributes?.removed_by === "customer");

describe("files.customerRemove", () => {
  it("removes an own upload: soft delete, tickets and grants revoked, one audit event without names, idempotent replay", async () => {
    const order = await newOrder();
    const file = await addFile(order, owner);
    await db.db.insert(fileDownloadTickets).values({
      tokenHash: ulid().padEnd(64, "b"), orderId: order.id, fileId: file.id, userId: owner.id, sessionId: "synthetic",
      issuedAt: h.clock.now(), expiresAt: new Date(h.clock.now().getTime() + 60_000),
    });
    expect(await db.db.select().from(fileDownloadTickets).where(eq(fileDownloadTickets.fileId, file.id))).toHaveLength(1);
    const before = removalAudits().length;
    const idempotencyKey = key();
    const result = await remove(owner, order, file.publicId, idempotencyKey);
    expect(result).toEqual({ filePublicId: file.publicId, removedAt: h.clock.now() });
    const [row] = await db.db.select().from(orderFiles).where(eq(orderFiles.id, file.id));
    expect(row!.deletedAt).toEqual(h.clock.now());
    expect(row!.purgeAfter!.getTime()).toBeGreaterThan(h.clock.now().getTime());
    expect(await db.db.select().from(fileDownloadTickets).where(eq(fileDownloadTickets.fileId, file.id))).toHaveLength(0);
    const [stored] = await db.db.select().from(orderFileCustomerRemovals).where(eq(orderFileCustomerRemovals.fileId, file.id));
    expect(stored).toMatchObject({ actorUserId: owner.id, orderId: order.id, externalCopyRetained: "unknown", removedBytes: 1024 });
    const events = removalAudits().slice(before);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: "delete", outcome: "completed", resource: { type: "file", publicId: file.publicId }, orderPublicId: order.publicId,
      attributes: { removed_by: "customer", external_copy_retained: "unknown", stage_key: PHASE }, safeCounts: { versions_removed: 1, derivatives_removed: 0 },
    });
    expect(JSON.stringify(events[0])).not.toContain("zeus-greene");
    // Replay with the same key: the stored outcome, no second event.
    expect(await remove(owner, order, file.publicId, idempotencyKey)).toEqual(result);
    expect(removalAudits().length).toBe(before + 1);
    // A repeat with a new key on the removed file, the key on another file, invisible and unknown files: one answer.
    const other = await addFile(order, owner);
    const staffOnly = await addFile(order, staff, { visibility: "staff_only" });
    const foreign = await addFile(await newOrder(), owner);
    expect(await reason(remove(owner, order, file.publicId))).toBe("FILE_NOT_FOUND");
    expect(await reason(remove(owner, order, other.publicId, idempotencyKey))).toBe("FILE_NOT_FOUND");
    expect(await reason(remove(owner, order, staffOnly.publicId))).toBe("FILE_NOT_FOUND");
    expect(await reason(remove(owner, order, ulid()))).toBe("FILE_NOT_FOUND");
    expect(await reason(remove(owner, order, foreign.publicId))).toBe("FILE_NOT_FOUND");
    expect(await reason(remove(outsider, order, other.publicId))).toBe("FILE_NOT_FOUND");
    expect(await removed(other.id)).toBe(false);
  });

  it("refuses staff sessions, viewers, other uploaders, team files, deliverables, superseded and derived ids", async () => {
    const order = await newOrder();
    const own = await addFile(order, owner);
    expect(await reason(remove(staff, order, own.publicId))).toBe("FILE_NOT_FOUND");
    // A viewer: someone else's file is not removable; an own earlier upload meets the read-only grant.
    expect(await reason(remove(viewer, order, own.publicId))).toBe("FILE_NOT_REMOVABLE");
    const viewerUpload = await addFile(order, viewer);
    expect(await reason(remove(viewer, order, viewerUpload.publicId))).toBe("GRANT_READ_ONLY");
    // The order owner cannot remove a contributor's upload; the contributor can.
    const theirs = await addFile(order, contributor);
    expect(await reason(remove(owner, order, theirs.publicId))).toBe("FILE_NOT_REMOVABLE");
    const team = await addFile(order, staff);
    expect(await reason(remove(owner, order, team.publicId))).toBe("FILE_NOT_REMOVABLE");
    const deliverable = await addFile(order, owner, { category: "deliverable" });
    expect(await reason(remove(owner, order, deliverable.publicId))).toBe("FILE_NOT_REMOVABLE");
    const [first] = await addChain(order, [owner, owner]);
    expect(await reason(remove(owner, order, first!.publicId))).toBe("FILE_NOT_REMOVABLE");
    const audio = await addFile(order, owner, { contentType: "audio/wav", extension: "wav", slotKey: null });
    const derived = await addFile(order, owner, { contentType: "audio/mpeg", extension: "mp3", slotKey: null, derivedFromPublicId: audio.publicId, logicalPublicId: ulid() });
    expect(await reason(remove(owner, order, derived.publicId))).toBe("FILE_NOT_REMOVABLE");
    expect(await reason(remove(contributor, order, theirs.publicId))).toBe("OK");
    // The original takes its derived audio with it.
    expect(await reason(remove(owner, order, audio.publicId))).toBe("OK");
    expect(await removed(derived.id)).toBe(true);
    expect(removalAudits().at(-1)).toMatchObject({ safeCounts: { derivatives_removed: 1 } });
    for (const row of [own, team, deliverable, first!]) expect(await removed(row.id)).toBe(false);
  });

  it("increment 21 (R21): a hidden head is not found and a pinned file is not removable", async () => {
    const order = await newOrder();
    const [first, head] = await addChain(order, [owner, owner]);
    await db.db.insert(orderFileCustomerVersions).values({ logicalPublicId: first!.logicalPublicId, orderId: order.id, fileId: first!.id,
      setByUserId: staff.id, setAt: h.clock.now() });
    expect(await reason(remove(owner, order, head!.publicId))).toBe("FILE_NOT_FOUND");
    expect(await reason(remove(owner, order, first!.publicId))).toBe("FILE_NOT_REMOVABLE");
    for (const row of [first!, head!]) expect(await removed(row.id)).toBe(false);
  });

  it("removes a version chain whole only when every version is the user's own", async () => {
    const order = await newOrder();
    const own = await addChain(order, [owner, owner, owner]);
    expect(await reason(remove(owner, order, own[2]!.publicId))).toBe("OK");
    for (const row of own) expect(await removed(row.id)).toBe(true);
    expect(removalAudits().at(-1)).toMatchObject({ safeCounts: { versions_removed: 3 } });
    const mixed = await addChain(order, [contributor, owner]);
    expect(await reason(remove(owner, order, mixed[1]!.publicId))).toBe("FILE_NOT_REMOVABLE");
    const mixedTeam = await addChain(order, [owner, staff, owner]);
    expect(await reason(remove(owner, order, mixedTeam[2]!.publicId))).toBe("FILE_NOT_REMOVABLE");
    for (const row of [...mixed, ...mixedTeam]) expect(await removed(row.id)).toBe(false);
  });

  it("refuses the wrong order or phase, a submitted or locked phase, a locked order, legal hold, the trash and derived workflows", async () => {
    const order = await newOrder();
    const elsewhere = await newOrder();
    const file = await addFile(order, owner);
    expect(await reason(remove(owner, elsewhere, file.publicId))).toBe("FILE_NOT_FOUND");
    const laterPhase = await addFile(order, owner, { stageKey: "phase_3_review", statusKey: "awaiting_customer" });
    expect(await reason(remove(owner, order, laterPhase.publicId))).toBe("STAGE_NOT_OPEN");

    const locked = await newOrder();
    const lockedFile = await addFile(locked, owner);
    await db.db.insert(orderPhaseLocks).values({ orderId: locked.id, workflowVersionId: v3VersionId, phaseKey: PHASE, state: "locked", lockedAt: h.clock.now(), lockedFromStatus: "intake_open" });
    expect(await reason(remove(owner, locked, lockedFile.publicId))).toBe("STAGE_LOCKED");

    for (const lockState of ["review", "finalized", "legal_hold"] as const) {
      const held = await newOrder();
      const heldFile = await addFile(held, owner);
      await db.db.update(orders).set({ lockState }).where(eq(orders.id, held.id));
      expect(await reason(remove(owner, held, heldFile.publicId)), lockState).toBe("ORDER_LOCKED");
      expect(await removed(heldFile.id)).toBe(false);
    }
    const trashed = await newOrder();
    const trashedFile = await addFile(trashed, owner);
    await db.db.update(orders).set({ trashedAt: h.clock.now() }).where(eq(orders.id, trashed.id));
    expect(await reason(remove(owner, trashed, trashedFile.publicId))).toBe("FILE_NOT_FOUND");

    // Format 1/2 (derived phases) is not offered.
    const legacy = await newOrder({ versionId: derivedVersionId, statusKey: "submitted" });
    const legacyFile = await addFile(legacy, owner, { stageKey: "submitted", statusKey: "submitted", slotKey: null });
    expect(await reason(remove(owner, legacy, legacyFile.publicId))).not.toBe("OK");
    expect(await removed(legacyFile.id)).toBe(false);
  });

  it("keeps files from an earlier submission staff-managed (R28) and says so", async () => {
    const order = await newOrder();
    const early = await addFile(order, owner);
    // The phase was submitted and sent back for more information after `early` was uploaded.
    h.clock.advance(60_000);
    await db.db.insert(orderStageProgress).values({
      orderId: order.id, workflowVersionId: v3VersionId, stageKey: PHASE, state: "reopened", openedAt: h.clock.now(),
      submittedAt: h.clock.now(), reviewedAt: h.clock.now(),
    } as never).onDuplicateKeyUpdate({ set: { state: "reopened", submittedAt: h.clock.now(), reviewedAt: h.clock.now() } as never });
    h.clock.advance(60_000);
    const late = await addFile(order, owner);
    const error = await remove(owner, order, early.publicId).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ reasonCode: "FILE_EARLIER_SUBMISSION", safeMessage: EARLIER_SUBMISSION_MESSAGE });
    const page = await files.list(owner.principal, order.publicId, { stageKey: PHASE });
    const byId = new Map(page.items.map((item) => [item.publicId, item]));
    expect(byId.get(early.publicId)).toMatchObject({ canRemove: false, removeBlockedReason: "earlier_submission" });
    expect(byId.get(late.publicId)).toMatchObject({ canRemove: true, removeBlockedReason: null });
    expect(await reason(remove(owner, order, late.publicId))).toBe("OK");
  });

  it("lists canRemove from the same predicate: own, other uploader, team, viewer and staff sessions", async () => {
    const order = await newOrder();
    const own = await addFile(order, owner);
    const theirs = await addFile(order, contributor);
    const team = await addFile(order, staff);
    const flags = async (user: TestUser) => new Map((await files.list(user.principal, order.publicId, {})).items.map((item) => [item.publicId, item.canRemove]));
    expect(Object.fromEntries(await flags(owner))).toEqual({ [own.publicId]: true, [theirs.publicId]: false, [team.publicId]: false });
    expect((await flags(contributor)).get(theirs.publicId)).toBe(true);
    expect([...(await flags(viewer)).values()].every((value) => value === false)).toBe(true);
    expect([...(await flags(staff)).values()].every((value) => value === false)).toBe(true);
    // Staff see "Removed by customer" in the deleted listing.
    await remove(owner, order, own.publicId);
    const deleted = await files.list(staff.principal, order.publicId, { includeDeleted: true });
    expect(deleted.items.find((item) => item.publicId === own.publicId)).toMatchObject({ removedByCustomer: true });
    expect(deleted.items.find((item) => item.publicId === team.publicId)).toMatchObject({ removedByCustomer: false });
  });

  it("submit still enforces the required count after a removal", async () => {
    const order = await newOrder();
    const only = await addFile(order, owner);
    await remove(owner, order, only.publicId);
    const [row] = await db.db.select({ version: orders.version }).from(orders).where(eq(orders.id, order.id));
    const submit = h.services.orders.stages.submit(owner.principal, { orderId: order.publicId, stageKey: PHASE, expectedVersion: row!.version });
    expect(await reason(submit)).toBe("REQUIREMENTS_UNMET");
  });

  it.each(["remove_first", "submit_first"] as const)("remove racing submit (%s) never leaves a submitted phase without its required file", async (first) => {
    const order = await newOrder();
    const only = await addFile(order, owner);
    const [row] = await db.db.select({ version: orders.version }).from(orders).where(eq(orders.id, order.id));
    const submit = () => h.services.orders.stages.submit(owner.principal, { orderId: order.publicId, stageKey: PHASE, expectedVersion: row!.version });
    const removal = () => remove(owner, order, only.publicId);
    const [a, b] = first === "remove_first" ? await Promise.all([reason(removal()), reason(submit())]) : await Promise.all([reason(submit()), reason(removal())]);
    const [removeOutcome, submitOutcome] = first === "remove_first" ? [a, b] : [b, a];
    // Exactly one wins, whichever took the order lock first.
    expect([removeOutcome, submitOutcome].filter((outcome) => outcome === "OK")).toHaveLength(1);
    if (submitOutcome === "OK") {
      expect(["STAGE_NOT_OPEN", "STAGE_LOCKED"]).toContain(removeOutcome);
      expect(await removed(only.id)).toBe(false);
    } else {
      expect(submitOutcome).toBe("REQUIREMENTS_UNMET");
      expect(await removed(only.id)).toBe(true);
    }
    // And sequentially: after a submit the file stays.
    if (submitOutcome === "OK") expect(await reason(remove(owner, order, only.publicId))).not.toBe("OK");
  });

  it("rate limits removals per user and caps customer-removed files per order", async () => {
    const order = await newOrder();
    h.clock.advance(120_000);
    const batch: (typeof orderFiles.$inferSelect)[] = [];
    for (let index = 0; index <= CUSTOMER_REMOVAL_MAX_PER_MINUTE; index += 1) batch.push(await addFile(order, contributor));
    for (const file of batch.slice(0, CUSTOMER_REMOVAL_MAX_PER_MINUTE)) expect(await reason(remove(contributor, order, file.publicId))).toBe("OK");
    expect(await reason(remove(contributor, order, batch.at(-1)!.publicId))).toBe("RATE_LIMITED");
    expect(await removed(batch.at(-1)!.id)).toBe(false);
    h.clock.advance(61_000);
    expect(await reason(remove(contributor, order, batch.at(-1)!.publicId))).toBe("OK");
    // The router is also behind the form_submission limiter.
    h.rateLimiter.calls.length = 0;
    const caller = filesRouter.createCaller({ services: h.services, session: owner.principal, request: newRequestContext("test"), transport: { issue() {}, clear() {} } });
    const viaRouter = await addFile(order, owner);
    await expect(caller.customerRemove({ orderPublicId: order.publicId, filePublicId: viaRouter.publicId, idempotencyKey: key() }))
      .resolves.toMatchObject({ filePublicId: viaRouter.publicId });
    expect(h.rateLimiter.calls.some((call) => call.category === "form_submission")).toBe(true);
    await expect(caller.customerRemove({ orderPublicId: order.publicId, filePublicId: viaRouter.publicId, idempotencyKey: "short" })).rejects.toBeDefined();

    // Per-order cap: 50 removed-not-purged files.
    const capped = await newOrder();
    const many: (typeof orderFiles.$inferSelect)[] = [];
    for (let index = 0; index < 51; index += 1) many.push(await addFile(capped, owner));
    for (const [index, file] of many.slice(0, 50).entries()) {
      if (index % CUSTOMER_REMOVAL_MAX_PER_MINUTE === 0) h.clock.advance(61_000);
      expect(await reason(remove(owner, capped, file.publicId))).toBe("OK");
    }
    h.clock.advance(61_000);
    expect(await reason(remove(owner, capped, many[50]!.publicId))).toBe("CUSTOMER_REMOVAL_LIMIT");
    const page = await files.list(owner.principal, capped.publicId, {});
    expect(page.items.find((item) => item.publicId === many[50]!.publicId)).toMatchObject({ canRemove: false, removeBlockedReason: "removal_limit" });
    // Purged removals no longer count.
    await db.db.update(orderFiles).set({ purgedAt: h.clock.now() }).where(and(eq(orderFiles.orderId, capped.id), eq(orderFiles.id, many[0]!.id)));
    expect(await reason(remove(owner, capped, many[50]!.publicId))).toBe("OK");
  });

  it("records external_copy_retained from the storage port: true wins, unknown beats false, no port or a failing port is unknown", async () => {
    const services = h.services as unknown as { storageConnections?: unknown };
    const saved = services.storageConnections;
    const state = new Map<string, "true" | "false" | "unknown">();
    try {
      services.storageConnections = { externalCopyState: async (filePublicId: string) => {
        const value = state.get(filePublicId);
        if (!value) throw new Error("synthetic storage failure");
        return value;
      } };
      const order = await newOrder();
      h.clock.advance(120_000);
      const cases: [string, ("true" | "false" | "unknown" | undefined)[], string][] = [
        ["copied", ["true"], "true"], ["none", ["false"], "false"], ["in flight", ["unknown"], "unknown"],
        ["failing port", [undefined], "unknown"], ["chain with one copy", ["false", "true"], "true"], ["chain in flight", ["false", "unknown"], "unknown"],
      ];
      for (const [label, states, expected] of cases) {
        const chain = await addChain(order, states.map(() => owner));
        chain.forEach((row, index) => { if (states[index]) state.set(row.publicId, states[index]!); });
        expect(await reason(remove(owner, order, chain.at(-1)!.publicId)), label).toBe("OK");
        const [stored] = await db.db.select().from(orderFileCustomerRemovals).where(eq(orderFileCustomerRemovals.fileId, chain.at(-1)!.id));
        expect(stored!.externalCopyRetained, label).toBe(expected);
        expect(removalAudits().at(-1)!.attributes, label).toMatchObject({ external_copy_retained: expected });
      }
      services.storageConnections = {};
      const noPort = await addFile(order, owner);
      expect(await reason(remove(owner, order, noPort.publicId))).toBe("OK");
      expect(removalAudits().at(-1)!.attributes).toMatchObject({ external_copy_retained: "unknown" });
    } finally {
      services.storageConnections = saved;
    }
  });

  it("L1: a deleted or staff-only id in the customer's own order answers not-found whatever the phase state", async () => {
    const order = await newOrder();
    const laterStaffOnly = await addFile(order, staff, { visibility: "staff_only", stageKey: "phase_3_review", statusKey: "awaiting_customer" });
    const laterDeleted = await addFile(order, owner, { stageKey: "phase_3_review", statusKey: "awaiting_customer", deletedAt: h.clock.now() });
    const laterPurged = await addFile(order, owner, { stageKey: "phase_3_review", statusKey: "awaiting_customer", deletedAt: h.clock.now(), purgedAt: h.clock.now() });
    for (const row of [laterStaffOnly, laterDeleted, laterPurged]) expect(await reason(remove(owner, order, row.publicId))).toBe("FILE_NOT_FOUND");
    await db.db.insert(orderPhaseLocks).values({ orderId: order.id, workflowVersionId: v3VersionId, phaseKey: PHASE, state: "locked", lockedAt: h.clock.now(), lockedFromStatus: "intake_open" });
    const lockedStaffOnly = await addFile(order, staff, { visibility: "staff_only" });
    const lockedDeleted = await addFile(order, owner, { deletedAt: h.clock.now() });
    for (const row of [lockedStaffOnly, lockedDeleted]) expect(await reason(remove(owner, order, row.publicId))).toBe("FILE_NOT_FOUND");
    // A visible file of another uploader in a later phase: not removable (the customer can see it), no phase detail.
    const laterTheirs = await addFile(order, contributor, { stageKey: "phase_3_review", statusKey: "awaiting_customer" });
    expect(await reason(remove(owner, order, laterTheirs.publicId))).toBe("FILE_NOT_REMOVABLE");
    // Outsiders learn nothing either way.
    expect(await reason(remove(outsider, order, laterTheirs.publicId))).toBe("FILE_NOT_FOUND");
    // Derived workflow, staff-only id: not-found rather than STAGE_ACTION_OFF.
    const legacy = await newOrder({ versionId: derivedVersionId, statusKey: "submitted" });
    const legacyHidden = await addFile(legacy, staff, { stageKey: "submitted", statusKey: "submitted", slotKey: null, visibility: "staff_only" });
    expect(await reason(remove(owner, legacy, legacyHidden.publicId))).toBe("FILE_NOT_FOUND");
  });

  it("L2: parallel removals by one user with new keys all succeed; one key on two files wins once", async () => {
    const order = await newOrder();
    const other = await newOrder();
    h.clock.advance(120_000);
    const rows = [...await Promise.all([0, 1, 2, 3].map(() => addFile(order, owner))), ...await Promise.all([0, 1].map(() => addFile(other, owner)))];
    const outcomes = await Promise.all(rows.map((row) => reason(remove(owner, row.orderId === order.id ? order : other, row.publicId))));
    expect(outcomes).toEqual(rows.map(() => "OK"));
    const [x, y] = await Promise.all([addFile(order, owner), addFile(order, owner)]);
    const shared = key();
    const pair = await Promise.all([reason(remove(owner, order, x!.publicId, shared)), reason(remove(owner, order, y!.publicId, shared))]);
    expect(pair.sort()).toEqual(["FILE_NOT_FOUND", "OK"]);
    const crossOrder = await Promise.all([addFile(order, owner), addFile(other, owner)]);
    const crossKey = key();
    const cross = await Promise.all([reason(remove(owner, order, crossOrder[0]!.publicId, crossKey)), reason(remove(owner, other, crossOrder[1]!.publicId, crossKey))]);
    expect(cross.sort()).toEqual(["FILE_NOT_FOUND", "OK"]);
  });

  it("L3: a file restored by staff and removed again counts once, with its latest bytes", async () => {
    const order = await newOrder();
    h.clock.advance(120_000);
    const file = await addFile(order, owner);
    await remove(owner, order, file.publicId);
    await db.db.update(orderFiles).set({ deletedAt: null, purgeAfter: null }).where(eq(orderFiles.id, file.id));
    expect(await db.db.transaction((tx) => customerRemovalUsage(order.id, tx))).toEqual({ files: 0, bytes: 0 });
    await remove(owner, order, file.publicId);
    expect(await db.db.select().from(orderFileCustomerRemovals).where(eq(orderFileCustomerRemovals.fileId, file.id))).toHaveLength(2);
    expect(await db.db.transaction((tx) => customerRemovalUsage(order.id, tx))).toEqual({ files: 1, bytes: 1024 });
  });

  it("L4: the retention purge of a removed file deletes its removal record (actor, key)", async () => {
    const order = await newOrder();
    h.clock.advance(120_000);
    const file = await addFile(order, owner);
    await remove(owner, order, file.publicId);
    expect(await db.db.select().from(orderFileCustomerRemovals).where(eq(orderFileCustomerRemovals.fileId, file.id))).toHaveLength(1);
    await db.db.update(orderFiles).set({ purgeAfter: new Date(h.clock.now().getTime() - 1000) }).where(eq(orderFiles.id, file.id));
    await h.jobs.enqueue("files.retention", {});
    await h.jobs.runAll("files.retention");
    expect((await db.db.select().from(orderFiles).where(eq(orderFiles.id, file.id)))[0]!.purgedAt).not.toBeNull();
    expect(await db.db.select().from(orderFileCustomerRemovals).where(eq(orderFileCustomerRemovals.fileId, file.id))).toHaveLength(0);
  });
});

