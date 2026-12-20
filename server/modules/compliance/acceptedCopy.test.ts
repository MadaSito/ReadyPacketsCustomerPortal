/**
 * Increment 21 (R25-R29, T7 stamped copies): stamping rule, both insert sites, encryption + MAC, rollback on copy
 * failure, replay, snapshots, reads (owner/staff, audit, integrity), purge erasure, legacy/imported rows, and the stamp
 * formatter (EST/EDT and DST change days). All data is synthetic (Zeus Greene, Clara Frost, project Ice Queen).
 */
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestDeps, fakePrincipal } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { DomainError, notFound } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { SessionPrincipal, SessionTransport } from "../../core/types.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { users } from "../identity/schema.js";
import type { OnboardingModule } from "../onboarding/index.js";
import type { OrdersModule } from "../orders/index.js";
import { unfencedPurgeRunForTests, type TrashParticipant } from "../trash/ports.js";
import * as acceptanceSchema from "./acceptanceSchema.js";
import { ACCEPTED_COPY_MAC_PURPOSE, acceptedCopyAad, formatStampInstant, stampsAcceptedCopy } from "./acceptedCopy.js";
import { createComplianceModule } from "./index.js";
import * as policyEnforcementSchema from "./policyEnforcementSchema.js";
import * as policyNoticesSchema from "./policyNoticesSchema.js";
import { complianceRouter } from "./router.js";
import * as complianceSchema from "./schema.js";

const { policyAcceptedCopies, policyAcceptances, policyDocuments } = complianceSchema;
const createCaller = createCallerFactory(complianceRouter);
const noopTransport: SessionTransport = { issue() {}, clear() {} };
const baseNow = new Date("2026-12-04T14:30:00.000Z");
const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

describe("R29 stamp formatter", () => {
  const ny = (iso: string) => formatStampInstant(new Date(iso), "America/New_York");
  it("derives EST in winter and EDT in summer from the instant", () => {
    expect(ny("2026-12-20T08:49:00.000Z")).toEqual({ displayedAt: "December 20, 2026, 3:49 AM EST (UTC-05:00)", abbreviation: "EST", offset: "-05:00" });
    expect(ny("2026-07-04T16:05:00.000Z")).toEqual({ displayedAt: "July 4, 2026, 12:05 PM EDT (UTC-04:00)", abbreviation: "EDT", offset: "-04:00" });
  });
  it("switches exactly at the DST change instants (2026-03-08 and 2026-11-01)", () => {
    expect(ny("2026-03-08T06:59:00.000Z").displayedAt).toBe("March 8, 2026, 1:59 AM EST (UTC-05:00)");
    expect(ny("2026-03-08T07:00:00.000Z").displayedAt).toBe("March 8, 2026, 3:00 AM EDT (UTC-04:00)");
    expect(ny("2026-11-01T05:30:00.000Z").displayedAt).toBe("November 1, 2026, 1:30 AM EDT (UTC-04:00)");
    expect(ny("2026-11-01T06:30:00.000Z").displayedAt).toBe("November 1, 2026, 1:30 AM EST (UTC-05:00)");
  });
  it("UTC default and a zone without a letter abbreviation", () => {
    expect(formatStampInstant(new Date("2026-12-20T08:49:00.000Z"), "UTC").displayedAt).toBe("December 20, 2026, 8:49 AM UTC (UTC+00:00)");
    expect(formatStampInstant(new Date("2026-12-20T08:49:00.000Z"), "Asia/Kolkata").offset).toBe("+05:30");
  });
  it("stamping rule: flag OR the enabled agreement-gate policy", () => {
    const id = "01J00000000000000000000000";
    expect(stampsAcceptedCopy({ publicId: id, stampAcceptedCopy: true }, { enabled: false, policyPublicId: null })).toBe(true);
    expect(stampsAcceptedCopy({ publicId: id, stampAcceptedCopy: false }, { enabled: true, policyPublicId: id })).toBe(true);
    expect(stampsAcceptedCopy({ publicId: id, stampAcceptedCopy: false }, { enabled: false, policyPublicId: id })).toBe(false);
    expect(stampsAcceptedCopy({ publicId: id, stampAcceptedCopy: false }, { enabled: true, policyPublicId: null })).toBe(false);
  });
});

describe("increment 21 stamped accepted copies (R25-R28)", () => {
  let tdb: TestDb;
  let admin: SessionPrincipal;
  let staff: SessionPrincipal;
  let zeus: SessionPrincipal;
  let clara: SessionPrincipal;
  const names = new Map<number, string>();

  beforeAll(async () => {
    tdb = await createTestDb({
      schema: { users, ...complianceSchema, ...acceptanceSchema, ...policyNoticesSchema, ...policyEnforcementSchema },
    });
    const { deps } = createTestDeps({ db: tdb.db, now: baseNow });
    const seed = [
      { role: "admin" as const, email: "admin-inc21@example.test", name: "Ada Admin" },
      { role: "staff" as const, email: "staff-inc21@example.test", name: "Sam Staff" },
      { role: "customer" as const, email: "zeus.greene@example.test", name: "Zeus Greene" },
      { role: "customer" as const, email: "clara.frost@example.test", name: "Clara Frost" },
    ];
    const principals: SessionPrincipal[] = [];
    for (const [idx, u] of seed.entries()) {
      const publicId = ulid(baseNow.getTime() + idx * 100);
      const [res] = await tdb.db.insert(users).values({
        publicId, customerRef: null,
        emailEnc: deps.crypto.encrypt(u.email, `users.email:${publicId}`),
        emailIndex: `${idx + 1}`.padStart(64, "c"),
        nameEnc: deps.crypto.encrypt(u.name, `users.name:${publicId}`),
        role: u.role, status: "active", emailVerifiedAt: baseNow, createdAt: baseNow, updatedAt: baseNow,
      });
      names.set(res.insertId, u.name);
      principals.push(fakePrincipal({ userId: res.insertId, userPublicId: publicId, role: u.role, stepUpAt: baseNow, mfaVerifiedAt: baseNow }));
    }
    [admin, staff, zeus, clara] = principals as [SessionPrincipal, SessionPrincipal, SessionPrincipal, SessionPrincipal];
  }, 60_000);

  afterAll(async () => {
    if (tdb) await tdb.cleanup();
  });

  function harness() {
    const h = createTestDeps({ db: tdb.db, now: baseNow });
    const trash: TrashParticipant[] = [];
    const alerts: unknown[] = [];
    const all = [admin, staff, zeus, clara];
    h.services.identity = {
      async getUser(userId: number) {
        const p = all.find((x) => x.userId === userId);
        return p ? { id: p.userId, publicId: p.userPublicId, customerRef: null, email: "x@example.test", name: names.get(userId)!, role: p.role, status: "active" } : null;
      },
      async getUsersByIds() { return new Map(); },
      async findCustomerIds() { return []; },
      sessions: {
        async getState(sessionId: string) {
          const p = all.find((x) => x.sessionId === sessionId);
          return p ? {
            sessionId: p.sessionId, userId: p.userId, userPublicId: p.userPublicId, role: p.role, userStatus: "active" as const,
            live: true, revokedAt: null, mfaVerifiedAt: p.mfaVerifiedAt, stepUpAt: p.stepUpAt,
            absoluteExpiresAt: new Date(baseNow.getTime() + 3_600_000), authMethod: p.authMethod,
          } : null;
        },
        async assertCurrent(principal: SessionPrincipal) {
          const p = all.find((x) => x.sessionId === principal.sessionId);
          if (!p) throw new DomainError("UNAUTHENTICATED", "SESSION_NOT_CURRENT", "Session not current.");
          return { pendingSteps: [], role: p.role, stepUpAt: p.stepUpAt, mfaVerifiedAt: p.mfaVerifiedAt };
        },
      },
    } as unknown as typeof h.services.identity;
    h.services.orders = {
      async assertCanReadOrder() { throw notFound("ORDER_NOT_FOUND"); },
      async listAccessibleOrderIds() { return { all: true as const }; },
      async getOrderRefById() { return null; },
      async listWorkflowPhasePolicyUsages() { return []; },
      async resolveWorkflowStageLabels() { return new Map<string, string>(); },
      gates: { registerProvider() {}, async assertCustomerMayWork() {} },
    } as unknown as OrdersModule;
    h.services.trash = { register(participant: TrashParticipant) { trash.push(participant); } } as unknown as typeof h.services.trash;
    h.services.onboarding = {
      async lockHeadForShare() {},
      async getPolicyWizardUsage() {
        return { usedByEnabledPublished: false, usedByDisabledPublished: false, usedByDraft: false, publishedVersionNumber: null, stepLabels: [] };
      },
    } as unknown as OnboardingModule;
    h.services.opsAlerts = { async emit(input: unknown) { alerts.push(input); } } as unknown as typeof h.services.opsAlerts;
    const compliance = createComplianceModule(h.deps);
    h.services.compliance = compliance;
    const caller = (session: SessionPrincipal) => createCaller({
      services: h.services, session, request: newRequestContext("http"), transport: noopTransport,
    });
    return { h, compliance, trash, alerts, caller };
  }

  let slugSeq = 0;
  async function publish(c: ReturnType<typeof harness>["compliance"], options: { stamp?: boolean; typed?: boolean } = {}) {
    slugSeq += 1;
    const created = await c.policies.admin.createDocument(admin, {
      slug: `inc21-copy-${slugSeq}`, title: `Ice Queen Agreement ${slugSeq}`, audience: "customer", requiresAcceptance: true,
      requiresTypedSignature: options.typed ?? false, ...(options.stamp === undefined ? {} : { stampAcceptedCopy: options.stamp }),
      versionLabel: "1.0", contentFormat: "safe_markdown", bodyText: `## Ice Queen ${slugSeq}\n\nSynthetic terms **for** testing.`,
    });
    await c.policies.admin.publishVersion(admin, { versionPublicId: created.draftVersionPublicId, effectiveAt: baseNow });
    return created;
  }
  const copiesFor = async (acceptancePublicId: string) => {
    const [acc] = await tdb.db.select().from(policyAcceptances).where(eq(policyAcceptances.publicId, acceptancePublicId));
    return acc ? tdb.db.select().from(policyAcceptedCopies).where(eq(policyAcceptedCopies.acceptanceId, acc.id)) : [];
  };

  it("an unstamped policy gets no copy; the owner read says so (S23) and audits nothing", async () => {
    const { h, compliance } = harness();
    const doc = await publish(compliance);
    const acc = await compliance.policies.accept(zeus, { versionPublicId: doc.draftVersionPublicId, contentHash: doc.contentHash });
    expect(await copiesFor(acc.acceptancePublicId)).toEqual([]);
    await expect(compliance.policies.myAcceptedCopy(zeus, acc)).resolves.toMatchObject({ state: "none", copy: null, fingerprint: null });
    const status = await compliance.policies.myStatus(zeus);
    expect(status.acceptances.find((a) => a.acceptancePublicId === acc.acceptancePublicId)?.acceptedCopy).toBeNull();
    expect(h.audit.named("policy.accepted_copy.viewed")).toEqual([]);
  });

  it("flag on: one encrypted copy with a correct MAC, zone and display-name snapshots; replay writes none", async () => {
    const { h, compliance } = harness();
    await h.settings.set("platform.business_time_zone", "America/New_York");
    const doc = await publish(compliance, { stamp: true });
    const acc = await compliance.policies.accept(zeus, { versionPublicId: doc.draftVersionPublicId, contentHash: doc.contentHash });
    const rows = await copiesFor(acc.acceptancePublicId);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({ stampFormat: 1, sourceContentHash: doc.contentHash, erasedAt: null });
    expect(row.copyEnc).not.toContain("Zeus");
    const json = h.deps.crypto.decrypt(row.copyEnc!, acceptedCopyAad(row.publicId));
    expect(row.copyMac).toBe(h.deps.crypto.pseudonym(json, ACCEPTED_COPY_MAC_PURPOSE));
    expect(JSON.parse(json)).toEqual({
      acceptedAtUtc: "2026-12-04T14:30:00.000Z", bodyText: expect.stringContaining("Synthetic terms"), contentFormat: "safe_markdown",
      displayTimeZone: "America/New_York", displayedAt: "December 4, 2026, 9:30 AM EST (UTC-05:00)",
      legalEntity: "Ready Packets Consulting LLC", method: "portal_checkbox", signerName: "Zeus Greene",
      title: expect.stringContaining("Ice Queen Agreement"), versionLabel: "1.0",
    });
    const replay = await compliance.policies.accept(zeus, { versionPublicId: doc.draftVersionPublicId, contentHash: doc.contentHash });
    expect(replay).toMatchObject({ duplicate: true, acceptancePublicId: acc.acceptancePublicId });
    expect(await copiesFor(acc.acceptancePublicId)).toHaveLength(1);

    // Later profile rename and zone change do not alter the stored copy.
    names.set(zeus.userId, "Zeus Renamed");
    await h.settings.set("platform.business_time_zone", "UTC");
    try {
      const read = await compliance.policies.myAcceptedCopy(zeus, acc);
      expect(read).toMatchObject({ state: "available", fingerprint: sha256(json), copyPublicId: row.publicId });
      expect(read.copy).toMatchObject({ signerName: "Zeus Greene", displayTimeZone: "America/New_York" });
    } finally {
      names.set(zeus.userId, "Zeus Greene");
    }
    expect(h.audit.named("policy.accepted_copy.viewed")).toEqual([
      expect.objectContaining({ attributes: { viewer_role: "customer", copy_sequence: 1 }, resource: { type: "policy_acceptance", publicId: acc.acceptancePublicId } }),
    ]);
    expect(JSON.stringify(h.audit.named("policy.accepted_copy.viewed"))).not.toContain("Zeus");
    const status = await compliance.policies.myStatus(zeus);
    expect(status.acceptances.find((a) => a.acceptancePublicId === acc.acceptancePublicId)?.acceptedCopy).toBe("available");
  });

  it("agreement-gate policy without the flag: copy with the typed name; admin output shows the gate stamping", async () => {
    const { h, compliance } = harness();
    const doc = await publish(compliance, { stamp: false });
    await h.settings.set("orders.agreement_gate", { enabled: true, policyPublicId: doc.documentPublicId, signatureMode: "typed_name" });
    const acc = await compliance.policies.accept(zeus, {
      versionPublicId: doc.draftVersionPublicId, contentHash: doc.contentHash, method: "typed_signature", signerName: "  Zeus   Greene ",
    });
    const [row] = await copiesFor(acc.acceptancePublicId);
    const copy = JSON.parse(h.deps.crypto.decrypt(row!.copyEnc!, acceptedCopyAad(row!.publicId)));
    expect(copy).toMatchObject({ method: "typed_signature", signerName: "Zeus Greene", displayTimeZone: "UTC" });
    const listed = (await compliance.policies.admin.listDocuments(admin)).find((d) => d.documentPublicId === doc.documentPublicId);
    expect(listed).toMatchObject({ stampAcceptedCopy: false, stampedByAgreementGate: true });
    const detail = await compliance.policies.admin.getDocument(admin, doc.documentPublicId);
    expect(detail.document).toMatchObject({ stampAcceptedCopy: false, stampedByAgreementGate: true });
  });

  it("welcome-wizard insert site writes a copy; a forced copy failure rolls the acceptance back", async () => {
    const { h, compliance } = harness();
    const doc = await publish(compliance, { stamp: true });
    const wizard = await tdb.db.transaction((tx) => compliance.policies.acceptOnboardingInTx(tx, {
      userId: clara.userId, actorRole: "customer", versionPublicId: doc.draftVersionPublicId, contentHash: doc.contentHash,
      signatureMode: "checkbox", expectedKind: "standard",
    }));
    expect(wizard.duplicate).toBe(false);
    expect(await copiesFor(wizard.acceptancePublicId)).toHaveLength(1);

    const other = await publish(compliance, { stamp: true });
    const original = h.deps.crypto.encrypt.bind(h.deps.crypto);
    const spy = vi.spyOn(h.deps.crypto, "encrypt").mockImplementation((plain, aad) => {
      if (aad.startsWith("policy_accepted_copies.copy:")) throw new Error("synthetic copy failure");
      return original(plain, aad);
    });
    try {
      await expect(compliance.policies.accept(clara, { versionPublicId: other.draftVersionPublicId, contentHash: other.contentHash })).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    const [otherDoc] = await tdb.db.select().from(policyDocuments).where(eq(policyDocuments.publicId, other.documentPublicId));
    expect(await tdb.db.select().from(policyAcceptances).where(eq(policyAcceptances.documentId, otherDoc!.id))).toEqual([]);
  });

  it("reads: others get NOT_FOUND, staff read is audited as staff, a tampered copy is refused with an ops alert", async () => {
    const { h, compliance, alerts, caller } = harness();
    const doc = await publish(compliance, { stamp: true });
    const { acceptancePublicId } = await compliance.policies.accept(zeus, { versionPublicId: doc.draftVersionPublicId, contentHash: doc.contentHash });
    const acc = { acceptancePublicId };
    await expect(compliance.policies.myAcceptedCopy(clara, acc)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(caller(clara).policies.myAcceptedCopy(acc)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(caller(zeus).policies.admin.acceptanceLog.acceptedCopy(acc)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const viaStaff = await caller(staff).policies.admin.acceptanceLog.acceptedCopy(acc);
    expect(viaStaff).toMatchObject({ state: "available", copy: { signerName: "Zeus Greene" } });
    expect(h.audit.named("policy.accepted_copy.viewed").at(-1)).toMatchObject({ attributes: { viewer_role: "staff" } });

    const [row] = await copiesFor(acc.acceptancePublicId);
    await tdb.db.update(policyAcceptedCopies).set({ copyMac: "0".repeat(64) }).where(eq(policyAcceptedCopies.id, row!.id));
    const errors = vi.spyOn(h.deps.logger, "error");
    await expect(compliance.policies.myAcceptedCopy(zeus, acc)).rejects.toMatchObject({ code: "CONFLICT", reasonCode: "ACCEPTED_COPY_INTEGRITY" });
    expect(alerts).toEqual([expect.objectContaining({ source: "compliance", code: "ACCEPTED_COPY_INTEGRITY", dedupKey: `accepted_copy:${row!.publicId}` })]);
    expect(JSON.stringify([alerts, errors.mock.calls])).not.toMatch(/Zeus|Synthetic terms/u);
    errors.mockRestore();
    // L-C1: security audit event, recorded before the throw; acceptance id + reason code only.
    const failed = h.audit.named("policy.accepted_copy.integrity_failed");
    expect(failed).toEqual([expect.objectContaining({
      category: "security", outcome: "failed", reasonCode: "ACCEPTED_COPY_MAC_MISMATCH",
      resource: { type: "policy_acceptance", publicId: acc.acceptancePublicId }, attributes: { viewer_role: "customer" },
    })]);
    expect(JSON.stringify(failed)).not.toMatch(/Zeus|Synthetic terms/u);
    // Decrypt failure is also audited, with its own reason code, even when the alert emit fails.
    h.services.opsAlerts = { async emit() { throw new Error("synthetic alert outage"); } } as unknown as typeof h.services.opsAlerts;
    await tdb.db.update(policyAcceptedCopies).set({ copyEnc: "AAAA" }).where(eq(policyAcceptedCopies.id, row!.id));
    await expect(compliance.policies.admin.acceptanceLog.acceptedCopy(staff, acc))
      .rejects.toMatchObject({ reasonCode: "ACCEPTED_COPY_INTEGRITY" });
    expect(h.audit.named("policy.accepted_copy.integrity_failed").at(-1))
      .toMatchObject({ reasonCode: "ACCEPTED_COPY_DECRYPT_FAILED", attributes: { viewer_role: "staff" } });
  });

  it("customer purge erases copyEnc and keeps the evidence; legacy and imported acceptances have no copy", async () => {
    const { compliance, trash } = harness();
    await compliance.init?.();
    const doc = await publish(compliance, { stamp: true });
    const acc = await compliance.policies.accept(clara, { versionPublicId: doc.draftVersionPublicId, contentHash: doc.contentHash });
    const [before] = await copiesFor(acc.acceptancePublicId);
    const participant = trash.find((p) => p.module === "compliance")!;
    const result = await participant.purge!({ kind: "customer", id: clara.userId, publicId: clara.userPublicId, batchId: ulid() } as never,
      unfencedPurgeRunForTests(ulid()));
    expect(result.deleted.policyAcceptedCopyTexts).toBeGreaterThanOrEqual(1);
    const [after] = await copiesFor(acc.acceptancePublicId);
    expect(after).toMatchObject({ copyEnc: null, copyMac: before!.copyMac, publicId: before!.publicId, sourceContentHash: before!.sourceContentHash });
    expect(after!.erasedAt).not.toBeNull();
    await expect(compliance.policies.myAcceptedCopy(clara, acc)).resolves.toMatchObject({ state: "erased", copy: null, copyPublicId: before!.publicId });

    // Imported acceptance row (portable import path): no copy is ever written.
    const [docRow] = await tdb.db.select().from(policyDocuments).where(eq(policyDocuments.publicId, doc.documentPublicId));
    const [accRow] = await tdb.db.select().from(policyAcceptances).where(eq(policyAcceptances.publicId, acc.acceptancePublicId));
    const importedId = ulid();
    await tdb.db.insert(policyAcceptances).values({
      publicId: importedId, userId: zeus.userId, documentId: docRow!.id, policyVersionId: accRow!.policyVersionId,
      versionContentHash: doc.contentHash, acceptedAt: baseNow, requestId: ulid(), method: "portal_checkbox", context: "portal",
      origin: "import", createdAt: baseNow,
    });
    await expect(compliance.policies.myAcceptedCopy(zeus, { acceptancePublicId: importedId })).resolves.toMatchObject({ state: "none" });
  });

  it("updateDocument: omitting stampAcceptedCopy keeps it; setting it changes it; both are audited", async () => {
    const { h, compliance } = harness();
    const doc = await publish(compliance, { stamp: true });
    const base = { documentPublicId: doc.documentPublicId, title: "Ice Queen Agreement kept", audience: "customer" as const,
      requiresAcceptance: true, requiresTypedSignature: false, active: true };
    const version = async () => (await compliance.policies.admin.getDocument(admin, doc.documentPublicId)).document.version;
    await compliance.policies.admin.updateDocument(admin, { ...base, expectedVersion: await version() });
    expect((await compliance.policies.admin.getDocument(admin, doc.documentPublicId)).document.stampAcceptedCopy).toBe(true);
    await compliance.policies.admin.updateDocument(admin, { ...base, expectedVersion: await version(), stampAcceptedCopy: false });
    expect((await compliance.policies.admin.getDocument(admin, doc.documentPublicId)).document.stampAcceptedCopy).toBe(false);
    const updates = h.audit.named("policy.document.updated").filter((e) => e.resource?.publicId === doc.documentPublicId);
    expect(updates.map((e) => e.attributes?.stamp_accepted_copy)).toEqual([undefined, false]);
    expect(h.audit.named("policy.document.created").find((e) => e.resource?.publicId === doc.documentPublicId)?.attributes)
      .toMatchObject({ stamp_accepted_copy: true });
    const fresh = await publish(compliance);
    expect((await compliance.policies.admin.getDocument(admin, fresh.documentPublicId)).document.stampAcceptedCopy).toBe(false);
  });

  describe("typed-signature upgrade (lead ruling; reviewer M-C1)", () => {
    const typed = (name: string) => ({ method: "typed_signature" as const, signerName: name });

    it("A: flag on, checkbox then typed with a different name -> copy 2 is the latest; replay adds none; history", async () => {
      const { h, compliance, caller } = harness();
      const doc = await publish(compliance, { stamp: true });
      const ver = { versionPublicId: doc.draftVersionPublicId, contentHash: doc.contentHash };
      const first = await compliance.policies.accept(clara, ver);
      const [copy1] = await copiesFor(first.acceptancePublicId);
      expect(copy1).toMatchObject({ sequence: 1, method: "portal_checkbox" });

      // The gate now requires a typed name on this policy; Clara was renamed in between.
      await h.settings.set("orders.agreement_gate", { enabled: true, policyPublicId: doc.documentPublicId, signatureMode: "typed_name" });
      names.set(clara.userId, "Clara Winter");
      try {
        const upgraded = await compliance.policies.accept(clara, { ...ver, ...typed("Clara Winter") });
        expect(upgraded).toMatchObject({ acceptancePublicId: first.acceptancePublicId, duplicate: false });
        const replay = await compliance.policies.accept(clara, { ...ver, ...typed("Clara Winter") });
        expect(replay.duplicate).toBe(true);
      } finally {
        names.set(clara.userId, "Clara Frost");
      }
      const rows = (await copiesFor(first.acceptancePublicId)).sort((a, b) => a.sequence - b.sequence);
      expect(rows.map((r) => [r.sequence, r.method])).toEqual([[1, "portal_checkbox"], [2, "typed_signature"]]);
      // Copy 1 is never rewritten.
      expect(rows[0]).toEqual(copy1);
      const [accRow] = await tdb.db.select().from(policyAcceptances).where(eq(policyAcceptances.publicId, first.acceptancePublicId));

      const mine = await compliance.policies.myAcceptedCopy(clara, { acceptancePublicId: first.acceptancePublicId });
      expect(mine).toMatchObject({
        state: "available", sequence: 2, superseded: false, history: [], copyPublicId: rows[1]!.publicId,
        copy: { method: "typed_signature", signerName: "Clara Winter", acceptedAtUtc: accRow!.acceptedAt.toISOString() },
      });
      // Customers can't select a copy (strict input) and can't read another customer's acceptance.
      await expect(caller(clara).policies.myAcceptedCopy({ acceptancePublicId: first.acceptancePublicId, copyPublicId: rows[0]!.publicId } as never))
        .rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(caller(zeus).policies.myAcceptedCopy({ acceptancePublicId: first.acceptancePublicId })).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(caller(zeus).policies.admin.acceptanceLog.acceptedCopy({ acceptancePublicId: first.acceptancePublicId, copyPublicId: rows[0]!.publicId }))
        .rejects.toMatchObject({ code: "FORBIDDEN" });

      // Staff: latest by default plus history; open the earlier copy by its public id (same audit event).
      const latest = await caller(staff).policies.admin.acceptanceLog.acceptedCopy({ acceptancePublicId: first.acceptancePublicId });
      expect(latest).toMatchObject({ sequence: 2, superseded: false });
      expect(latest.history).toEqual([
        { copyPublicId: rows[0]!.publicId, sequence: 1, method: "portal_checkbox", createdAt: rows[0]!.createdAt, erased: false },
      ]);
      const earlier = await caller(staff).policies.admin.acceptanceLog.acceptedCopy({ acceptancePublicId: first.acceptancePublicId, copyPublicId: rows[0]!.publicId });
      expect(earlier).toMatchObject({
        sequence: 1, superseded: true, copy: { method: "portal_checkbox", signerName: "Clara Frost" },
        history: [expect.objectContaining({ sequence: 2, method: "typed_signature" })],
      });
      expect(h.audit.named("policy.accepted_copy.viewed").slice(-2).map((e) => e.attributes)).toEqual([{ viewer_role: "staff", copy_sequence: 2 }, { viewer_role: "staff", copy_sequence: 1 }]);
      // A copy id from another acceptance is NOT_FOUND.
      const other = await publish(compliance, { stamp: true });
      const otherAcc = await compliance.policies.accept(clara, { versionPublicId: other.draftVersionPublicId, contentHash: other.contentHash });
      const [otherCopy] = await copiesFor(otherAcc.acceptancePublicId);
      await expect(compliance.policies.admin.acceptanceLog.acceptedCopy(staff, {
        acceptancePublicId: first.acceptancePublicId, copyPublicId: otherCopy!.publicId,
      })).rejects.toMatchObject({ code: "NOT_FOUND" });
      // L-C4: myStatus reports the LATEST copy's state, whatever the earlier copies are.
      await tdb.db.update(policyAcceptedCopies).set({ copyEnc: null, erasedAt: baseNow }).where(eq(policyAcceptedCopies.id, rows[0]!.id));
      const status = await compliance.policies.myStatus(clara);
      expect(status.acceptances.find((a) => a.acceptancePublicId === first.acceptancePublicId)?.acceptedCopy).toBe("available");
      await tdb.db.update(policyAcceptedCopies).set({ copyEnc: null, erasedAt: baseNow }).where(eq(policyAcceptedCopies.id, rows[1]!.id));
      await tdb.db.update(policyAcceptedCopies).set({ copyEnc: rows[0]!.copyEnc, erasedAt: null }).where(eq(policyAcceptedCopies.id, rows[0]!.id));
      const status2 = await compliance.policies.myStatus(clara);
      expect(status2.acceptances.find((a) => a.acceptancePublicId === first.acceptancePublicId)?.acceptedCopy).toBe("erased");
      await h.settings.set("orders.agreement_gate", { enabled: false, policyPublicId: null, signatureMode: "checkbox" });
    });

    it("B: flag off, checkbox (no copy), then the gate policy with a typed name -> copy 1 at upgrade", async () => {
      const { h, compliance } = harness();
      const doc = await publish(compliance, { stamp: false });
      const ver = { versionPublicId: doc.draftVersionPublicId, contentHash: doc.contentHash };
      const first = await compliance.policies.accept(zeus, ver);
      expect(await copiesFor(first.acceptancePublicId)).toEqual([]);
      await h.settings.set("orders.agreement_gate", { enabled: true, policyPublicId: doc.documentPublicId, signatureMode: "typed_name" });
      await compliance.policies.accept(zeus, { ...ver, ...typed("Zeus Greene") });
      const rows = await copiesFor(first.acceptancePublicId);
      expect(rows.map((r) => [r.sequence, r.method])).toEqual([[1, "typed_signature"]]);
      await expect(compliance.policies.myAcceptedCopy(zeus, { acceptancePublicId: first.acceptancePublicId })).resolves.toMatchObject({
        state: "available", sequence: 1, copy: { method: "typed_signature", signerName: "Zeus Greene" },
      });
      await h.settings.set("orders.agreement_gate", { enabled: false, policyPublicId: null, signatureMode: "checkbox" });
    });

    it("a failed copy write fails the upgrade (row stays checkbox, no new copy)", async () => {
      const { h, compliance } = harness();
      const doc = await publish(compliance, { stamp: true });
      const ver = { versionPublicId: doc.draftVersionPublicId, contentHash: doc.contentHash };
      const first = await compliance.policies.accept(zeus, ver);
      await h.settings.set("orders.agreement_gate", { enabled: true, policyPublicId: doc.documentPublicId, signatureMode: "typed_name" });
      const original = h.deps.crypto.encrypt.bind(h.deps.crypto);
      const spy = vi.spyOn(h.deps.crypto, "encrypt").mockImplementation((plain, aad) => {
        if (aad.startsWith("policy_accepted_copies.copy:")) throw new Error("synthetic copy failure");
        return original(plain, aad);
      });
      try {
        await expect(compliance.policies.accept(zeus, { ...ver, ...typed("Zeus Greene") })).rejects.toThrow();
      } finally {
        spy.mockRestore();
      }
      const [accRow] = await tdb.db.select().from(policyAcceptances).where(eq(policyAcceptances.publicId, first.acceptancePublicId));
      expect(accRow!.method).toBe("portal_checkbox");
      expect((await copiesFor(first.acceptancePublicId)).map((r) => r.sequence)).toEqual([1]);
      await h.settings.set("orders.agreement_gate", { enabled: false, policyPublicId: null, signatureMode: "checkbox" });
    });

    it("welcome-wizard upgrade writes the next copy; purge erases the text of both copies", async () => {
      const { h, compliance, trash } = harness();
      await compliance.init?.();
      const doc = await publish(compliance, { stamp: true });
      const base = { userId: clara.userId, actorRole: "customer" as const, versionPublicId: doc.draftVersionPublicId,
        contentHash: doc.contentHash, expectedKind: "standard" as const };
      const first = await tdb.db.transaction((tx) => compliance.policies.acceptOnboardingInTx(tx, { ...base, signatureMode: "checkbox" }));
      await tdb.db.transaction((tx) => compliance.policies.acceptOnboardingInTx(tx, { ...base, signatureMode: "typed_name", signerName: "Clara Frost" }));
      const rows = await copiesFor(first.acceptancePublicId);
      expect(rows.map((r) => [r.sequence, r.method]).sort()).toEqual([[1, "portal_checkbox"], [2, "typed_signature"]]);

      const participant = trash.find((p) => p.module === "compliance")!;
      await participant.purge!({ kind: "customer", id: clara.userId, publicId: clara.userPublicId, batchId: ulid() } as never,
        unfencedPurgeRunForTests(ulid()));
      const after = await copiesFor(first.acceptancePublicId);
      expect(after).toHaveLength(2);
      for (const r of after) {
        const was = rows.find((x) => x.id === r.id)!;
        expect(r).toMatchObject({ copyEnc: null, copyMac: was.copyMac, sequence: was.sequence, method: was.method, sourceContentHash: was.sourceContentHash });
        expect(r.erasedAt).not.toBeNull();
      }
      const staffView = await compliance.policies.admin.acceptanceLog.acceptedCopy(staff, { acceptancePublicId: first.acceptancePublicId });
      expect(staffView).toMatchObject({ state: "erased", sequence: 2, history: [expect.objectContaining({ sequence: 1, erased: true })] });
      void h;
    });
  });
});
