import { createHash, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { openPackage } from "../../../portable/src/index.js";
import { createTestDeps, fakePrincipal, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { ulid } from "../../core/ids.js";
import { DomainError } from "../../core/errors.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { JobResult, SessionPrincipal } from "../../core/types.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { createBillingProfileModule } from "../billingProfile/index.js";
import * as billingProfileSchema from "../billingProfile/schema.js";
import { orderPolicyAcceptances } from "../compliance/acceptanceSchema.js";
import { createComplianceModule } from "../compliance/index.js";
import { policyEnforcementActions, policyEnforcementPreferences } from "../compliance/policyEnforcementSchema.js";
import { policyAcceptances, policyDocuments, policyVersions } from "../compliance/schema.js";
import { examplePdf } from "../files/fixtures.test-support.js";
import { createFilesModule } from "../files/index.js";
import * as filesSchema from "../files/schema.js";
import { createIdentityModule } from "../identity/index.js";
import * as identitySchema from "../identity/schema.js";
import { createOrdersModule } from "../orders/index.js";
import { ordersRouter } from "../orders/router.js";
import { fakeIdentity, insertUser, ordersTestSchema } from "../orders/testSupport.js";
import { workflowDefinitionSchema } from "../orders/workflowTypes.js";
import * as ordersSchema from "../orders/schema.js";
import { copyExact, inPrivateWorkspace } from "./custody.js";
import { buildPlan, supportsPhaseEvidence, type JsonRecord, type PortableInputRecord } from "./importPlanning.js";
import { customerBillingProfile, customerIdentity, groupLinkProblem, orderTrashProblem, projectedOrder, trashOf } from "./importShapes.js";
import { createPortableModule } from "./index.js";
import * as portableSchema from "./schema.js";
import { REDACTED_PAYLOAD, createPortableTrashParticipant, sealedClosure } from "./trash.js";
import { unfencedPurgeRunForTests } from "../trash/ports.js";
import { PORTABLE_EXPORT_JOB, PORTABLE_IMPORT_JOB, PORTABLE_RETENTION_JOB } from "./transferPolicy.js";

const testSchema = {
  ...identitySchema, ...ordersSchema, ...filesSchema, ...portableSchema, ...billingProfileSchema,
  orderPolicyAcceptances, policyAcceptances, policyDocuments, policyVersions, policyEnforcementActions, policyEnforcementPreferences,
};
const CREATED = new Date("2025-07-15T17:07:33.123Z");
const CUSTOMER_EMAIL = "case.owner@example.test";
const AUTH_MARKER = "source-password-hash-must-not-travel";
const PDF = examplePdf();
const PASSPHRASE = randomBytes(26).toString("base64url");
const ADMIN_PASSWORD = "synthetic portable verifier password";
const FILE_HASH = createHash("sha256").update(PDF).digest("hex");
const OFFERING_SNAPSHOT = {
  packetNumber: 2, tier: "Standard" as const, outcome: "Documented findings",
  timeline: "Five business days", deliverables: [{ title: "Summary", detail: "Reviewed findings and next steps" }],
};
const OFFERING_PRICE = {
  subtotalMinor: 2500, discountMinor: 375, discountLabel: "Fixture bundle discount", totalMinor: 2125,
  promoDiscountMinor: 125, promoLabel: "Fixture promo",
};

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = [];
  for await (const item of iterable) result.push(item);
  return result;
}

function distinctKeyConfig() {
  const keys = { current: "target", keys: { target: randomBytes(32).toString("base64") } };
  return { dataKeyring: keys, indexKey: randomBytes(32).toString("base64"), pseudonymKey: randomBytes(32).toString("base64") };
}

async function environment(t: TestDb, installationId: string) {
  const h = createTestDeps({ db: t.db, config: { ...distinctKeyConfig(), installationId, canonicalOrigin: `https://${installationId}.example.test` } });
  const admins: SessionPrincipal[] = [];
  const assuranceFixture: Pick<TestHarness["services"]["assurance"], "getAssuranceState"> = {
    getAssuranceState: async () => ({
      mfaEnrolled: true, strongFactorEnrolled: true, recoveryCodesAcknowledged: true, recoveryCodesPending: false,
      passkeyCount: 0, totpEnrolled: true, method: "authenticator",
    }),
  };
  h.services.assurance = assuranceFixture as TestHarness["services"]["assurance"];
  const identity = createIdentityModule(h.deps);
  h.services.identity = identity;
  const signInAdmin = async (email: string): Promise<SessionPrincipal> => {
    const signed = await identity.auth.signIn({ email, password: ADMIN_PASSWORD }, { userAgent: "vitest" });
    await identity.sessions.markMfaVerified(signed.sessionId, { proof: "strong" });
    const issued = await identity.sessions.markStepUp(signed.sessionId, { proof: "strong" });
    const principal = await identity.sessionResolver.resolve({ token: issued.token, transport: "cookie" });
    if (!principal || principal.state !== "full" || !principal.stepUpAt) throw new Error("Expected a full stepped-up admin session");
    return principal;
  };
  h.services.jobAdmin = { isDraining: async () => false } as TestHarness["services"]["jobAdmin"];
  h.services.orders = createOrdersModule(h.deps);
  h.services.files = createFilesModule(h.deps);
  h.services.billingProfile = createBillingProfileModule(h.deps);
  h.services.compliance = createComplianceModule(h.deps);
  h.services.portable = createPortableModule(h.deps);
  for (const email of ["first.admin@example.test", "second.admin@example.test"]) {
    const user = await t.db.transaction((tx) => identity.auth.insertUser(tx, {
      email, name: "Synthetic administrator", role: "admin", status: "active", origin: "test", emailVerifiedAt: h.clock.now(),
    }));
    await identity.setPassword(user.id, ADMIN_PASSWORD, { mustChange: false });
    admins.push(await signInAdmin(email));
  }
  return { ...h, admins };
}

describe("portable transfer across isolated MySQL installations", () => {
  let sourceDb: TestDb;
  let targetDb: TestDb;
  let source: Awaited<ReturnType<typeof environment>>;
  let target: Awaited<ReturnType<typeof environment>>;
  let archive: Buffer;
  let sourceCustomer: { userId: number; publicId: string; customerRef: string };
  let sourceOrderId: string;

  beforeAll(async () => {
    sourceDb = await createTestDb({ schema: testSchema });
    targetDb = await createTestDb({ schema: testSchema });
    source = await environment(sourceDb, "portable-source");
    target = await environment(targetDb, "portable-target");
    sourceCustomer = await sourceDb.db.transaction((tx) => source.services.identity.createPendingCustomer({
      email: CUSTOMER_EMAIL, name: "Synthetic Case Owner", createdAt: CREATED,
    }, { tx }));
    await sourceDb.db.update(identitySchema.users).set({ passwordHash: AUTH_MARKER })
      .where(eq(identitySchema.users.id, sourceCustomer.userId));
    const order = await sourceDb.db.transaction((tx) => source.services.orders.importOrder({
      importId: ulid(), sourceInstallationId: "synthetic-source-fixture", sourceOrderPublicId: ulid(),
      targetOwnerUserId: sourceCustomer.userId, projectName: "Synthetic order", statusKey: "submitted",
      ...OFFERING_PRICE, currency: "USD", createdAt: CREATED, submittedAt: CREATED, editable: false,
      lineItems: [{ sourcePublicId: ulid(), productPublicId: null, productVersion: null, name: "Fixture line",
        description: "", features: [], ...OFFERING_SNAPSHOT, unitPriceMinor: 2500, currency: "USD", quantity: 1, lineTotalMinor: 2500 }],
      statusHistory: [{ sourcePublicId: ulid(), fromStatus: null, toStatus: "submitted", actorRole: "system",
        reasonCode: "SOURCE_FIXTURE", occurredAt: CREATED }],
    }, tx));
    sourceOrderId = order.publicId;
    const stage = await source.storage.put(source.storage.newKey("staging"), PDF);
    await sourceDb.db.transaction((tx) => source.services.files.adoptVerifiedObject({
      principal: source.admins[0]!, orderId: order.id, orderPublicId: order.publicId, ownerUserId: sourceCustomer.userId,
      displayName: "fixture.pdf", category: "deliverable", visibility: "customer_visible", stagedObject: stage,
      destinationKey: source.storage.newKey("files"), contentType: "application/pdf", createdAt: CREATED,
    }, tx));
  }, 60_000);

  afterAll(async () => {
    await Promise.all([sourceDb?.cleanup(), targetDb?.cleanup()]);
  });

  async function capture() {
    const created = await source.services.portable.startExport(source.admins[0]!, {
      selection: { kind: "orders", ids: [sourceOrderId] }, passphrase: PASSPHRASE,
    });
    expect(created.state).toBe("queued");
    expect(JSON.stringify(source.jobs.enqueued)).not.toContain(PASSPHRASE);
    expect(await source.jobs.runAll(PORTABLE_EXPORT_JOB)).toEqual([expect.objectContaining({ outcome: "completed" })]);
    const completed = await source.services.portable.openExport(source.admins[0]!, created.exportId);
    const payload = Buffer.concat(await collect(completed.stream as AsyncIterable<Buffer>));
    await completed.finish("completed");
    return payload;
  }

  it("exports a selected complete order and independently verifies ciphertext, record coverage, and excluded auth material", async () => {
    archive = await capture();
    const [row] = await sourceDb.db.select().from(portableSchema.portableExports);
    expect(row?.sha256).toMatch(/^[a-f0-9]{64}$/);
    if (!row?.sha256 || !row.size) throw new Error("no export receipt");
    expect(row.counts).toMatchObject({ customers: 1, orders: 1, order_items: 1, files: 1, file_versions: 1, objects: 1 });
    await inPrivateWorkspace(async (dir) => {
      const localPath = `${dir}/fixture.rpkg`;
      await copyExact(source.storage, row.storageKey, localPath, { size: row.size!, sha256: row.sha256! });
      const pkg = await openPackage({ input: localPath, passphrase: PASSPHRASE });
      try {
        const report = await pkg.verify();
        expect(report.ok).toBe(true);
        const records = await collect(pkg.allRecords());
        expect(records.find((entry) => entry.type === "orders")?.record).toMatchObject({
          subtotal: { amountMinor: OFFERING_PRICE.subtotalMinor, currency: "USD" },
          discount: { amountMinor: OFFERING_PRICE.discountMinor, currency: "USD" },
          discountLabel: OFFERING_PRICE.discountLabel, total: { amountMinor: OFFERING_PRICE.totalMinor, currency: "USD" },
          promoDiscount: { amountMinor: OFFERING_PRICE.promoDiscountMinor, currency: "USD" }, promoLabel: OFFERING_PRICE.promoLabel,
        });
        expect(pkg.manifest.exclusions.map((entry) => entry.category)).toEqual(expect.arrayContaining(["promotions", "cart-upsell-offers", "security-operations", "policy-notices", "report-definitions",
          "ephemeral-access", "phase-workspace", "operational-diagnostics", "installation-configuration", "trash-operations"]));
        expect(records.find((entry) => entry.type === "order-items")?.record).toMatchObject({
          ...OFFERING_SNAPSHOT, tier: "standard", lineTotal: { amountMinor: OFFERING_PRICE.subtotalMinor, currency: "USD" },
        });
        const recordData = JSON.stringify(records);
        expect(recordData).not.toContain(AUTH_MARKER);
        expect(recordData).not.toContain(PASSPHRASE);
        // Auth material is checked by field name and record type. Matching the whole serialized text is unreliable:
        // random identifiers such as a customer number can spell "MFA" by chance.
        const fieldNames = new Set<string>();
        const collectFieldNames = (value: unknown): void => {
          if (Array.isArray(value)) { value.forEach(collectFieldNames); return; }
          if (value !== null && typeof value === "object") {
            for (const [name, child] of Object.entries(value)) { fieldNames.add(name); collectFieldNames(child); }
          }
        };
        collectFieldNames(records);
        const authMaterial = /password|mfa|session|storageKey/i;
        // R14: customer.mfaMethod is the sole permitted MFA setting field; secrets, codes and recovery material are still excluded.
        expect([...fieldNames].filter((name) => authMaterial.test(name) && name !== "mfaMethod")).toEqual([]);
        expect(records.map((entry) => entry.type).filter((type) => authMaterial.test(type))).toEqual([]);
        expect(Buffer.concat(await collect(await pkg.openObject(FILE_HASH) as AsyncIterable<Buffer>))).toEqual(PDF);
      } finally { await pkg.close(); }
    });
  });

  it("verifies and dry-plans, rolls back unaudited approval, resumes a lost fencing claim, and imports read-only orders/files", async () => {
    const admin = target.admins[0]!;
    const data = target.services.portable;
    const uploaded = await data.upload(admin, Readable.from(archive));
    const planned = await data.verifyAndPlan(admin, { importId: uploaded.importId, passphrase: PASSPHRASE });
    expect(planned.phase).toBe("planned");
    expect(planned.plan?.counts).toMatchObject({ creates: expect.any(Number), conflicts: 0, links: 0 });
    expect(await target.services.identity.getUserByPublicId(sourceCustomer.publicId)).toBeNull();
    expect(JSON.stringify(planned)).not.toContain(CUSTOMER_EMAIL);
    await expect(data.approve(admin, { importId: uploaded.importId, planDigest: "a".repeat(64) })).rejects.toMatchObject({ reasonCode: "PORTABLE_REVIEW_STALE" });
    target.audit.failRecords = true;
    await expect(data.approve(admin, { importId: uploaded.importId, planDigest: planned.planDigest! })).rejects.toMatchObject({ code: "AUDIT_UNAVAILABLE" });
    target.audit.failRecords = false;
    expect((await data.getImport(admin, uploaded.importId)).phase).toBe("planned");
    expect(target.jobs.enqueued).toHaveLength(0);
    const currentSession = vi.spyOn(target.services.identity.sessions, "assertCurrent").mockRejectedValueOnce(
      new DomainError("UNAUTHENTICATED", "SESSION_NOT_CURRENT", "Sign in again."),
    );
    try {
      await expect(data.approve(admin, { importId: uploaded.importId, planDigest: planned.planDigest! }))
        .rejects.toMatchObject({ reasonCode: "SESSION_NOT_CURRENT" });
      expect((await data.getImport(admin, uploaded.importId)).phase).toBe("planned");
      expect(target.jobs.enqueued).toHaveLength(0);
    } finally { currentSession.mockRestore(); }
    await expect(data.accept(admin, { importId: uploaded.importId, planDigest: planned.planDigest!, independentChecks: true }))
      .rejects.toMatchObject({ reasonCode: "PORTABLE_ACCEPTANCE_NOT_READY" });
    await data.approve(admin, { importId: uploaded.importId, planDigest: planned.planDigest! });
    const job = target.jobs.enqueued.find((entry) => entry.type === PORTABLE_IMPORT_JOB);
    const handler = target.jobs.handlers.get(PORTABLE_IMPORT_JOB);
    if (!handler || !job) throw new Error("missing import job");
    const lostClaim = new Error("Fixture claim lost");
    let fences = 0;
    await expect(handler({
      jobId: job.jobId, type: job.type, payload: job.payload as never, attempt: 1, fencingToken: 1,
      correlationId: uploaded.importId, signal: new AbortController().signal,
      assertStillOwned: async () => { fences += 1; if (fences === 4) throw lostClaim; },
    })).rejects.toBe(lostClaim);
    expect((await data.getImport(admin, uploaded.importId)).phase).toBe("approved");
    expect(await target.services.identity.getUserByPublicId(sourceCustomer.publicId)).toBeNull();
    const moveImpl = target.storage.move.bind(target.storage);
    const move = vi.spyOn(target.storage, "move");
    move.mockImplementationOnce(async function (from, to) {
      await moveImpl(from, to);
      throw new Error("Fixture interruption after private object move");
    });
    const recovered = (fence: number): Promise<JobResult> => handler({
      jobId: job.jobId, type: job.type, payload: job.payload as never, attempt: fence, fencingToken: fence,
      correlationId: uploaded.importId, signal: new AbortController().signal, assertStillOwned: async () => {},
    });
    await expect(recovered(2)).rejects.toThrow("Fixture interruption");
    expect((await data.getImport(admin, uploaded.importId)).phase).toBe("objects-prepared");
    expect(await targetDb.db.select().from(filesSchema.orderFiles)).toHaveLength(0);
    move.mockRestore();
    expect(await recovered(3)).toMatchObject({ outcome: "completed" });
    await target.jobs.runAll(PORTABLE_IMPORT_JOB);
    const detail = await data.getImport(admin, uploaded.importId);
    expect(detail.phase).toBe("reconciled");
    expect(detail.reconciliation).toMatchObject({ discrepancies: 0, objects: 1, verifiedObjects: 1 });
    expect(new Set(detail.steps.map((step) => step.operationId)).size).toBe(detail.steps.length);
    const imported = await target.services.identity.getUserByPublicId(sourceCustomer.publicId);
    expect(imported).toMatchObject({ email: CUSTOMER_EMAIL, status: "pending_activation", role: "customer", hasPassword: false, emailVerified: false, createdAt: CREATED });
    const [order] = await targetDb.db.select().from(ordersSchema.orders);
    expect(order).toMatchObject({ lockState: "imported_read_only", ownerUserId: imported?.id, ...OFFERING_PRICE, submittedAt: CREATED, createdAt: CREATED });
    const [line] = await targetDb.db.select().from(ordersSchema.orderLineItems);
    expect(line).toMatchObject({ orderId: order?.id, ...OFFERING_SNAPSHOT, lineTotalMinor: OFFERING_PRICE.subtotalMinor });
    const [file] = await targetDb.db.select().from(filesSchema.orderFiles);
    expect(file).toMatchObject({ ownerUserId: imported?.id, orderId: order?.id, sha256: FILE_HASH, createdAt: CREATED });
    if (!file || !order) throw new Error("missing target records");
    expect(await target.storage.get(file.storageKey).then(async (stream) => Buffer.concat(await collect(stream as AsyncIterable<Buffer>)))).toEqual(PDF);
    await expect(target.services.orders.assertCanReadOrder(fakePrincipal(), order.publicId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(data.accept(admin, { importId: uploaded.importId, planDigest: planned.planDigest!, independentChecks: true }))
      .rejects.toMatchObject({ reasonCode: "PORTABLE_ACCEPTANCE_NOT_READY" });
    expect((await data.accept(target.admins[1]!, { importId: uploaded.importId, planDigest: planned.planDigest!, independentChecks: true })).phase)
      .toBe("accepted");
  });

  it("reimports the exact same package as immutable links without creating customers, orders or files again", async () => {
    const admin = target.admins[0]!;
    const data = target.services.portable;
    const uploaded = await data.upload(admin, Readable.from(archive));
    const planned = await data.verifyAndPlan(admin, { importId: uploaded.importId, passphrase: PASSPHRASE });
    expect(planned.plan?.counts).toMatchObject({ creates: 0, conflicts: 0, links: expect.any(Number) });
    expect(planned.plan!.counts.links).toBeGreaterThan(2);
    await data.approve(admin, { importId: uploaded.importId, planDigest: planned.planDigest! });
    expect(await target.jobs.runAll(PORTABLE_IMPORT_JOB)).toEqual([expect.objectContaining({ outcome: "completed" })]);
    expect(await targetDb.db.select().from(ordersSchema.orders)).toHaveLength(1);
    expect(await targetDb.db.select().from(filesSchema.orderFiles)).toHaveLength(1);
  });

  it("passes real downstream session revalidation for a live import approver and refuses a revoked approval", async () => {
    const sessionDb = await createTestDb({ schema: testSchema });
    try {
      const env = await environment(sessionDb, "portable-real-sessions");
      const [revoked, live] = env.admins;
      if (!revoked || !live) throw new Error("Missing admin fixtures");
      const data = env.services.portable;
      const payload = archive ?? await capture();
      const queue = async (admin: SessionPrincipal) => {
        const uploaded = await data.upload(admin, Readable.from(payload));
        const planned = await data.verifyAndPlan(admin, { importId: uploaded.importId, passphrase: PASSPHRASE });
        await data.approve(admin, { importId: uploaded.importId, planDigest: planned.planDigest! });
        return uploaded.importId;
      };

      const revokedImport = await queue(revoked);
      await env.services.identity.sessions.revoke(revoked.sessionId, "test_revoked");
      expect(await env.jobs.runAll(PORTABLE_IMPORT_JOB)).toEqual([
        { outcome: "failed", reasonCode: "PORTABLE_APPLY_REFUSED", retryable: false },
      ]);
      expect(await data.getImport(live, revokedImport)).toMatchObject({ phase: "failed", state: "refused", reconciliation: null });
      expect(await sessionDb.db.select().from(ordersSchema.orders)).toHaveLength(0);
      expect(await sessionDb.db.select().from(filesSchema.orderFiles)).toHaveLength(0);

      const adopt = env.services.files.adoptVerifiedObject.bind(env.services.files);
      const recheck = vi.spyOn(env.services.files, "adoptVerifiedObject").mockImplementation(async (input, tx) => {
        await env.services.identity.sessions.assertCurrent(input.principal, tx);
        return adopt(input, tx);
      });
      try {
        const liveImport = await queue(live);
        expect(await env.jobs.runAll(PORTABLE_IMPORT_JOB)).toEqual([expect.objectContaining({ outcome: "completed" })]);
        expect((await data.getImport(live, liveImport)).phase).toBe("reconciled");
        expect(recheck).toHaveBeenCalledTimes(1);
        expect(await sessionDb.db.select().from(filesSchema.orderFiles)).toHaveLength(1);
      } finally {
        recheck.mockRestore();
      }
    } finally {
      await sessionDb.cleanup();
    }
  }, 20_000);

  it("refuses tampering before planning or writing business rows", async () => {
    const admin = target.admins[0]!;
    const data = target.services.portable;
    const bytes = Buffer.from(archive);
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
    const uploaded = await data.upload(admin, Readable.from(bytes));
    await expect(data.verifyAndPlan(admin, { importId: uploaded.importId, passphrase: PASSPHRASE })).rejects.toMatchObject({
      reasonCode: "PORTABLE_VERIFICATION_REFUSED",
    });
    expect(await data.getImport(admin, uploaded.importId)).toMatchObject({ phase: "failed", state: "refused", plan: null });
    expect(await targetDb.db.select().from(ordersSchema.orders)).toHaveLength(1);
  });

  it("refuses email-based linking to an existing account in a different package and blocks unauthorized actions", async () => {
    const admin = target.admins[0]!;
    const data = target.services.portable;
    const newPackage = await capture();
    const uploaded = await data.upload(admin, Readable.from(newPackage));
    const planned = await data.verifyAndPlan(admin, { importId: uploaded.importId, passphrase: PASSPHRASE });
    expect(planned.plan?.samples).toContainEqual(expect.objectContaining({ disposition: "conflict", reason: "PORTABLE_EMAIL_COLLISION" }));
    await expect(data.approve(admin, { importId: uploaded.importId, planDigest: planned.planDigest! }))
      .rejects.toMatchObject({ reasonCode: "PORTABLE_PLAN_CONFLICTS" });
    await expect(data.listImports(fakePrincipal({ role: "staff" }), {})).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(data.upload({ ...admin, stepUpAt: null }, Readable.from(newPackage))).rejects.toMatchObject({ code: "STEP_UP_REQUIRED" });
    await expect(data.getImport({ ...admin, state: "remediation", pendingSteps: ["enroll_mfa"] }, uploaded.importId))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await targetDb.db.select().from(ordersSchema.orders)).toHaveLength(1);
  });

  it("includes standalone profiles only for all-records scope while selected customers include their orders", async () => {
    await sourceDb.db.transaction((tx) => source.services.identity.createPendingCustomer({
      email: "standalone@example.test", name: "Standalone customer",
    }, { tx }));
    const admin = source.admins[0]!;
    const service = source.services.portable;
    const selected = await service.startExport(admin, { selection: { kind: "customers", ids: [sourceCustomer.publicId] }, passphrase: PASSPHRASE });
    expect(selected.counts).toMatchObject({ customers: 1, orders: 1, files: 1 });
    const all = await service.startExport(admin, { selection: { kind: "all" }, passphrase: PASSPHRASE });
    expect(all.counts).toMatchObject({ customers: 2, orders: 1, files: 1 });
    expect(await source.jobs.runAll(PORTABLE_EXPORT_JOB)).toEqual([
      expect.objectContaining({ outcome: "completed" }), expect.objectContaining({ outcome: "completed" }),
    ]);
    source.clock.advance(24 * 60 * 60_000 + 1);
    await expect(service.openExport({ ...admin, stepUpAt: source.clock.now() }, all.exportId))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
    const [artifact] = await sourceDb.db.select().from(portableSchema.portableExports)
      .where(eq(portableSchema.portableExports.publicId, all.exportId));
    if (!artifact) throw new Error("Missing expiry fixture");
    const retention = source.jobs.handlers.get(PORTABLE_RETENTION_JOB);
    if (!retention) throw new Error("Missing expiry handler");
    const prune = () => retention({
      jobId: ulid(), type: PORTABLE_RETENTION_JOB, payload: {} as never, attempt: 1, fencingToken: 1,
      correlationId: all.exportId, signal: new AbortController().signal, assertStillOwned: async () => {},
    });
    source.audit.failRecords = true;
    try {
      await expect(prune()).rejects.toMatchObject({ code: "AUDIT_UNAVAILABLE" });
      expect(await source.storage.stat(artifact.storageKey)).not.toBeNull();
    } finally { source.audit.failRecords = false; }
    expect(await prune()).toMatchObject({ outcome: "completed" });
    expect(await source.storage.stat(artifact.storageKey)).toBeNull();
  });

  it("preflights exact line totals, current workflow status, and normalized intra-package customer collisions", async () => {
    const customerId = ulid();
    const orderId = ulid();
    const amount = (amountMinor: number) => ({ amountMinor, currency: "USD" });
    const customer = { publicId: customerId, email: "unique.preflight@example.test", preferredName: "Plan fixture", createdAt: null };
    const order = { publicId: orderId, customerPublicId: customerId, status: "submitted",
      subtotal: amount(2500), discount: amount(0), total: amount(2500),
      projectName: "Fixture", orderNumber: "RP-42", currency: "USD", createdAt: CREATED.toISOString() };
    const item = { publicId: ulid(), orderPublicId: orderId, name: "Fixture", sku: "item", quantity: 2, unitPrice: amount(1250), lineTotal: amount(2500) };
    const run = (records: PortableInputRecord[]) => buildPlan(target.deps, {
      inputSha256: "a".repeat(64), manifestSha256: "b".repeat(64), packageId: ulid(),
      sourceSystem: "preflight-source", records, objects: [],
    });
    const wrongMath = await run([
      { type: "customers", record: customer }, { type: "orders", record: order },
      { type: "order-items", record: { ...item, lineTotal: amount(2200) } },
    ]);
    expect(wrongMath.summary.samples).toContainEqual(expect.objectContaining({ reason: "PORTABLE_IMPORT_LINE_TOTAL_MISMATCH" }));
    const wrongDiscount = await run([
      { type: "customers", record: customer }, { type: "orders", record: { ...order, discount: amount(375) } },
      { type: "order-items", record: item },
    ]);
    expect(wrongDiscount.summary.samples).toContainEqual(expect.objectContaining({ reason: "PORTABLE_IMPORT_TOTAL_MISMATCH" }));
    const unknownStatus = await run([
      { type: "customers", record: customer }, { type: "orders", record: { ...order, status: "unrecognized" } },
      { type: "order-items", record: item },
    ]);
    expect(unknownStatus.summary.samples).toContainEqual(expect.objectContaining({ reason: "PORTABLE_ORDER_STATUS_UNSUPPORTED" }));
    const duplicate = await run([
      { type: "customers", record: customer },
      { type: "customers", record: { ...customer, publicId: ulid(), email: customer.email.toUpperCase() } },
    ]);
    expect(duplicate.summary.counts.conflicts).toBe(2);
    expect(duplicate.summary.samples.every((sample) => sample.reason === "PORTABLE_DUPLICATE_CUSTOMER_IDENTIFIERS")).toBe(true);
    expect(await targetDb.db.select().from(ordersSchema.orders)).toHaveLength(1);
  });

  it("does not invent a packet number for an older record that only carried a tier token", () => {
    const money = { amountMinor: 2500, currency: "USD" };
    const order = { publicId: ulid(), projectName: "Legacy fixture", status: "submitted", orderNumber: "RP-42",
      currency: "USD", subtotal: money, discount: { ...money, amountMinor: 0 }, total: money, createdAt: CREATED.toISOString() };
    const line = { publicId: ulid(), name: "Legacy item", sku: "legacy-item", quantity: 1, unitPrice: money, lineTotal: money,
      tier: "standard" };
    const projected = projectedOrder(order, [line], []);
    expect(projected).toMatchObject({ discountLabel: null, promoDiscountMinor: 0, promoLabel: null, lineItems: [{ tier: null }] });
    const discounted = { ...order, discount: { ...money, amountMinor: 300 }, total: { ...money, amountMinor: 2200 } };
    expect(projectedOrder({ ...discounted, promoDiscount: { ...money, amountMinor: 300 }, promoLabel: "Spring code" }, [line], []))
      .toMatchObject({ discountMinor: 300, promoDiscountMinor: 300, promoLabel: "Spring code" });
    expect(() => projectedOrder({ ...discounted, promoDiscount: { ...money, amountMinor: 301 } }, [line], []))
      .toThrow("VALIDATION:PORTABLE_TARGET_POLICY");
    expect(() => projectedOrder({ ...discounted, promoDiscount: { amountMinor: 100, currency: "EUR" } }, [line], []))
      .toThrow("VALIDATION:PORTABLE_TARGET_POLICY");
    expect(() => projectedOrder({ ...discounted, promoDiscount: { ...money, amountMinor: 100 }, promoLabel: "x".repeat(121) }, [line], []))
      .toThrow("VALIDATION:PORTABLE_TARGET_POLICY");
    expect(projected.lineItems[0]?.packetNumber).toBeUndefined();
    expect(() => projectedOrder(order, [{ ...line, packetNumber: 2, tier: "unrecognized" }], []))
      .toThrow("VALIDATION:PORTABLE_TARGET_POLICY");
  });
});

describe("imported order on a format-3 workflow (increment 07, no phase-workspace rows travel)", () => {
  it("opens the phase workspace with no order_stage_progress rows and derives the current phase and progress", async () => {
    const db = await createTestDb({ schema: ordersTestSchema });
    try {
      const h = createTestDeps({ db: db.db });
      const mod = createOrdersModule(h.deps);
      Object.assign(h.services, { orders: mod, identity: fakeIdentity(h, db.db) });
      const admin = await insertUser(h, db.db, { role: "admin", stepUp: true });
      const customer = await insertUser(h, db.db);
      const [{ id: workflowId }] = (await db.db.insert(ordersSchema.orderWorkflows).values({
        publicId: ulid(), workflowKey: "synthetic_phased", name: "Synthetic phased", isDefault: true,
      }).$returningId()) as [{ id: number }];
      const [{ id: workflowVersionId }] = (await db.db.insert(ordersSchema.orderWorkflowVersions).values({
        publicId: ulid(), workflowId, versionNumber: 1, createdByUserId: admin.id,
        definition: workflowDefinitionSchema.parse({
          states: [
            { key: "start", label: "Intake", customerLabel: "Intake", kind: "initial", tone: "neutral" },
            { key: "middle", label: "Review", customerLabel: "Review", kind: "active", tone: "neutral" },
            { key: "finish", label: "Finished", customerLabel: "Finished", kind: "terminal", tone: "success" },
          ],
          transitions: [
            { from: "start", to: "middle", allowedBy: ["staff", "admin"], notifyCustomer: false },
            { from: "middle", to: "finish", allowedBy: ["staff", "admin"], notifyCustomer: false },
          ],
          stages: [
            { key: "intake", customerLabel: "Intake", staffLabel: "Intake", statusKeys: ["start"], actions: {} },
            { key: "review", customerLabel: "Review", staffLabel: "Review", statusKeys: ["middle"], actions: {} },
            { key: "delivery", customerLabel: "Delivery", staffLabel: "Delivery", statusKeys: ["finish"], actions: {} },
          ],
        }),
      }).$returningId()) as [{ id: number }];
      await db.db.update(ordersSchema.orderWorkflows).set({ currentVersionId: workflowVersionId }).where(eq(ordersSchema.orderWorkflows.id, workflowId));
      const imported = await db.db.transaction((tx) => mod.importOrder({
        importId: ulid(), sourceInstallationId: "synthetic-source-fixture", sourceOrderPublicId: ulid(),
        targetOwnerUserId: customer.id, projectName: "Synthetic imported order", statusKey: "middle",
        ...OFFERING_PRICE, currency: "USD", createdAt: CREATED, submittedAt: CREATED, editable: false,
        lineItems: [{ sourcePublicId: ulid(), productPublicId: null, productVersion: null, name: "Fixture line",
          description: "", features: [], ...OFFERING_SNAPSHOT, unitPriceMinor: 2500, currency: "USD", quantity: 1, lineTotalMinor: 2500 }],
        statusHistory: [{ sourcePublicId: ulid(), fromStatus: null, toStatus: "middle", actorRole: "system", reasonCode: "SOURCE_FIXTURE", occurredAt: CREATED }],
      }, tx));
      const [row] = await db.db.select().from(ordersSchema.orders).where(eq(ordersSchema.orders.id, imported.id));
      expect(row).toMatchObject({ workflowVersionId, statusKey: "middle", progressPercent: null, attention: "none", paymentState: "not_required" });
      const progressRows = () => db.db.select().from(ordersSchema.orderStageProgress).where(eq(ordersSchema.orderStageProgress.orderId, imported.id));
      expect(await progressRows()).toHaveLength(0);
      const caller = createCallerFactory(ordersRouter)({ services: h.services, session: customer.principal, request: newRequestContext("test"), transport: { issue() {}, clear() {} } });
      const workspace = await caller.stages.workspace({ orderId: imported.publicId });
      expect(workspace.workflowFormat).toBe(3);
      expect(workspace.currentStageKey).toBe("review");
      expect(workspace.progress.percent).toBeGreaterThan(0);
      expect(workspace.stages.map((stage) => stage.state)).toEqual([expect.not.stringMatching(/future/), expect.not.stringMatching(/future/), "future"]);
    } finally {
      await db.cleanup();
    }
  }, 20_000);
});

describe("increment 10: sealed phase acceptance across installations", () => {
  it("keeps historical phase metadata without importing active evidence, progress, or catalogue colours", async () => {
    const sourceDb = await createTestDb({ schema: testSchema });
    const targetDb = await createTestDb({ schema: testSchema });
    try {
      const source = await environment(sourceDb, "inc10-source");
      const target = await environment(targetDb, "inc10-target");
      const customer = (email: string, name: string) => sourceDb.db.transaction((tx) =>
        source.services.identity.createPendingCustomer({ email, name, createdAt: CREATED }, { tx }));
      const owner = await customer("zeus.greene@example.test", "Zeus Greene");
      const grantee = await customer("grantee@example.test", "Synthetic Grantee");
      const order = await sourceDb.db.transaction((tx) => source.services.orders.importOrder({
        importId: ulid(), sourceInstallationId: "inc10-fixture", sourceOrderPublicId: ulid(),
        targetOwnerUserId: owner.userId, projectName: "Ice Queen", statusKey: "submitted",
        ...OFFERING_PRICE, currency: "USD", createdAt: CREATED, submittedAt: CREATED, editable: false,
        lineItems: [{ sourcePublicId: ulid(), productPublicId: null, productVersion: null, name: "Fixture line",
          description: "", features: [], ...OFFERING_SNAPSHOT, unitPriceMinor: 2500, currency: "USD", quantity: 1, lineTotalMinor: 2500 }],
      }, tx));
      const [sourceOrder] = await sourceDb.db.select().from(ordersSchema.orders).where(eq(ordersSchema.orders.id, order.id));
      const workflowVersionId = sourceOrder!.workflowVersionId;
      const documentPublicId = ulid();
      const versionPublicId = ulid();
      const bodyText = "Synthetic policy body must not travel";
      const contentHash = createHash("sha256").update(bodyText).digest("hex");
      const [{ id: documentId }] = await sourceDb.db.insert(policyDocuments).values({
        publicId: documentPublicId, slug: "phase-policy", title: "Synthetic Phase Policy",
      }).$returningId() as [{ id: number }];
      const [{ id: versionId }] = await sourceDb.db.insert(policyVersions).values({
        publicId: versionPublicId, documentId, versionNumber: 2, versionLabel: "v2",
        status: "published", bodyText, contentHash, effectiveAt: CREATED, publishedAt: CREATED,
      }).$returningId() as [{ id: number }];
      const ownerAcceptance = ulid();
      const granteeAcceptance = ulid();
      const gateAcceptance = ulid();
      const evidenceBase = {
        orderId: order.id, orderPublicId: order.publicId, workflowVersionId, policyDocumentId: documentId, policyVersionId: versionId,
        policyPublicId: documentPublicId, policyVersionNumber: 2, textSha256: contentHash, acceptedAt: CREATED,
        signatureMode: "typed_name" as const, typedNameEnc: "synthetic-hidden-signature",
        sourceAddressEnc: "synthetic-hidden-address", userAgent: "synthetic-hidden-agent", requestId: "synthetic-hidden-request",
      };
      await sourceDb.db.insert(orderPolicyAcceptances).values([
        { ...evidenceBase, publicId: ownerAcceptance, userId: owner.userId, stageKey: "review", gateKey: "phase:review" },
        { ...evidenceBase, publicId: granteeAcceptance, userId: grantee.userId, stageKey: "delivery", gateKey: "phase:delivery" },
        { ...evidenceBase, publicId: gateAcceptance, userId: owner.userId, stageKey: null, gateKey: "order_start" },
      ]);
      const progressBase = { orderId: order.id, workflowVersionId, state: "accepted" as const, openedAt: CREATED, ackAt: CREATED };
      await sourceDb.db.insert(ordersSchema.orderStageProgress).values([
        { ...progressBase, stageKey: "intake", ackSource: "both", ackTextSha256: "b".repeat(64) },
        { ...progressBase, stageKey: "review", ackSource: "both", ackTextSha256: "c".repeat(64),
          ackAt: new Date(CREATED.getTime() + 60_000), ackPolicyAcceptancePublicId: ownerAcceptance, ackPolicyVersion: 2 },
        { ...progressBase, stageKey: "delivery", ackSource: "policy", ackPolicyAcceptancePublicId: granteeAcceptance, ackPolicyVersion: 2 },
        { ...progressBase, stageKey: "skipped", ackSource: "policy", ackAt: null },
      ]);
      const catalogue = ordersSchema.orderStatusCatalog;
      const catalogueBase = { key: "submitted", staffLabel: "Submitted", customerLabel: "Submitted", category: "working" as const };
      await sourceDb.db.insert(catalogue).values({ ...catalogueBase, publicId: ulid(), color: "teal" });
      await targetDb.db.insert(catalogue).values({ ...catalogueBase, publicId: ulid(), color: "brown" });
      const catalogueBefore = await targetDb.db.select().from(catalogue);

      const sourceAdmin = source.admins[0]!;
      const exported = await source.services.portable.startExport(sourceAdmin, {
        selection: { kind: "orders", ids: [order.publicId] }, passphrase: PASSPHRASE,
      });
      expect(await source.jobs.runAll(PORTABLE_EXPORT_JOB)).toEqual([expect.objectContaining({ outcome: "completed" })]);
      const opened = await source.services.portable.openExport(sourceAdmin, exported.exportId);
      const payload = Buffer.concat(await collect(opened.stream as AsyncIterable<Buffer>));
      await opened.finish("completed");
      const acceptedAt = CREATED.toISOString();
      const common = { documentPublicId, title: "Synthetic Phase Policy", versionNumber: 2 };
      const expectedSnapshots = [
        { stageKey: "delivery", source: "policy", acceptedAt, policy: { ...common, acceptancePublicId: granteeAcceptance } },
        { stageKey: "intake", source: "message", acceptedAt },
        { stageKey: "review", source: "both", acceptedAt, policy: { ...common, acceptancePublicId: ownerAcceptance } },
      ];
      await inPrivateWorkspace(async (dir) => {
        const [row] = await sourceDb.db.select().from(portableSchema.portableExports);
        if (!row?.sha256 || !row.size) throw new Error("no export receipt");
        await copyExact(source.storage, row.storageKey, `${dir}/inc10.rpkg`, { size: row.size, sha256: row.sha256 });
        const pkg = await openPackage({ input: `${dir}/inc10.rpkg`, passphrase: PASSPHRASE });
        try {
          expect((await pkg.verify()).issues).toEqual([]);
          expect(pkg.manifest.compatibility.requiredModules).toEqual(["compliance", "core"]);
          const records = await collect(pkg.allRecords()) as PortableInputRecord[];
          expect(records.filter(({ type }) => type === "orders").map(({ record }) => record))
            .toMatchObject([{ phaseAcknowledgements: expectedSnapshots, status: "submitted" }]);
          expect(records.filter(({ type }) => type === "policy-acceptances").map(({ record }) => record)).toEqual([{
            publicId: ownerAcceptance, orderPublicId: order.publicId, stageKey: "review", policyVersionPublicId: versionPublicId,
            customerPublicId: owner.publicId, method: "typed_name", acceptedAt, evidenceNote: null,
          }]);
          expect(records.filter(({ type }) => type === "policy-versions").map(({ record }) => record))
            .toMatchObject([{ publicId: versionPublicId, version: "2", contentSha256: contentHash, contentText: null }]);
          const serialized = JSON.stringify(records);
          for (const excluded of [bodyText, gateAcceptance, grantee.publicId, "grantee@example.test", "synthetic-hidden", "\"color\""]) {
            expect(serialized).not.toContain(excluded);
          }
          const changeAcceptance = (fields: Record<string, unknown>) => records.map((item) => item.type === "policy-acceptances"
            ? { ...item, record: { ...item.record, ...fields } } : item);
          expect(supportsPhaseEvidence(records, true)).toBe(true);
          expect(supportsPhaseEvidence(changeAcceptance({ stageKey: "delivery" }), true)).toBe(false);
          expect(supportsPhaseEvidence(changeAcceptance({ stageKey: undefined }), true)).toBe(false);
          expect(supportsPhaseEvidence(changeAcceptance({ stageKey: undefined }), false)).toBe(true);
          expect(supportsPhaseEvidence(changeAcceptance({ evidenceNote: "unexpected evidence" }), true)).toBe(false);
        } finally { await pkg.close(); }
      });

      const targetAdmin = target.admins[0]!;
      const importer = target.services.portable;
      const uploaded = await importer.upload(targetAdmin, Readable.from(payload));
      const planned = await importer.verifyAndPlan(targetAdmin, { importId: uploaded.importId, passphrase: PASSPHRASE });
      // The order and its line also carry existing source-provenance fields.
      expect(planned.plan?.counts).toMatchObject({ conflicts: 0, heldUnknown: 4 });
      await importer.approve(targetAdmin, { importId: uploaded.importId, planDigest: planned.planDigest! });
      expect(await target.jobs.runAll(PORTABLE_IMPORT_JOB)).toEqual([expect.objectContaining({ outcome: "completed" })]);
      const detail = await importer.getImport(targetAdmin, uploaded.importId);
      expect(detail.reconciliation).toMatchObject({ discrepancies: 0, heldUnknown: 4 });
      expect(JSON.stringify(detail)).not.toContain("Synthetic Phase Policy");
      expect(await targetDb.db.select().from(ordersSchema.orders)).toMatchObject([{ lockState: "imported_read_only" }]);
      expect(await targetDb.db.select().from(ordersSchema.orderStageProgress)).toEqual([]);
      expect(await targetDb.db.select().from(orderPolicyAcceptances)).toEqual([]);
      expect(await targetDb.db.select().from(policyAcceptances)).toEqual([]);
      expect(await targetDb.db.select().from(policyDocuments)).toEqual([]);
      expect(await targetDb.db.select().from(catalogue)).toEqual(catalogueBefore);
      const sealed = await targetDb.db.select().from(portableSchema.portableImportRecords);
      const sealedOrder = sealed.find((item) => item.recordType === "orders")!;
      expect(sealedOrder.encryptedPayload).not.toContain("Synthetic Phase Policy");
      const readSealed = (row: typeof sealedOrder) => JSON.parse(target.deps.crypto.decrypt(row.encryptedPayload,
        `portable.record:${uploaded.importId}:${row.position}:${row.digest}`)) as JsonRecord;
      expect(readSealed(sealedOrder).phaseAcknowledgements).toEqual(expectedSnapshots);
      const sealedAcceptance = sealed.find((item) => item.recordType === "policy-acceptances")!;
      expect(sealedAcceptance.disposition).toBe("hold");
      expect(readSealed(sealedAcceptance)).toMatchObject({ publicId: ownerAcceptance, stageKey: "review" });
      expect(sealedClosure(sealed.map((row) => ({ ...row, record: readSealed(row) })), [`orders:${order.publicId}`]))
        .toContain(`policy-acceptances:${ownerAcceptance}`);
      await expect(targetDb.db.transaction((tx) => target.services.compliance.importPortableEvidence({
        importId: ulid(), sourceInstallationId: "inc10-source", customerIdBySourcePublicId: new Map(), orderBySourcePublicId: new Map(),
        policyAcceptances: [{ publicId: ownerAcceptance, orderPublicId: order.publicId, stageKey: "review",
          policyVersionPublicId: versionPublicId, customerPublicId: owner.publicId, method: "typed_name", acceptedAt, evidenceNote: null }],
      }, tx))).rejects.toMatchObject({ reasonCode: "PORTABLE_PHASE_EVIDENCE_SEALED_ONLY" });
    } finally {
      await Promise.all([sourceDb.cleanup(), targetDb.cleanup()]);
    }
  }, 60_000);
});

describe("increment 08: name parts, saved billing profile and order groups", () => {
  const BILLING = {
    fullName: "Zeus Greene", company: "Ice Queen Studio", email: "billing.zeus@example.test", country: "US", region: "CA",
    addressLine1: "1 Example Way", addressLine2: "", city: "Sampletown", postalCode: "90000", taxId: "",
  };
  const line = (packetNumber: number) => ({
    sourcePublicId: ulid(), productPublicId: null, productVersion: null, name: `Packet ${packetNumber}`, description: "",
    features: [], packetNumber, tier: "Standard" as const, outcome: "Outcome", timeline: "Five business days",
    deliverables: [{ title: "Summary", detail: "Findings" }], unitPriceMinor: 1000, currency: "USD", quantity: 1, lineTotalMinor: 1000,
  });

  it("exports the whole group for one selected addition and imports parts, billing profile and the group link", async () => {
    const sourceDb = await createTestDb({ schema: testSchema });
    const targetDb = await createTestDb({ schema: testSchema });
    try {
      const source = await environment(sourceDb, "inc08-source");
      const target = await environment(targetDb, "inc08-target");
      const customer = await sourceDb.db.transaction((tx) => source.services.identity.createPendingCustomer({
        email: "zeus.greene@example.test", name: "Zeus Greene", createdAt: CREATED,
        nameParts: { firstName: "Zeus", lastName: "Greene", preferredName: "Zed" },
      }, { tx }));
      await sourceDb.db.transaction((tx) => source.services.billingProfile.saveForUserInTx(tx, customer.userId, BILLING,
        { userId: null, role: "system", via: "portable_import" }));
      const order = (packetNumber: number, groupRootOrderId: number | null) => sourceDb.db.transaction((tx) => source.services.orders.importOrder({
        importId: ulid(), sourceInstallationId: "inc08-fixture", sourceOrderPublicId: ulid(), targetOwnerUserId: customer.userId,
        projectName: "Ice Queen", statusKey: "submitted", subtotalMinor: 1000, discountMinor: 0, discountLabel: null, totalMinor: 1000,
        promoDiscountMinor: 0, promoLabel: null, currency: "USD", createdAt: CREATED, submittedAt: CREATED, editable: false,
        lineItems: [line(packetNumber)], statusHistory: [], groupRootOrderId,
      }, tx));
      const root = await order(1, null);
      const addition = await order(2, root.id);

      const admin = source.admins[0]!;
      const started = await source.services.portable.startExport(admin, { selection: { kind: "orders", ids: [addition.publicId] }, passphrase: PASSPHRASE });
      expect(started.counts).toMatchObject({ customers: 1, orders: 2 });
      expect(await source.jobs.runAll(PORTABLE_EXPORT_JOB)).toEqual([expect.objectContaining({ outcome: "completed" })]);
      const opened = await source.services.portable.openExport(admin, started.exportId);
      const payload = Buffer.concat(await collect(opened.stream as AsyncIterable<Buffer>));
      await opened.finish("completed");

      await inPrivateWorkspace(async (dir) => {
        const [row] = await sourceDb.db.select().from(portableSchema.portableExports);
        if (!row?.sha256 || !row.size) throw new Error("no export receipt");
        await copyExact(source.storage, row.storageKey, `${dir}/inc08.rpkg`, { size: row.size, sha256: row.sha256 });
        const pkg = await openPackage({ input: `${dir}/inc08.rpkg`, passphrase: PASSPHRASE });
        try {
          expect((await pkg.verify()).ok).toBe(true);
          const records = await collect(pkg.allRecords());
          const orders = records.filter((entry) => entry.type === "orders").map((entry) => entry.record as Record<string, unknown>);
          const exportedRoot = orders.find((entry) => entry.publicId === root.publicId);
          expect(exportedRoot).toBeDefined();
          expect(exportedRoot).not.toHaveProperty("groupRootOrderPublicId");
          expect(orders.find((entry) => entry.publicId === addition.publicId)).toMatchObject({ groupRootOrderPublicId: root.publicId });
          expect(records.find((entry) => entry.type === "customers")?.record).toMatchObject({
            firstName: "Zeus", lastName: "Greene", preferredName: "Zed", billingProfile: BILLING,
          });
        } finally { await pkg.close(); }
      });

      const data = target.services.portable;
      const targetAdmin = target.admins[0]!;
      const uploaded = await data.upload(targetAdmin, Readable.from(payload));
      const planned = await data.verifyAndPlan(targetAdmin, { importId: uploaded.importId, passphrase: PASSPHRASE });
      expect(planned.plan?.counts).toMatchObject({ conflicts: 0 });
      await data.approve(targetAdmin, { importId: uploaded.importId, planDigest: planned.planDigest! });
      expect(await target.jobs.runAll(PORTABLE_IMPORT_JOB)).toEqual([expect.objectContaining({ outcome: "completed" })]);
      expect((await data.getImport(targetAdmin, uploaded.importId)).reconciliation).toMatchObject({ discrepancies: 0 });

      const imported = await target.services.identity.getUserByPublicId(customer.publicId);
      if (!imported) throw new Error("customer not imported");
      expect(imported.name).toBe("Zeus Greene");
      expect(await target.services.identity.users.namePartsInTx(targetDb.db, imported.id))
        .toMatchObject({ firstName: "Zeus", lastName: "Greene", preferredName: "Zed" });
      expect((await target.services.billingProfile.getForUserInTx(targetDb.db, imported.id))?.details).toEqual(BILLING);
      const rows = await targetDb.db.select().from(ordersSchema.orders);
      const targetRoot = rows.find((entry) => entry.reference === root.reference);
      const targetAddition = rows.find((entry) => entry.reference === addition.reference);
      expect(targetRoot?.groupRootOrderId).toBeNull();
      expect(targetAddition?.groupRootOrderId).toBe(targetRoot?.id);
    } finally {
      await Promise.all([sourceDb.cleanup(), targetDb.cleanup()]);
    }
  }, 40_000);

  it("keeps older records working and refuses inconsistent group links and invalid billing profiles", () => {
    const customerId = ulid();
    // Increment 07 and older exports: display name in preferredName, no parts, no billing profile.
    expect(customerIdentity({ publicId: customerId, firstName: null, lastName: null, preferredName: "Legacy Display Name" }))
      .toEqual({ name: "Legacy Display Name" });
    expect(customerBillingProfile({ publicId: customerId })).toBeNull();
    expect(customerIdentity({ publicId: customerId, firstName: "Zeus", lastName: "Greene", preferredName: null }))
      .toEqual({ name: "Zeus Greene", nameParts: { firstName: "Zeus", lastName: "Greene", preferredName: null } });
    expect(() => customerIdentity({ publicId: customerId, firstName: "Zeus", lastName: "<b>", preferredName: null })).toThrow();
    expect(() => customerBillingProfile({ publicId: customerId, billingProfile: { ...BILLING, country: "USA" } })).toThrow();

    const rootId = ulid();
    const root = { publicId: rootId, customerPublicId: customerId, currency: "USD" };
    const addition = { publicId: ulid(), customerPublicId: customerId, currency: "USD", groupRootOrderPublicId: rootId };
    const byId = (...records: Array<Record<string, unknown> & { publicId: string }>) => new Map(records.map((entry) => [entry.publicId, entry]));
    expect(groupLinkProblem(root, byId(root, addition))).toBeNull();
    expect(groupLinkProblem({ ...root, groupRootOrderPublicId: null }, byId(root))).toBeNull();
    expect(groupLinkProblem(addition, byId(root, addition))).toBeNull();
    expect(groupLinkProblem(addition, byId(addition))).toBe("PORTABLE_ORDER_GROUP_ROOT_MISSING");
    expect(groupLinkProblem({ ...addition, groupRootOrderPublicId: addition.publicId }, byId(root, addition))).toBe("PORTABLE_ORDER_GROUP_INVALID");
    expect(groupLinkProblem(addition, byId({ ...root, currency: "EUR" }, addition))).toBe("PORTABLE_ORDER_GROUP_INVALID");
    expect(groupLinkProblem(addition, byId({ ...root, customerPublicId: ulid() }, addition))).toBe("PORTABLE_ORDER_GROUP_INVALID");
    expect(groupLinkProblem(addition, byId({ ...root, groupRootOrderPublicId: ulid() }, addition))).toBe("PORTABLE_ORDER_GROUP_INVALID");
  });
});

describe("increment 09: trash state, tombstones and erasure of portable copies", () => {
  const TRASHED = new Date("2026-11-20T10:00:00.000Z");
  const PURGED = new Date("2026-11-25T10:00:00.000Z");
  const BATCH = "01JDTRASHBATCH0000000000AA";
  const line = () => ({
    sourcePublicId: ulid(), productPublicId: null, productVersion: null, name: "Packet 1", description: "",
    features: [], packetNumber: 1, tier: "Standard" as const, outcome: "Outcome", timeline: "Five business days",
    deliverables: [{ title: "Summary", detail: "Findings" }], unitPriceMinor: 1000, currency: "USD", quantity: 1, lineTotalMinor: 1000,
  });

  it("an all-records export after a factory reset carries no reset tombstone, while an ordinary tombstone still travels (increment 25, B1 condition 2)", async () => {
    const sourceDb = await createTestDb({ schema: testSchema });
    try {
      const source = await environment(sourceDb, "inc25-reset-source");
      const customer = (email: string, name: string) => sourceDb.db.transaction((tx) =>
        source.services.identity.createPendingCustomer({ email, name, createdAt: CREATED }, { tx }));
      const live = await customer("live.owner@example.test", "Live Owner");
      const purged = await customer("purged.owner@example.test", "Purged Owner");
      const reset = await customer("reset.owner@example.test", "Reset Owner");
      const { users } = identitySchema;
      await sourceDb.db.update(users).set({ trashedAt: TRASHED, purgedAt: PURGED, statusReasonCode: "PURGED" }).where(eq(users.id, purged.userId));
      // The factory reset runner's in-place tombstone: purge_started_at and purged_at set, trash columns cleared.
      await sourceDb.db.update(users).set({
        status: "deactivated", statusReasonCode: "FACTORY_RESET", purgeStartedAt: PURGED, purgedAt: PURGED,
        trashedAt: null, trashBatchId: null, customerRef: null,
      }).where(eq(users.id, reset.userId));

      const admin = source.admins[0]!;
      const started = await source.services.portable.startExport(admin, { selection: { kind: "all" }, passphrase: PASSPHRASE });
      expect(await source.jobs.runAll(PORTABLE_EXPORT_JOB)).toEqual([expect.objectContaining({ outcome: "completed" })]);
      const opened = await source.services.portable.openExport(admin, started.exportId);
      await collect(opened.stream as AsyncIterable<Buffer>);
      await opened.finish("completed");

      await inPrivateWorkspace(async (dir) => {
        const [row] = await sourceDb.db.select().from(portableSchema.portableExports);
        if (!row?.sha256 || !row.size) throw new Error("no export receipt");
        await copyExact(source.storage, row.storageKey, `${dir}/inc25.rpkg`, { size: row.size, sha256: row.sha256 });
        const pkg = await openPackage({ input: `${dir}/inc25.rpkg`, passphrase: PASSPHRASE });
        try {
          expect((await pkg.verify()).ok).toBe(true);
          const records = await collect(pkg.allRecords());
          const customers = records.filter((entry) => entry.type === "customers").map((entry) => (entry.record as { publicId: string }).publicId);
          expect(customers).toContain(live.publicId);
          expect(customers).toContain(purged.publicId);
          expect(customers).not.toContain(reset.publicId);
          expect(JSON.stringify(records)).not.toContain(reset.publicId);
        } finally { await pkg.close(); }
      });

      // The identity port itself, both ways: live only, and with trash state.
      const ids = async (includeTrashed: boolean) => (await sourceDb.db.transaction((tx) =>
        source.services.identity.portableCustomers(tx, null, 500, undefined, includeTrashed ? { includeTrashed: true } : {}))).map((entry) => entry.publicId);
      expect(await ids(false)).not.toContain(reset.publicId);
      expect(await ids(true)).toEqual(expect.arrayContaining([live.publicId, purged.publicId]));
      expect(await ids(true)).not.toContain(reset.publicId);
    } finally {
      await sourceDb.cleanup();
    }
  });

  it("carries trash and tombstones through an all-records migration, then erases this module's copies on purge", async () => {
    const sourceDb = await createTestDb({ schema: testSchema });
    const targetDb = await createTestDb({ schema: testSchema });
    try {
      const source = await environment(sourceDb, "inc09-source");
      const target = await environment(targetDb, "inc09-target");
      const customer = (email: string, name: string) => sourceDb.db.transaction((tx) =>
        source.services.identity.createPendingCustomer({ email, name, createdAt: CREATED }, { tx }));
      const order = (ownerUserId: number) => sourceDb.db.transaction((tx) => source.services.orders.importOrder({
        importId: ulid(), sourceInstallationId: "inc09-fixture", sourceOrderPublicId: ulid(), targetOwnerUserId: ownerUserId,
        projectName: "Ice Queen", statusKey: "submitted", subtotalMinor: 1000, discountMinor: 0, discountLabel: null, totalMinor: 1000,
        promoDiscountMinor: 0, promoLabel: null, currency: "USD", createdAt: CREATED, submittedAt: CREATED, editable: false,
        lineItems: [line()], statusHistory: [{ sourcePublicId: ulid(), fromStatus: null, toStatus: "submitted", actorRole: "system",
          reasonCode: "SOURCE_FIXTURE", occurredAt: CREATED }],
      }, tx));
      const attach = async (target: { id: number; publicId: string }, ownerUserId: number) => {
        const stage = await source.storage.put(source.storage.newKey("staging"), PDF);
        await sourceDb.db.transaction((tx) => source.services.files.adoptVerifiedObject({
          principal: source.admins[0]!, orderId: target.id, orderPublicId: target.publicId, ownerUserId,
          displayName: "fixture.pdf", category: "deliverable", visibility: "customer_visible", stagedObject: stage,
          destinationKey: source.storage.newKey("files"), contentType: "application/pdf", createdAt: CREATED,
        }, tx));
      };
      const live = await customer("zeus.greene@example.test", "Zeus Greene");
      const liveOrder = await order(live.userId);
      const trashed = await customer("trashed.owner@example.test", "Trashed Owner");
      const trashedOrder = await order(trashed.userId);
      await attach(trashedOrder, trashed.userId);
      const gone = await customer("gone.owner@example.test", "Gone Owner");
      const goneOrder = await order(gone.userId);
      const { users } = identitySchema;
      const { orders } = ordersSchema;
      await sourceDb.db.update(users).set({ trashedAt: TRASHED, trashBatchId: BATCH }).where(eq(users.id, trashed.userId));
      await sourceDb.db.update(orders).set({ trashedAt: TRASHED, trashBatchId: BATCH }).where(eq(orders.id, trashedOrder.id));
      await sourceDb.db.update(users).set({ trashedAt: TRASHED, purgedAt: PURGED }).where(eq(users.id, gone.userId));
      await sourceDb.db.update(orders).set({ trashedAt: TRASHED, purgedAt: PURGED, projectName: "Deleted order" }).where(eq(orders.id, goneOrder.id));

      const admin = source.admins[0]!;
      const started = await source.services.portable.startExport(admin, { selection: { kind: "all" }, passphrase: PASSPHRASE });
      expect(await source.jobs.runAll(PORTABLE_EXPORT_JOB)).toEqual([expect.objectContaining({ outcome: "completed" })]);
      const opened = await source.services.portable.openExport(admin, started.exportId);
      const payload = Buffer.concat(await collect(opened.stream as AsyncIterable<Buffer>));
      await opened.finish("completed");

      await inPrivateWorkspace(async (dir) => {
        const [row] = await sourceDb.db.select().from(portableSchema.portableExports);
        if (!row?.sha256 || !row.size) throw new Error("no export receipt");
        await copyExact(source.storage, row.storageKey, `${dir}/inc09.rpkg`, { size: row.size, sha256: row.sha256 });
        const pkg = await openPackage({ input: `${dir}/inc09.rpkg`, passphrase: PASSPHRASE });
        try {
          expect((await pkg.verify()).ok).toBe(true);
          const records = await collect(pkg.allRecords());
          const of = (type: string, publicId: string) => records.find((entry) => entry.type === type &&
            (entry.record as { publicId: string }).publicId === publicId)?.record as Record<string, unknown> | undefined;
          expect(of("customers", live.publicId)).not.toHaveProperty("trash");
          expect(of("orders", liveOrder.publicId)).not.toHaveProperty("trash");
          expect(of("orders", trashedOrder.publicId)?.trash).toMatchObject({ trashedAt: TRASHED.toISOString(), batchId: BATCH, purgedAt: null });
          expect(of("customers", gone.publicId)).toMatchObject({
            email: `deleted-${gone.publicId.toLowerCase()}@tombstone.invalid`, preferredName: "Deleted account", firstName: null,
            trash: { purgedAt: PURGED.toISOString() },
          });
          expect(JSON.stringify(records)).not.toContain("gone.owner@example.test");
          expect(of("orders", goneOrder.publicId)).toMatchObject({ projectName: "Deleted order", trash: { purgedAt: PURGED.toISOString() } });
          const children = records.filter((entry) => (entry.record as { orderPublicId?: string }).orderPublicId === goneOrder.publicId);
          expect(children).toEqual([]);
          expect(records.filter((entry) => entry.type === "files")).toHaveLength(1);
        } finally { await pkg.close(); }
      });

      const data = target.services.portable;
      const targetAdmin = target.admins[0]!;
      const uploaded = await data.upload(targetAdmin, Readable.from(payload));
      const planned = await data.verifyAndPlan(targetAdmin, { importId: uploaded.importId, passphrase: PASSPHRASE });
      expect(planned.plan?.counts).toMatchObject({ conflicts: 0 });
      await data.approve(targetAdmin, { importId: uploaded.importId, planDigest: planned.planDigest! });
      expect(await target.jobs.runAll(PORTABLE_IMPORT_JOB)).toEqual([expect.objectContaining({ outcome: "completed" })]);
      expect((await data.getImport(targetAdmin, uploaded.importId)).reconciliation).toMatchObject({ discrepancies: 0 });

      const targetUsers = await targetDb.db.select().from(users);
      const byPublic = (publicId: string) => targetUsers.find((entry) => entry.publicId === publicId);
      expect(byPublic(live.publicId)).toMatchObject({ trashedAt: null, purgedAt: null });
      expect(byPublic(trashed.publicId)?.trashedAt?.toISOString()).toBe(TRASHED.toISOString());
      expect(byPublic(trashed.publicId)?.purgedAt).toBeNull();
      expect(byPublic(gone.publicId)?.purgedAt).not.toBeNull();
      const targetOrders = await targetDb.db.select().from(orders);
      const byReference = (reference: string) => targetOrders.find((entry) => entry.reference === reference);
      expect(byReference(liveOrder.reference)).toMatchObject({ trashedAt: null, purgedAt: null });
      const movedTrash = byReference(trashedOrder.reference);
      expect(movedTrash?.trashedAt?.toISOString()).toBe(TRASHED.toISOString());
      expect(movedTrash?.purgedAt).toBeNull();
      expect(byReference(goneOrder.reference)).toMatchObject({ projectName: "Deleted order", totalMinor: 1000 });
      expect(byReference(goneOrder.reference)?.purgedAt).not.toBeNull();
      const targetFiles = await targetDb.db.select().from(filesSchema.orderFiles);
      expect(targetFiles.filter((entry) => entry.orderId === movedTrash?.id)).toHaveLength(1);

      // Purge the trashed order on the target: its sealed copies and staged bytes go, other records stay.
      const objectsBefore = await targetDb.db.select().from(portableSchema.portableImportObjects);
      expect(objectsBefore).toHaveLength(1);
      const participant = createPortableTrashParticipant(target.deps);
      if (!movedTrash) throw new Error("trashed order not imported");
      // A replaced purge worker (lost fence) changes nothing: objects stay and no record is redacted.
      const lost = unfencedPurgeRunForTests(ulid(), { assertCurrentInTx: async () => { throw new Error("PURGE_FENCE_LOST"); } });
      await expect(participant.purge!({ kind: "order", id: movedTrash.id, publicId: movedTrash.publicId, batchId: BATCH }, lost))
        .rejects.toThrow("PURGE_FENCE_LOST");
      expect(await targetDb.db.select().from(portableSchema.portableImportObjects)).toHaveLength(1);
      for (const key of [objectsBefore[0]!.escrowKey, objectsBefore[0]!.preparedKey]) expect(await target.storage.stat(key)).not.toBeNull();
      expect((await targetDb.db.select().from(portableSchema.portableImportRecords))
        .some((entry) => entry.encryptedPayload === REDACTED_PAYLOAD)).toBe(false);
      const first = await participant.purge!({ kind: "order", id: movedTrash.id, publicId: movedTrash.publicId, batchId: BATCH }, unfencedPurgeRunForTests(ulid()));
      for (const key of [objectsBefore[0]!.escrowKey, objectsBefore[0]!.preparedKey]) expect(await target.storage.stat(key)).toBeNull();
      const sealed = await targetDb.db.select().from(portableSchema.portableImportRecords);
      const redacted = sealed.filter((entry) => entry.encryptedPayload === REDACTED_PAYLOAD);
      expect(redacted.map((entry) => entry.recordType).sort()).toEqual(["file-versions", "files", "order-items", "order-status-history", "order-status-history", "orders"]);
      expect(first.deleted).toEqual({ portableSealedRecords: redacted.length, portableStagedObjects: 1 });
      expect(redacted.some((entry) => entry.portableId === trashedOrder.publicId)).toBe(true);
      const again = await participant.purge!({ kind: "order", id: movedTrash.id, publicId: movedTrash.publicId, batchId: BATCH }, unfencedPurgeRunForTests(ulid()));
      expect(again.deleted).toEqual({ portableSealedRecords: 0, portableStagedObjects: 0 });
      const owner = byPublic(trashed.publicId)!;
      const customerPurge = await participant.purge!({ kind: "customer", id: owner.id, publicId: owner.publicId, batchId: BATCH }, unfencedPurgeRunForTests(ulid()));
      expect(customerPurge.deleted).toEqual({ portableSealedRecords: 1, portableStagedObjects: 0 });
      const remaining = await targetDb.db.select().from(portableSchema.portableImportRecords);
      expect(remaining.find((entry) => entry.portableId === live.publicId)?.encryptedPayload).not.toBe(REDACTED_PAYLOAD);
      expect(remaining.find((entry) => entry.portableId === liveOrder.publicId)?.encryptedPayload).not.toBe(REDACTED_PAYLOAD);

      // A half-finished permanent deletion never travels.
      await sourceDb.db.update(orders).set({ purgeStartedAt: PURGED }).where(eq(orders.id, trashedOrder.id));
      await expect(source.services.portable.startExport(admin, { selection: { kind: "all" }, passphrase: PASSPHRASE }))
        .rejects.toMatchObject({ reasonCode: "PORTABLE_PURGE_IN_PROGRESS" });
    } finally {
      await Promise.all([sourceDb.cleanup(), targetDb.cleanup()]);
    }
  }, 60_000);

  it("refuses half-purged rows and inconsistent trash state, and keeps ownership closure to owned records", () => {
    const customerId = ulid();
    const trash = { trashedAt: TRASHED.toISOString(), batchId: null, reason: null, purgeStartedAt: null, purgedAt: null };
    const tombstone = { ...trash, purgeStartedAt: PURGED.toISOString(), purgedAt: PURGED.toISOString() };
    expect(trashOf({ publicId: customerId })).toBeNull();
    expect(trashOf({ publicId: customerId, trash })).toMatchObject({ purgedAt: null });
    expect(() => trashOf({ publicId: customerId, trash: { ...trash, purgeStartedAt: PURGED.toISOString() } }))
      .toThrow(expect.objectContaining({ reasonCode: "PORTABLE_PURGE_IN_PROGRESS" }));
    expect(() => trashOf({ publicId: customerId, trash: { ...trash, purgedAt: "2020-01-01T00:00:00.000Z" } })).toThrow();
    const owner = { publicId: customerId };
    const order = { publicId: ulid(), customerPublicId: customerId };
    expect(orderTrashProblem(order, owner, 2)).toBeNull();
    expect(orderTrashProblem({ ...order, trash }, owner, 2)).toBeNull();
    expect(orderTrashProblem(order, { ...owner, trash }, 2)).toBe("PORTABLE_TRASH_STATE_INVALID");
    expect(orderTrashProblem({ ...order, trash }, { ...owner, trash: tombstone }, 0)).toBe("PORTABLE_TRASH_STATE_INVALID");
    expect(orderTrashProblem({ ...order, trash: tombstone }, { ...owner, trash: tombstone }, 0)).toBeNull();
    expect(orderTrashProblem({ ...order, trash: tombstone }, owner, 1)).toBe("PORTABLE_TRASH_STATE_INVALID");
    const rootId = ulid();
    const root = { publicId: rootId, customerPublicId: customerId, currency: "USD", trash };
    const addition = { publicId: ulid(), customerPublicId: customerId, currency: "USD", groupRootOrderPublicId: rootId };
    const byId = new Map<string, JsonRecord>([[rootId, root], [addition.publicId, addition]]);
    expect(groupLinkProblem(addition, byId)).not.toBeNull();

    const fileId = ulid();
    const rows = [
      { recordType: "customers", portableId: customerId, record: owner },
      { recordType: "orders", portableId: order.publicId, record: order },
      { recordType: "orders", portableId: addition.publicId, record: { ...addition, groupRootOrderPublicId: order.publicId, customerPublicId: ulid() } },
      { recordType: "files", portableId: fileId, record: { publicId: fileId, orderPublicId: order.publicId } },
      { recordType: "file-versions", portableId: "v1", record: { publicId: "v1", filePublicId: fileId } },
    ];
    expect([...sealedClosure(rows, [`orders:${order.publicId}`])].sort())
      .toEqual([`file-versions:v1`, `files:${fileId}`, `orders:${order.publicId}`].sort());
    expect(sealedClosure(rows, [`customers:${customerId}`]).has(`orders:${addition.publicId}`)).toBe(false);
  });
});
