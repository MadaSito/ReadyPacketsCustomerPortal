/**
 * Increment 12 (D3/D5) — Welcome wizard compliance policy ports, custom acceptances,
 * strict custom_acceptance isolation, append-only policy_declines evidence + customer purge,
 * onboarding acceptance-log source, and lock-ordered retire/re-scope wizard guard.
 *
 * All data is 100% synthetic (e.g. Zeus Greene, project Ice Queen).
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDeps, fakePrincipal } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { DomainError, notFound } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext, runWithRequestContext } from "../../core/requestContext.js";
import type { DbOrTx, SessionPrincipal, SessionTransport, Tx } from "../../core/types.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { users } from "../identity/schema.js";
import type { OnboardingModule } from "../onboarding/index.js";
import type { OrdersModule } from "../orders/index.js";
import { unfencedPurgeRunForTests, type TrashParticipant } from "../trash/ports.js";
import * as acceptanceSchema from "./acceptanceSchema.js";
import { createComplianceModule } from "./index.js";
import * as policyEnforcementSchema from "./policyEnforcementSchema.js";
import * as policyNoticesSchema from "./policyNoticesSchema.js";
import { complianceRouter } from "./router.js";
import * as complianceSchema from "./schema.js";

const createCaller = createCallerFactory(complianceRouter);
const noopTransport: SessionTransport = { issue() {}, clear() {} };

describe("Increment 12 (D3/D5) — compliance welcome wizard ports, custom acceptances, declines & retire guard", () => {
  let tdb: TestDb;
  let adminPrincipal: SessionPrincipal;
  let adminStaleStepUp: SessionPrincipal;
  let staffPrincipal: SessionPrincipal;
  let zeusPrincipal: SessionPrincipal;
  let otherCustomerPrincipal: SessionPrincipal;

  const baseNow = new Date("2026-12-04T09:00:00.000Z");

  beforeAll(async () => {
    tdb = await createTestDb({
      schema: {
        users,
        ...complianceSchema,
        ...acceptanceSchema,
        ...policyNoticesSchema,
        ...policyEnforcementSchema,
      },
    });

    const cryptoHelper = createTestDeps({ db: tdb.db, now: baseNow });
    const seed = [
      { key: "admin", role: "admin" as const, email: "admin-inc12@example.test", name: "Ada Admin", customerRef: null },
      { key: "staff", role: "staff" as const, email: "staff-inc12@example.test", name: "Sam Staff", customerRef: null },
      { key: "zeus", role: "customer" as const, email: "zeus.greene@example.test", name: "Zeus Greene", customerRef: "RPCUS-A1B2CJJG5" },
      { key: "other", role: "customer" as const, email: "clara.other@example.test", name: "Clara Frost", customerRef: "RPCUS-B2C3DKKH6" },
    ];

    const byKey: Record<string, { id: number; publicId: string; email: string; name: string; role: "admin" | "staff" | "customer"; customerRef: string | null }> = {};
    for (const [idx, u] of seed.entries()) {
      const pubId = ulid(baseNow.getTime() + idx * 100);
      const [res] = await tdb.db.insert(users).values({
        publicId: pubId,
        customerRef: u.customerRef,
        emailEnc: cryptoHelper.deps.crypto.encrypt(u.email, `users.email:${pubId}`),
        emailIndex: `${idx + 1}`.padStart(64, "b"),
        nameEnc: cryptoHelper.deps.crypto.encrypt(u.name, `users.name:${pubId}`),
        role: u.role,
        status: "active",
        emailVerifiedAt: baseNow,
        createdAt: baseNow,
        updatedAt: baseNow,
      });
      byKey[u.key] = {
        id: res.insertId,
        publicId: pubId,
        email: u.email,
        name: u.name,
        role: u.role,
        customerRef: u.customerRef,
      };
    }

    adminPrincipal = fakePrincipal({
      userId: byKey.admin!.id,
      userPublicId: byKey.admin!.publicId,
      role: "admin",
      stepUpAt: baseNow,
      mfaVerifiedAt: baseNow,
    });
    adminStaleStepUp = fakePrincipal({
      userId: byKey.admin!.id,
      userPublicId: byKey.admin!.publicId,
      role: "admin",
      stepUpAt: new Date(baseNow.getTime() - 2 * 3_600_000),
      mfaVerifiedAt: baseNow,
    });
    staffPrincipal = fakePrincipal({
      userId: byKey.staff!.id,
      userPublicId: byKey.staff!.publicId,
      role: "staff",
      stepUpAt: baseNow,
      mfaVerifiedAt: baseNow,
    });
    zeusPrincipal = fakePrincipal({
      userId: byKey.zeus!.id,
      userPublicId: byKey.zeus!.publicId,
      role: "customer",
    });
    otherCustomerPrincipal = fakePrincipal({
      userId: byKey.other!.id,
      userPublicId: byKey.other!.publicId,
      role: "customer",
    });
  }, 60_000);

  afterAll(async () => {
    if (tdb) await tdb.cleanup();
  });

  function makeHarness(opts?: {
    wizardUsage?: (policyPublicId: string, tx?: DbOrTx) => Promise<{
      usedByEnabledPublished: boolean;
      usedByDisabledPublished: boolean;
      usedByDraft: boolean;
      publishedVersionNumber: number | null;
      stepLabels: string[];
    }>;
    onLockHeadForShare?: (tx: Tx) => Promise<void> | void;
  }) {
    const h = createTestDeps({ db: tdb.db, now: baseNow });
    const registeredTrashParticipants: TrashParticipant[] = [];

    const userDirectory = new Map([
      [
        adminPrincipal.userId,
        {
          id: adminPrincipal.userId,
          publicId: adminPrincipal.userPublicId,
          customerRef: null,
          email: "admin-inc12@example.test",
          name: "Ada Admin",
          role: "admin" as const,
          status: "active" as const,
        },
      ],
      [
        staffPrincipal.userId,
        {
          id: staffPrincipal.userId,
          publicId: staffPrincipal.userPublicId,
          customerRef: null,
          email: "staff-inc12@example.test",
          name: "Sam Staff",
          role: "staff" as const,
          status: "active" as const,
        },
      ],
      [
        zeusPrincipal.userId,
        {
          id: zeusPrincipal.userId,
          publicId: zeusPrincipal.userPublicId,
          customerRef: "RPCUS-A1B2CJJG5",
          email: "zeus.greene@example.test",
          name: "Zeus Greene",
          role: "customer" as const,
          status: "active" as const,
        },
      ],
      [
        otherCustomerPrincipal.userId,
        {
          id: otherCustomerPrincipal.userId,
          publicId: otherCustomerPrincipal.userPublicId,
          customerRef: "RPCUS-B2C3DKKH6",
          email: "clara.other@example.test",
          name: "Clara Frost",
          role: "customer" as const,
          status: "active" as const,
        },
      ],
    ]);

    const sessionDirectory = new Map<string, SessionPrincipal>([
      [adminPrincipal.sessionId, adminPrincipal],
      [adminStaleStepUp.sessionId, adminStaleStepUp],
      [staffPrincipal.sessionId, staffPrincipal],
      [zeusPrincipal.sessionId, zeusPrincipal],
      [otherCustomerPrincipal.sessionId, otherCustomerPrincipal],
    ]);

    h.services.identity = {
      async getUser(userId: number) {
        return userDirectory.get(userId) ?? null;
      },
      async getUsersByIds(ids: readonly number[]) {
        const out = new Map();
        for (const id of ids) {
          const u = userDirectory.get(id);
          if (u) {
            out.set(id, {
              ...u,
              emailVerified: true,
              mfaEnabled: u.role !== "customer",
              lastSignedInAt: baseNow,
              createdAt: baseNow,
            });
          }
        }
        return out;
      },
      async findCustomerIds(q: string) {
        const needle = q.trim().toLowerCase();
        const ids: number[] = [];
        for (const u of userDirectory.values()) {
          if (
            u.publicId.toLowerCase() === needle ||
            (u.customerRef && u.customerRef.toLowerCase().includes(needle)) ||
            u.email.toLowerCase().includes(needle) ||
            u.name.toLowerCase().includes(needle)
          ) {
            ids.push(u.id);
          }
        }
        return ids;
      },
      sessions: {
        async getState(sessionId: string) {
          const p = sessionDirectory.get(sessionId);
          if (!p) return null;
          return {
            sessionId: p.sessionId,
            userId: p.userId,
            userPublicId: p.userPublicId,
            role: p.role,
            userStatus: "active" as const,
            live: true,
            revokedAt: null,
            mfaVerifiedAt: p.mfaVerifiedAt,
            stepUpAt: p.stepUpAt,
            absoluteExpiresAt: new Date(h.clock.now().getTime() + 3_600_000),
            authMethod: p.authMethod,
          };
        },
        async assertCurrent(principal: SessionPrincipal) {
          const p = sessionDirectory.get(principal.sessionId);
          if (!p || p.userId !== principal.userId || p.role !== principal.role) {
            throw new DomainError("UNAUTHENTICATED", "SESSION_NOT_CURRENT", "Session not current.");
          }
          return {
            pendingSteps: [],
            role: p.role,
            stepUpAt: p.stepUpAt,
            mfaVerifiedAt: p.mfaVerifiedAt,
          };
        },
      },
    } as unknown as typeof h.services.identity;

    h.services.orders = {
      async assertCanReadOrder() {
        throw notFound("ORDER_NOT_FOUND");
      },
      async assertCanWriteOrder() {
        throw notFound("ORDER_NOT_FOUND");
      },
      async listAccessibleOrderIds() {
        return { all: true as const };
      },
      async getOrderRefById() {
        return null;
      },
      async listWorkflowPhasePolicyUsages() {
        return [];
      },
      async resolveWorkflowStageLabels() {
        return new Map<string, string>();
      },
      gates: {
        registerProvider() {},
        async assertCustomerMayWork() {},
      },
    } as unknown as OrdersModule;

    h.services.trash = {
      register(participant: TrashParticipant) {
        registeredTrashParticipants.push(participant);
      },
    } as unknown as typeof h.services.trash;

    h.services.onboarding = {
      async lockHeadForShare(tx: Tx) {
        await opts?.onLockHeadForShare?.(tx);
      },
      async getPolicyWizardUsage(policyPublicId: string, tx?: DbOrTx) {
        if (opts?.wizardUsage) {
          return opts.wizardUsage(policyPublicId, tx);
        }
        return {
          usedByEnabledPublished: false,
          usedByDisabledPublished: false,
          usedByDraft: false,
          publishedVersionNumber: null,
          stepLabels: [],
        };
      },
    } as unknown as OnboardingModule;

    const notifications: unknown[] = [];
    h.services.engagement = {
      async notify(input: unknown) {
        notifications.push(input);
        return { delivered: true };
      },
    } as unknown as typeof h.services.engagement;

    const compliance = createComplianceModule(h.deps);
    h.services.compliance = compliance;

    return { h, compliance, registeredTrashParticipants, notifications };
  }

  it("creates custom acceptance v1 in one step behind step-up MFA, auto-generates collision-safe slugs, and enforces strict custom_acceptance isolation", async () => {
    const { h, compliance } = makeHarness();
    await compliance.init?.();

    const staleAdminCaller = createCaller({
      services: h.services,
      session: adminStaleStepUp,
      request: newRequestContext("http"),
      transport: noopTransport,
    });
    await expect(
      staleAdminCaller.policies.admin.createCustomAcceptance({
        title: "Ice Queen Charter",
        bodyText: "## Charter\n\nSynthetic welcome charter for project Ice Queen.",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const customerCaller = createCaller({
      services: h.services,
      session: zeusPrincipal,
      request: newRequestContext("http"),
      transport: noopTransport,
    });
    await expect(
      customerCaller.policies.admin.createCustomAcceptance({
        title: "Ice Queen Charter",
        bodyText: "## Charter\n\nSynthetic welcome charter for project Ice Queen.",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const freshAdminCaller = createCaller({
      services: h.services,
      session: adminPrincipal,
      request: newRequestContext("http"),
      transport: noopTransport,
    });

    const custom1 = await freshAdminCaller.policies.admin.createCustomAcceptance({
      title: "Ice Queen Charter",
      bodyText: "## Charter\n\nSynthetic welcome charter for project Ice Queen.",
      requiresTypedSignature: true,
      changeSummary: "Initial welcome charter",
    });
    expect(custom1).toMatchObject({
      slug: "ice-queen-charter",
      title: "Ice Queen Charter",
      kind: "custom_acceptance",
      requiresTypedSignature: true,
      versionNumber: 1,
      versionLabel: "1.0",
      contentFormat: "safe_markdown",
    });

    // Duplicate title auto-generates collision-safe slug suffix
    const custom2 = await compliance.policies.admin.createCustomAcceptance(adminPrincipal, {
      title: "Ice Queen Charter",
      versionLabel: "1.0",
      contentFormat: "plain_text",
      bodyText: "Second synthetic welcome charter for project Ice Queen.",
      requiresTypedSignature: false,
    });
    expect(custom2.slug).toMatch(/^ice-queen-charter-[a-z0-9]+$/);
    expect(custom2.kind).toBe("custom_acceptance");

    // Audits recorded without leaking bodyText, and zero policy_notices scheduled
    expect(
      h.audit.events.some(
        (e) =>
          e.eventName === "policy.document.created" &&
          e.resource?.publicId === custom1.documentPublicId &&
          e.attributes?.kind === "custom_acceptance",
      ),
    ).toBe(true);
    expect(
      h.audit.events.some(
        (e) =>
          e.eventName === "policy.version.published" &&
          e.attributes?.document_public_id === custom1.documentPublicId &&
          e.attributes?.kind === "custom_acceptance",
      ),
    ).toBe(true);
    const scheduledNotices = await tdb.db.select().from(policyNoticesSchema.policyNotices);
    expect(scheduledNotices).toHaveLength(0);

    // Custom acceptance invariant enforced on updateDocument
    const detail = await compliance.policies.admin.getDocument(
      adminPrincipal,
      custom1.documentPublicId,
    );
    expect(detail.document.kind).toBe("custom_acceptance");
    await expect(
      compliance.policies.admin.updateDocument(adminPrincipal, {
        documentPublicId: custom1.documentPublicId,
        expectedVersion: detail.document.version,
        title: detail.document.title,
        audience: "customer",
        requiresAcceptance: true,
        requiresTypedSignature: true,
        active: true,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      reasonCode: "CUSTOM_ACCEPTANCE_INVARIANT",
    });
    await expect(
      compliance.policies.admin.updateDocument(adminPrincipal, {
        documentPublicId: custom1.documentPublicId,
        expectedVersion: detail.document.version,
        title: detail.document.title,
        audience: "all",
        requiresAcceptance: false,
        requiresTypedSignature: true,
        active: true,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      reasonCode: "CUSTOM_ACCEPTANCE_INVARIANT",
    });

    // Create a standard required customer policy alongside custom1 to prove surgical isolation
    const stdDraft = await compliance.policies.admin.createDocument(adminPrincipal, {
      slug: "inc12-refund-policy",
      title: "Ice Queen Refund Policy",
      audience: "customer",
      requiresAcceptance: true,
      requiresTypedSignature: false,
      versionLabel: "1.0",
      contentFormat: "safe_markdown",
      bodyText: "## Refund policy\n\nSynthetic refund terms for project Ice Queen.",
    });
    await compliance.policies.admin.publishVersion(adminPrincipal, {
      versionPublicId: stdDraft.draftVersionPublicId,
      effectiveAt: baseNow,
    });

    // Isolation checks across every public/customer/gate/phase/notice/enforcement/coverage surface
    const publicList = await compliance.policies.listPublished({ callerRole: "customer" });
    expect(publicList.map((p) => p.documentPublicId)).toContain(stdDraft.documentPublicId);
    expect(publicList.map((p) => p.documentPublicId)).not.toContain(custom1.documentPublicId);

    const myStatusBefore = await compliance.policies.myStatus(zeusPrincipal);
    expect(myStatusBefore.published.map((p) => p.documentPublicId)).not.toContain(
      custom1.documentPublicId,
    );
    expect(myStatusBefore.pendingRequired.map((p) => p.documentPublicId)).not.toContain(
      custom1.documentPublicId,
    );

    const requiredGlobal = await compliance.requiredAcceptancesFor(zeusPrincipal.userId, {
      audience: "customer",
    });
    expect(requiredGlobal.map((p) => p.documentPublicId)).toContain(stdDraft.documentPublicId);
    expect(requiredGlobal.map((p) => p.documentPublicId)).not.toContain(custom1.documentPublicId);

    // Order phase & gate ports isolate custom_acceptance
    const phaseInfo = await compliance.acceptance.provider.phasePolicy({
      tx: tdb.db,
      policyPublicId: custom1.documentPublicId,
    });
    expect(phaseInfo.available).toBe(false);
    expect(await compliance.policies.versionForGate(custom1.documentPublicId)).toBeNull();

    const [customVerRow] = await tdb.db
      .select({ id: complianceSchema.policyVersions.id })
      .from(complianceSchema.policyVersions)
      .where(eq(complianceSchema.policyVersions.publicId, custom1.versionPublicId))
      .limit(1);
    expect(await compliance.policies.versionById(customVerRow!.id)).toBeNull();

    // Direct customer portal/registration acceptance of custom1 is refused
    await expect(
      compliance.policies.accept(zeusPrincipal, {
        versionPublicId: custom1.versionPublicId,
        contentHash: custom1.contentHash,
        signerName: "Zeus Greene",
      }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      reasonCode: "POLICY_VERSION_NOT_FOUND",
    });

    await expect(
      compliance.recordRegistrationAcceptances({
        userId: zeusPrincipal.userId,
        items: [
          {
            versionPublicId: custom1.versionPublicId,
            contentHash: custom1.contentHash,
            signerName: "Zeus Greene",
          },
        ],
      }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      reasonCode: "POLICY_VERSION_NOT_FOUND",
    });

    // Notices & enforcement reject custom_acceptance
    await expect(
      compliance.policyNotices.setDelay(adminPrincipal, {
        documentPublicId: custom1.documentPublicId,
        delayHours: 12,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      reasonCode: "CUSTOM_ACCEPTANCE_NOTICES_UNSUPPORTED",
    });
    await expect(
      compliance.policyEnforcement.adminStatus(custom1.documentPublicId),
    ).resolves.toMatchObject({ mode: "none", canEnable: false });
    await expect(
      compliance.policyEnforcement.setConfig(adminPrincipal, {
        documentPublicId: custom1.documentPublicId,
        mode: "required_to_continue",
        graceHours: 24,
        warningText: null,
        expectedVersion: detail.document.version,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      reasonCode: "CUSTOM_ACCEPTANCE_ENFORCEMENT_UNSUPPORTED",
    });

    // Coverage & customer current-policy matrix exclude custom_acceptance, while Policy Centre & onboarding choices include it
    const coverage = await compliance.policies.admin.acceptanceLog.coverage(adminPrincipal, {});
    expect(coverage.policies.map((p) => p.documentPublicId)).not.toContain(custom1.documentPublicId);
    const custProfile = await compliance.policies.admin.acceptanceLog.forCustomer(adminPrincipal, {
      customerPublicId: zeusPrincipal.userPublicId,
    });
    expect(custProfile.policies.map((p) => p.documentPublicId)).not.toContain(
      custom1.documentPublicId,
    );

    const adminDocs = await compliance.policies.admin.listDocuments(adminPrincipal);
    expect(
      adminDocs.find((d) => d.documentPublicId === custom1.documentPublicId)?.kind,
    ).toBe("custom_acceptance");

    const allWizardChoices = await compliance.policies.listOnboardingPolicyChoices();
    expect(allWizardChoices.map((c) => c.documentPublicId)).toEqual(
      expect.arrayContaining([custom1.documentPublicId, stdDraft.documentPublicId]),
    );
    const customOnlyChoices = await compliance.policies.listOnboardingPolicyChoices({
      kind: "custom_acceptance",
    });
    expect(customOnlyChoices.every((c) => c.kind === "custom_acceptance")).toBe(true);
    expect(customOnlyChoices.map((c) => c.documentPublicId)).toContain(custom1.documentPublicId);
  });

  it("evaluates current version + effective signature mode, upgrades tick-to-typed, records onboarding declines (deduped per wizardVersion), and classifies onboarding in acceptance log", async () => {
    const { h, compliance } = makeHarness();
    await compliance.init?.();

    // Standard policy (checkbox at policy level) + custom acceptance (typed signature at policy level)
    const stdCreated = await compliance.policies.admin.createDocument(adminPrincipal, {
      slug: "inc12-std-tos",
      title: "Ice Queen Service Terms",
      audience: "customer",
      requiresAcceptance: true,
      requiresTypedSignature: false,
      versionLabel: "1.0",
      contentFormat: "safe_markdown",
      bodyText: "## Service terms v1.0\n\nSynthetic terms for Zeus Greene.",
    });
    await compliance.policies.admin.publishVersion(adminPrincipal, {
      versionPublicId: stdCreated.draftVersionPublicId,
      effectiveAt: baseNow,
    });

    const customCreated = await compliance.policies.admin.createCustomAcceptance(adminPrincipal, {
      title: "Ice Queen Data Handling Charter",
      versionLabel: "1.0",
      contentFormat: "safe_markdown",
      bodyText: "## Data charter v1.0\n\nSynthetic welcome-only data charter.",
      requiresTypedSignature: true,
    });

    // 1. Initial evaluation: both available, both unmet; policy-level typed requirement promotes effectiveSignatureMode to typed_name
    const evalInitial = await compliance.policies.evaluateUserPolicySet({
      userId: zeusPrincipal.userId,
      items: [
        { policyPublicId: stdCreated.documentPublicId, signatureMode: "checkbox" },
        { policyPublicId: customCreated.documentPublicId, signatureMode: "checkbox" },
      ],
    });
    expect(evalInitial.expectedSignerName).toBe("Zeus Greene");
    expect(evalInitial.items[0]).toMatchObject({
      policyPublicId: stdCreated.documentPublicId,
      available: true,
      met: false,
      effectiveSignatureMode: "checkbox",
      policy: expect.objectContaining({ kind: "standard" }),
    });
    expect(evalInitial.items[1]).toMatchObject({
      policyPublicId: customCreated.documentPublicId,
      available: true,
      met: false,
      effectiveSignatureMode: "typed_name",
      policy: expect.objectContaining({ kind: "custom_acceptance" }),
    });

    // 2. Decline recorded in tx: deduplicated per (userId, policyVersionId, wizardVersion), distinct on newer wizardVersion, never blocks later acceptance
    const declineCtx = Object.assign(newRequestContext("http"), { ipAddress: "198.51.100.42" });
    const decline1 = await runWithRequestContext(declineCtx, () =>
      tdb.db.transaction((tx) =>
        compliance.policies.recordOnboardingDeclineInTx(tx, {
          userId: zeusPrincipal.userId,
          actorRole: "customer",
          versionPublicId: stdCreated.draftVersionPublicId,
          contentHash: stdCreated.contentHash,
          wizardVersion: 1,
          sessionEnded: true,
        }),
      ),
    );
    expect(decline1.duplicate).toBe(false);

    const declineDup = await runWithRequestContext(declineCtx, () =>
      tdb.db.transaction((tx) =>
        compliance.policies.recordOnboardingDeclineInTx(tx, {
          userId: zeusPrincipal.userId,
          actorRole: "customer",
          versionPublicId: stdCreated.draftVersionPublicId,
          contentHash: stdCreated.contentHash,
          wizardVersion: 1,
          sessionEnded: true,
        }),
      ),
    );
    expect(declineDup).toMatchObject({
      declinePublicId: decline1.declinePublicId,
      documentPublicId: stdCreated.documentPublicId,
      versionNumber: 1,
      duplicate: true,
    });

    // Exactly one policy.declined audit event emitted across the duplicate retry
    const declineAudits = h.audit.events.filter(
      (e) =>
        e.eventName === "policy.declined" &&
        e.attributes?.document_public_id === stdCreated.documentPublicId,
    );
    expect(declineAudits).toHaveLength(1);
    expect(declineAudits[0]?.attributes).toMatchObject({
      decline_public_id: decline1.declinePublicId,
      document_public_id: stdCreated.documentPublicId,
      version_public_id: stdCreated.draftVersionPublicId,
      version_number: 1,
      wizard_version: 1,
      content_hash: stdCreated.contentHash,
      context: "onboarding",
      session_ended: true,
    });

    // Newer wizardVersion inserts a new decline row
    const declineWiz2 = await runWithRequestContext(declineCtx, () =>
      tdb.db.transaction((tx) =>
        compliance.policies.recordOnboardingDeclineInTx(tx, {
          userId: zeusPrincipal.userId,
          actorRole: "customer",
          versionPublicId: stdCreated.draftVersionPublicId,
          contentHash: stdCreated.contentHash,
          wizardVersion: 2,
          sessionEnded: false,
        }),
      ),
    );
    expect(declineWiz2.duplicate).toBe(false);
    expect(declineWiz2.declinePublicId).not.toBe(decline1.declinePublicId);

    // Stale hash on decline -> POLICY_VERSION_CHANGED
    await expect(
      tdb.db.transaction((tx) =>
        compliance.policies.recordOnboardingDeclineInTx(tx, {
          userId: zeusPrincipal.userId,
          actorRole: "customer",
          versionPublicId: stdCreated.draftVersionPublicId,
          contentHash: "0".repeat(64),
          wizardVersion: 3,
          sessionEnded: false,
        }),
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      reasonCode: "POLICY_VERSION_CHANGED",
    });

    // 3. Accept standard policy via checkbox in onboarding -> satisfies checkbox step AND global requiredAcceptancesFor, but NOT a typed_name step!
    const accStdCheckbox = await runWithRequestContext(declineCtx, () =>
      tdb.db.transaction((tx) =>
        compliance.policies.acceptOnboardingInTx(tx, {
          userId: zeusPrincipal.userId,
          actorRole: "customer",
          versionPublicId: stdCreated.draftVersionPublicId,
          contentHash: stdCreated.contentHash,
          signatureMode: "checkbox",
          expectedKind: "standard",
        }),
      ),
    );
    expect(accStdCheckbox.duplicate).toBe(false);
    expect(accStdCheckbox.effectiveMethod).toBe("portal_checkbox");

    const globalCheck = await compliance.requiredAcceptancesFor(zeusPrincipal.userId, {
      audience: "customer",
    });
    expect(
      globalCheck.some((p) => p.documentPublicId === stdCreated.documentPublicId),
    ).toBe(false);

    const evalAfterCheckbox = await compliance.policies.evaluateUserPolicySet({
      userId: zeusPrincipal.userId,
      items: [
        { policyPublicId: stdCreated.documentPublicId, signatureMode: "checkbox" },
        { policyPublicId: stdCreated.documentPublicId, signatureMode: "typed_name" },
      ],
    });
    expect(evalAfterCheckbox.items[0]?.met).toBe(true);
    expect(evalAfterCheckbox.items[1]?.met).toBe(false); // checkbox NEVER satisfies typed_name!

    // 4. Upgrading the same version from checkbox -> typed_name succeeds in place and satisfies typed_name!
    const accStdUpgraded = await runWithRequestContext(declineCtx, () =>
      tdb.db.transaction((tx) =>
        compliance.policies.acceptOnboardingInTx(tx, {
          userId: zeusPrincipal.userId,
          actorRole: "customer",
          versionPublicId: stdCreated.draftVersionPublicId,
          contentHash: stdCreated.contentHash,
          signatureMode: "typed_name",
          signerName: "Zeus Greene",
        }),
      ),
    );
    expect(accStdUpgraded.acceptancePublicId).toBe(accStdCheckbox.acceptancePublicId);
    expect(accStdUpgraded.duplicate).toBe(false);
    expect(accStdUpgraded.effectiveMethod).toBe("typed_signature");

    const evalAfterUpgrade = await compliance.policies.evaluateUserPolicySet({
      userId: zeusPrincipal.userId,
      items: [{ policyPublicId: stdCreated.documentPublicId, signatureMode: "typed_name" }],
    });
    expect(evalAfterUpgrade.items[0]?.met).toBe(true);

    // 5. Mismatched typed signature on custom acceptance throws SIGNER_NAME_MISMATCH; post-rollback helper records durable audit without signer name
    let mismatchErr: unknown;
    try {
      await tdb.db.transaction((tx) =>
        compliance.policies.acceptOnboardingInTx(tx, {
          userId: zeusPrincipal.userId,
          actorRole: "customer",
          versionPublicId: customCreated.versionPublicId,
          contentHash: customCreated.contentHash,
          signatureMode: "typed_name",
          signerName: "Wrong Person",
          expectedKind: "custom_acceptance",
        }),
      );
    } catch (err) {
      mismatchErr = err;
    }
    expect(mismatchErr).toMatchObject({
      code: "VALIDATION",
      reasonCode: "SIGNER_NAME_MISMATCH",
    });
    await compliance.policies.recordOnboardingSignatureMismatch(
      zeusPrincipal,
      customCreated.versionPublicId,
      mismatchErr,
    );
    const mismatchAudit = h.audit.events.find(
      (e) =>
        e.eventName === "compliance.signature_name.mismatch" &&
        e.resource?.publicId === customCreated.versionPublicId,
    );
    expect(mismatchAudit).toBeDefined();
    expect(JSON.stringify(mismatchAudit)).not.toContain("Wrong Person");

    // Valid typed signature on custom acceptance succeeds, stays hidden from myStatus.acceptances, and appears in acceptanceLog as `onboarding`
    const accCustom = await runWithRequestContext(declineCtx, () =>
      tdb.db.transaction((tx) =>
        compliance.policies.acceptOnboardingInTx(tx, {
          userId: zeusPrincipal.userId,
          actorRole: "customer",
          versionPublicId: customCreated.versionPublicId,
          contentHash: customCreated.contentHash,
          signatureMode: "typed_name",
          signerName: "zeus greene",
          expectedKind: "custom_acceptance",
        }),
      ),
    );
    expect(accCustom.effectiveMethod).toBe("typed_signature");

    const zeusMyStatus = await compliance.policies.myStatus(zeusPrincipal);
    expect(
      zeusMyStatus.acceptances.some((a) => a.documentPublicId === customCreated.documentPublicId),
    ).toBe(false);
    expect(
      zeusMyStatus.acceptances.some((a) => a.documentPublicId === stdCreated.documentPublicId),
    ).toBe(true);

    // 6. Publishing v2 of stdCreated immediately makes evaluateUserPolicySet unmet (no askAgainOnNewVersion!)
    h.clock.advance(5_000);
    const stdV2 = await compliance.policies.admin.createDraftVersion(adminPrincipal, {
      documentPublicId: stdCreated.documentPublicId,
      versionLabel: "2.0",
      contentFormat: "safe_markdown",
      bodyText: "## Service terms v2.0\n\nUpdated synthetic terms for Zeus Greene.",
    });
    await compliance.policies.admin.publishVersion(adminPrincipal, {
      versionPublicId: stdV2.versionPublicId,
      effectiveAt: h.clock.now(),
    });

    const evalAfterV2 = await compliance.policies.evaluateUserPolicySet({
      userId: zeusPrincipal.userId,
      items: [{ policyPublicId: stdCreated.documentPublicId, signatureMode: "checkbox" }],
    });
    expect(evalAfterV2.items[0]).toMatchObject({
      available: true,
      met: false,
      policy: expect.objectContaining({
        versionPublicId: stdV2.versionPublicId,
        versionNumber: 2,
      }),
    });

    // Accepting v2 via `/policies` classifies v1 as `onboarding` and v2 as `portal_reacceptance`!
    h.clock.advance(1_000);
    const v2PortalAcc = await compliance.policies.accept(zeusPrincipal, {
      versionPublicId: stdV2.versionPublicId,
      contentHash: stdV2.contentHash,
    });

    const logListOnboarding = await compliance.policies.admin.acceptanceLog.list(adminPrincipal, {
      customerPublicId: zeusPrincipal.userPublicId,
      source: "onboarding",
    });
    expect(logListOnboarding.items.map((i) => i.publicId)).toEqual(
      expect.arrayContaining([accStdCheckbox.acceptancePublicId, accCustom.acceptancePublicId]),
    );
    expect(logListOnboarding.items.every((i) => i.source === "onboarding")).toBe(true);

    const logDetailCustom = await compliance.policies.admin.acceptanceLog.detail(adminPrincipal, {
      publicId: accCustom.acceptancePublicId,
    });
    expect(logDetailCustom.source).toBe("onboarding");
    expect(logDetailCustom.typedSignerName).toBe("zeus greene");

    const logReaccept = await compliance.policies.admin.acceptanceLog.detail(adminPrincipal, {
      publicId: v2PortalAcc.acceptancePublicId,
    });
    expect(logReaccept.source).toBe("portal_reacceptance");

    const exportedCsv = await compliance.policies.admin.acceptanceLog.export(adminPrincipal, {
      customerPublicId: zeusPrincipal.userPublicId,
      source: "onboarding",
    });
    expect(exportedCsv.rowCount).toBe(2);
    expect(exportedCsv.csv).toContain(",onboarding,");
    expect(exportedCsv.csv).not.toContain("zeus greene");
    expect(exportedCsv.csv).not.toContain("signer_name");
  });

  it("acquires onboarding.lockHeadForShare BEFORE locking policy_documents FOR UPDATE, blocks retiring/staff-scoping enabled wizard policies, and purges customer policy_declines", async () => {
    const lockEvents: string[] = [];
    let currentWizardUsage = {
      usedByEnabledPublished: true,
      usedByDisabledPublished: false,
      usedByDraft: false,
      publishedVersionNumber: 3,
      stepLabels: ["Accept Ice Queen Terms"],
    };

    const { compliance, registeredTrashParticipants } = makeHarness({
      onLockHeadForShare: () => {
        lockEvents.push("onboarding.lockHeadForShare");
      },
      wizardUsage: async (policyPublicId) => {
        lockEvents.push(`onboarding.getPolicyWizardUsage:${policyPublicId}`);
        return currentWizardUsage;
      },
    });
    await compliance.init?.();

    const docCreated = await compliance.policies.admin.createDocument(adminPrincipal, {
      slug: "inc12-guarded-policy",
      title: "Ice Queen Guarded Terms",
      audience: "customer",
      requiresAcceptance: true,
      requiresTypedSignature: false,
      versionLabel: "1.0",
      contentFormat: "plain_text",
      bodyText: "Synthetic guarded policy text for project Ice Queen.",
    });
    await compliance.policies.admin.publishVersion(adminPrincipal, {
      versionPublicId: docCreated.draftVersionPublicId,
      effectiveAt: baseNow,
    });

    const got = await compliance.policies.admin.getDocument(
      adminPrincipal,
      docCreated.documentPublicId,
    );
    expect(got.usedByWelcomeWizard).toEqual(currentWizardUsage);

    // 1. Retiring (`active: false`) refused with POLICY_IN_USE_BY_WELCOME_WIZARD; lockHeadForShare runs before getPolicyWizardUsage
    lockEvents.length = 0;
    await expect(
      compliance.policies.admin.updateDocument(adminPrincipal, {
        documentPublicId: docCreated.documentPublicId,
        expectedVersion: got.document.version,
        title: got.document.title,
        audience: "customer",
        requiresAcceptance: true,
        requiresTypedSignature: false,
        active: false,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      reasonCode: "POLICY_IN_USE_BY_WELCOME_WIZARD",
    });
    expect(lockEvents).toEqual([
      "onboarding.lockHeadForShare",
      `onboarding.getPolicyWizardUsage:${docCreated.documentPublicId}`,
    ]);

    // 2. Re-scoping to `audience: "staff"` also refused while used by enabled published wizard
    await expect(
      compliance.policies.admin.updateDocument(adminPrincipal, {
        documentPublicId: docCreated.documentPublicId,
        expectedVersion: got.document.version,
        title: got.document.title,
        audience: "staff",
        requiresAcceptance: true,
        requiresTypedSignature: false,
        active: true,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      reasonCode: "POLICY_IN_USE_BY_WELCOME_WIZARD",
    });

    // 3. Updating title while keeping active customer visibility succeeds without acquiring wizard lock
    lockEvents.length = 0;
    await compliance.policies.admin.updateDocument(adminPrincipal, {
      documentPublicId: docCreated.documentPublicId,
      expectedVersion: got.document.version,
      title: "Ice Queen Guarded Terms Updated",
      audience: "customer",
      requiresAcceptance: true,
      requiresTypedSignature: false,
      active: true,
    });
    expect(lockEvents).toEqual([]);

    // 4. Disabled wizard (`usedByEnabledPublished: false, usedByDisabledPublished: true`) allows retiring
    currentWizardUsage = {
      usedByEnabledPublished: false,
      usedByDisabledPublished: true,
      usedByDraft: true,
      publishedVersionNumber: 3,
      stepLabels: ["Accept Ice Queen Terms"],
    };
    const gotAfterTitle = await compliance.policies.admin.getDocument(
      adminPrincipal,
      docCreated.documentPublicId,
    );

    // Record declines for both otherCustomerPrincipal and zeusPrincipal BEFORE retiring so we also test ONBOARDING_POLICY_UNAVAILABLE + customer purge isolation!
    await tdb.db.transaction((tx) =>
      compliance.policies.recordOnboardingDeclineInTx(tx, {
        userId: otherCustomerPrincipal.userId,
        actorRole: "customer",
        versionPublicId: docCreated.draftVersionPublicId,
        contentHash: docCreated.contentHash,
        wizardVersion: 1,
        sessionEnded: true,
      }),
    );
    await tdb.db.transaction((tx) =>
      compliance.policies.recordOnboardingDeclineInTx(tx, {
        userId: zeusPrincipal.userId,
        actorRole: "customer",
        versionPublicId: docCreated.draftVersionPublicId,
        contentHash: docCreated.contentHash,
        wizardVersion: 1,
        sessionEnded: true,
      }),
    );

    await compliance.policies.admin.updateDocument(adminPrincipal, {
      documentPublicId: docCreated.documentPublicId,
      expectedVersion: gotAfterTitle.document.version,
      title: gotAfterTitle.document.title,
      audience: "customer",
      requiresAcceptance: true,
      requiresTypedSignature: false,
      active: false,
    });

    // Retired policy reports available: false in evaluateUserPolicySet and ONBOARDING_POLICY_UNAVAILABLE in accept/decline
    const evalRetired = await compliance.policies.evaluateUserPolicySet({
      userId: otherCustomerPrincipal.userId,
      items: [{ policyPublicId: docCreated.documentPublicId, signatureMode: "checkbox" }],
    });
    expect(evalRetired.items[0]?.available).toBe(false);

    await expect(
      tdb.db.transaction((tx) =>
        compliance.policies.acceptOnboardingInTx(tx, {
          userId: otherCustomerPrincipal.userId,
          actorRole: "customer",
          versionPublicId: docCreated.draftVersionPublicId,
          contentHash: docCreated.contentHash,
          signatureMode: "checkbox",
        }),
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      reasonCode: "ONBOARDING_POLICY_UNAVAILABLE",
    });

    // 5. Compliance TrashParticipant summarizes and purges policy_declines for otherCustomerPrincipal while keeping Zeus's declines untouched
    const trashParticipant = registeredTrashParticipants[0]!;
    expect(trashParticipant).toBeDefined();

    const batchId = ulid();
    const entityRef = {
      kind: "customer" as const,
      id: otherCustomerPrincipal.userId,
      publicId: otherCustomerPrincipal.userPublicId,
      batchId,
    };
    const summaryBeforePurge = await trashParticipant.summarize!(entityRef);
    expect(summaryBeforePurge.policyDeclines).toBe(1);

    const purgeResult = await trashParticipant.purge!(
      entityRef,
      unfencedPurgeRunForTests(batchId),
    );
    expect(purgeResult.deleted?.policyDeclines).toBe(1);

    const remainingOtherDeclines = await tdb.db
      .select()
      .from(complianceSchema.policyDeclines)
      .where(eq(complianceSchema.policyDeclines.userId, otherCustomerPrincipal.userId));
    expect(remainingOtherDeclines).toHaveLength(0);

    const remainingZeusDeclines = await tdb.db
      .select()
      .from(complianceSchema.policyDeclines)
      .where(eq(complianceSchema.policyDeclines.userId, zeusPrincipal.userId));
    expect(remainingZeusDeclines.length).toBeGreaterThanOrEqual(2);
  });

  it("allows distinct customers to accept or decline the same policy version concurrently under REPEATABLE READ without gap-lock deadlocks, and deduplicates same-customer races", async () => {
    const { h, compliance } = makeHarness();
    await compliance.init?.();

    const makeBarrier = (parties: number) => {
      let arrived = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return async () => {
        arrived += 1;
        if (arrived >= parties) {
          release();
        }
        await gate;
      };
    };

    const customPolicy = await compliance.policies.admin.createCustomAcceptance(adminPrincipal, {
      title: "Ice Queen Concurrent Acceptance Policy",
      versionLabel: "1.0",
      contentFormat: "plain_text",
      bodyText: "Synthetic concurrent welcome acceptance text for project Ice Queen.",
      requiresTypedSignature: false,
    });

    const stdPolicyCreated = await compliance.policies.admin.createDocument(adminPrincipal, {
      slug: "inc12-concurrent-std",
      title: "Ice Queen Concurrent Standard Policy",
      audience: "customer",
      requiresAcceptance: true,
      requiresTypedSignature: false,
      versionLabel: "1.0",
      contentFormat: "plain_text",
      bodyText: "Synthetic concurrent standard policy text for project Ice Queen.",
    });
    await compliance.policies.admin.publishVersion(adminPrincipal, {
      versionPublicId: stdPolicyCreated.draftVersionPublicId,
      effectiveAt: baseNow,
    });

    // 1. Two distinct customers accept the same policy version concurrently inside overlapping REPEATABLE READ transactions
    const acceptStartBarrier = makeBarrier(2);
    const acceptCommitBarrier = makeBarrier(2);
    const runConcurrentAccept = (customer: SessionPrincipal) =>
      tdb.db.transaction(async (tx) => {
        await acceptStartBarrier();
        const res = await compliance.policies.acceptOnboardingInTx(tx, {
          userId: customer.userId,
          actorRole: "customer",
          versionPublicId: customPolicy.versionPublicId,
          contentHash: customPolicy.contentHash,
          signatureMode: "checkbox",
          expectedKind: "custom_acceptance",
        });
        await acceptCommitBarrier();
        return res;
      });
    const [zeusAcc, otherAcc] = await Promise.all([
      runConcurrentAccept(zeusPrincipal),
      runConcurrentAccept(otherCustomerPrincipal),
    ]);
    expect(zeusAcc.duplicate).toBe(false);
    expect(otherAcc.duplicate).toBe(false);
    expect(zeusAcc.acceptancePublicId).not.toBe(otherAcc.acceptancePublicId);
    const freshZeusAcceptAudit = h.audit.events.find(
      (e) =>
        e.eventName === "policy.accepted" &&
        e.resource?.publicId === zeusAcc.acceptancePublicId,
    );
    expect(freshZeusAcceptAudit?.attributes).toMatchObject({
      document_public_id: customPolicy.documentPublicId,
      version_public_id: customPolicy.versionPublicId,
      version_number: 1,
      content_hash: customPolicy.contentHash,
      method: "portal_checkbox",
      context: "onboarding",
      has_order_binding: false,
    });

    // 2. Existing acceptance row + 3 concurrent same-customer accepts (onboarding port) -> all resolve duplicate, no S->X deadlock, zero new audit events
    const auditCountBeforeExistingOnboardingDup = h.audit.events.length;
    const existingAccBarrier = makeBarrier(3);
    const runExistingOnboardingDup = () =>
      tdb.db.transaction(async (tx) => {
        await existingAccBarrier();
        return compliance.policies.acceptOnboardingInTx(tx, {
          userId: zeusPrincipal.userId,
          actorRole: "customer",
          versionPublicId: customPolicy.versionPublicId,
          contentHash: customPolicy.contentHash,
          signatureMode: "checkbox",
          expectedKind: "custom_acceptance",
        });
      });
    const [exAcc1, exAcc2, exAcc3] = await Promise.all([
      runExistingOnboardingDup(),
      runExistingOnboardingDup(),
      runExistingOnboardingDup(),
    ]);
    expect([exAcc1.duplicate, exAcc2.duplicate, exAcc3.duplicate]).toEqual([true, true, true]);
    expect(new Set([exAcc1.acceptancePublicId, exAcc2.acceptancePublicId, exAcc3.acceptancePublicId])).toEqual(
      new Set([zeusAcc.acceptancePublicId]),
    );
    expect(h.audit.events).toHaveLength(auditCountBeforeExistingOnboardingDup);

    // 3. No row + 3 concurrent same-customer accepts (onboarding port) -> exactly one inserted, one audit event (with version_number)
    const customRacePolicy = await compliance.policies.admin.createCustomAcceptance(adminPrincipal, {
      title: "Ice Queen Same Customer Race Policy",
      versionLabel: "1.0",
      contentFormat: "plain_text",
      bodyText: "Synthetic same-customer 3-way race text for project Ice Queen.",
      requiresTypedSignature: false,
    });
    const noRowAccBarrier = makeBarrier(3);
    const runNoRowSameCustomerAcc = () =>
      tdb.db.transaction(async (tx) => {
        await noRowAccBarrier();
        return compliance.policies.acceptOnboardingInTx(tx, {
          userId: zeusPrincipal.userId,
          actorRole: "customer",
          versionPublicId: customRacePolicy.versionPublicId,
          contentHash: customRacePolicy.contentHash,
          signatureMode: "checkbox",
          expectedKind: "custom_acceptance",
        });
      });
    const [nrAcc1, nrAcc2, nrAcc3] = await Promise.all([
      runNoRowSameCustomerAcc(),
      runNoRowSameCustomerAcc(),
      runNoRowSameCustomerAcc(),
    ]);
    expect([nrAcc1.duplicate, nrAcc2.duplicate, nrAcc3.duplicate].sort()).toEqual([false, true, true]);
    expect(new Set([nrAcc1.acceptancePublicId, nrAcc2.acceptancePublicId, nrAcc3.acceptancePublicId]).size).toBe(1);
    const nrAccAudits = h.audit.events.filter(
      (e) =>
        e.eventName === "policy.accepted" &&
        e.attributes?.version_public_id === customRacePolicy.versionPublicId,
    );
    expect(nrAccAudits).toHaveLength(1);
    expect(nrAccAudits[0]?.attributes?.version_number).toBe(1);

    // 4. Two distinct customers decline the same policy version concurrently inside overlapping REPEATABLE READ transactions
    const declineStartBarrier = makeBarrier(2);
    const declineCommitBarrier = makeBarrier(2);
    const runConcurrentDecline = (customer: SessionPrincipal) =>
      tdb.db.transaction(async (tx) => {
        await declineStartBarrier();
        const res = await compliance.policies.recordOnboardingDeclineInTx(tx, {
          userId: customer.userId,
          actorRole: "customer",
          versionPublicId: stdPolicyCreated.draftVersionPublicId,
          contentHash: stdPolicyCreated.contentHash,
          wizardVersion: 7,
          sessionEnded: true,
        });
        await declineCommitBarrier();
        return res;
      });
    const [zeusDec, otherDec] = await Promise.all([
      runConcurrentDecline(zeusPrincipal),
      runConcurrentDecline(otherCustomerPrincipal),
    ]);
    expect(zeusDec.duplicate).toBe(false);
    expect(otherDec.duplicate).toBe(false);
    expect(zeusDec.declinePublicId).not.toBe(otherDec.declinePublicId);

    // 5a. No row + 3 concurrent same-customer declines -> exactly one inserted, one policy.declined audit event
    const sameUserDeclineStart = makeBarrier(3);
    const runSameUserDecline = () =>
      tdb.db.transaction(async (tx) => {
        await sameUserDeclineStart();
        return compliance.policies.recordOnboardingDeclineInTx(tx, {
          userId: zeusPrincipal.userId,
          actorRole: "customer",
          versionPublicId: stdPolicyCreated.draftVersionPublicId,
          contentHash: stdPolicyCreated.contentHash,
          wizardVersion: 8,
          sessionEnded: false,
        });
      });
    const [sameDec1, sameDec2, sameDec3] = await Promise.all([
      runSameUserDecline(),
      runSameUserDecline(),
      runSameUserDecline(),
    ]);
    expect([sameDec1.duplicate, sameDec2.duplicate, sameDec3.duplicate].sort()).toEqual([
      false,
      true,
      true,
    ]);
    expect(new Set([sameDec1.declinePublicId, sameDec2.declinePublicId, sameDec3.declinePublicId]).size).toBe(1);
    expect(
      h.audit.events.filter(
        (e) =>
          e.eventName === "policy.declined" &&
          e.attributes?.version_public_id === stdPolicyCreated.draftVersionPublicId &&
          e.attributes?.wizard_version === 8,
      ),
    ).toHaveLength(1);

    // 5b. Existing decline row + 3 concurrent same-customer declines -> all resolve duplicate, no deadlock, zero new audit events
    const auditCountBeforeExistingDeclineDup = h.audit.events.length;
    const existingDecBarrier = makeBarrier(3);
    const runExistingSameUserDecline = () =>
      tdb.db.transaction(async (tx) => {
        await existingDecBarrier();
        return compliance.policies.recordOnboardingDeclineInTx(tx, {
          userId: zeusPrincipal.userId,
          actorRole: "customer",
          versionPublicId: stdPolicyCreated.draftVersionPublicId,
          contentHash: stdPolicyCreated.contentHash,
          wizardVersion: 8,
          sessionEnded: false,
        });
      });
    const [exDec1, exDec2, exDec3] = await Promise.all([
      runExistingSameUserDecline(),
      runExistingSameUserDecline(),
      runExistingSameUserDecline(),
    ]);
    expect([exDec1.duplicate, exDec2.duplicate, exDec3.duplicate]).toEqual([true, true, true]);
    expect(new Set([exDec1.declinePublicId, exDec2.declinePublicId, exDec3.declinePublicId])).toEqual(
      new Set([sameDec1.declinePublicId]),
    );
    expect(h.audit.events).toHaveLength(auditCountBeforeExistingDeclineDup);

    // 6. Non-wizard `policies.accept`: two distinct customers concurrently, then 3 concurrent same-customer accepts against the existing row
    const [nonWizZeus, nonWizOther] = await Promise.all([
      compliance.policies.accept(zeusPrincipal, {
        versionPublicId: stdPolicyCreated.draftVersionPublicId,
        contentHash: stdPolicyCreated.contentHash,
      }),
      compliance.policies.accept(otherCustomerPrincipal, {
        versionPublicId: stdPolicyCreated.draftVersionPublicId,
        contentHash: stdPolicyCreated.contentHash,
      }),
    ]);
    expect(nonWizZeus.duplicate).toBe(false);
    expect(nonWizOther.duplicate).toBe(false);

    const auditCountBeforePortalExistingDup = h.audit.events.length;
    const [nwDup1, nwDup2, nwDup3] = await Promise.all([
      compliance.policies.accept(zeusPrincipal, {
        versionPublicId: stdPolicyCreated.draftVersionPublicId,
        contentHash: stdPolicyCreated.contentHash,
      }),
      compliance.policies.accept(zeusPrincipal, {
        versionPublicId: stdPolicyCreated.draftVersionPublicId,
        contentHash: stdPolicyCreated.contentHash,
      }),
      compliance.policies.accept(zeusPrincipal, {
        versionPublicId: stdPolicyCreated.draftVersionPublicId,
        contentHash: stdPolicyCreated.contentHash,
      }),
    ]);
    expect([nwDup1.duplicate, nwDup2.duplicate, nwDup3.duplicate]).toEqual([true, true, true]);
    expect(new Set([nwDup1.acceptancePublicId, nwDup2.acceptancePublicId, nwDup3.acceptancePublicId])).toEqual(
      new Set([nonWizZeus.acceptancePublicId]),
    );
    expect(h.audit.events).toHaveLength(auditCountBeforePortalExistingDup);

    // 7. Non-wizard `policies.accept`: no row + 3 concurrent same-customer accepts -> exactly one inserted, one audit event
    const stdRacePolicyCreated = await compliance.policies.admin.createDocument(adminPrincipal, {
      slug: "inc12-concurrent-std-race",
      title: "Ice Queen Concurrent Portal Race Policy",
      audience: "customer",
      requiresAcceptance: true,
      requiresTypedSignature: false,
      versionLabel: "1.0",
      contentFormat: "plain_text",
      bodyText: "Synthetic concurrent portal race policy text for project Ice Queen.",
    });
    await compliance.policies.admin.publishVersion(adminPrincipal, {
      versionPublicId: stdRacePolicyCreated.draftVersionPublicId,
      effectiveAt: baseNow,
    });
    const [nwNoRow1, nwNoRow2, nwNoRow3] = await Promise.all([
      compliance.policies.accept(zeusPrincipal, {
        versionPublicId: stdRacePolicyCreated.draftVersionPublicId,
        contentHash: stdRacePolicyCreated.contentHash,
      }),
      compliance.policies.accept(zeusPrincipal, {
        versionPublicId: stdRacePolicyCreated.draftVersionPublicId,
        contentHash: stdRacePolicyCreated.contentHash,
      }),
      compliance.policies.accept(zeusPrincipal, {
        versionPublicId: stdRacePolicyCreated.draftVersionPublicId,
        contentHash: stdRacePolicyCreated.contentHash,
      }),
    ]);
    expect([nwNoRow1.duplicate, nwNoRow2.duplicate, nwNoRow3.duplicate].sort()).toEqual([
      false,
      true,
      true,
    ]);
    expect(
      new Set([nwNoRow1.acceptancePublicId, nwNoRow2.acceptancePublicId, nwNoRow3.acceptancePublicId]).size,
    ).toBe(1);
    expect(
      h.audit.events.filter(
        (e) =>
          e.eventName === "policy.accepted" &&
          e.attributes?.version_public_id === stdRacePolicyCreated.draftVersionPublicId,
      ),
    ).toHaveLength(1);
  });
});
