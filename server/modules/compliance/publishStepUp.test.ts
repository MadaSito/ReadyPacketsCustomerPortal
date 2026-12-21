/**
 * Increment 21 (R31, lead ruling Q5): EVERY policy publish needs a fresh step-up. `policies.manage` is a
 * step-up capability, enforced at the router (requireCapability) and live inside the publish transaction
 * (assertLiveActorInTx). This test proves both layers. All data SYNTHETIC.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { STEP_UP_CAPABILITIES } from "../../../shared/capabilities.js";
import { createTestDeps, fakePrincipal, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { SessionPrincipal } from "../../core/types.js";
import { createCallerFactory, STEP_UP_MAX_AGE_MS } from "../../trpc/trpc.js";
import { users, userSessions } from "../identity/schema.js";
import { createPoliciesService } from "./policiesService.js";
import { complianceRouter } from "./router.js";
import { policyDocuments, policyVersions } from "./schema.js";

const NOW = new Date("2026-11-20T12:00:00.000Z");

describe("step-up on every policy publish", () => {
  let testDb: TestDb;
  let h: TestHarness;
  let fresh: SessionPrincipal;
  let stale: SessionPrincipal;
  let none: SessionPrincipal;
  let policies: ReturnType<typeof createPoliciesService>;

  beforeAll(async () => {
    testDb = await createTestDb({ schema: { users, userSessions, policyDocuments, policyVersions } });
    h = createTestDeps({ db: testDb.db, now: NOW });
    policies = createPoliciesService(h.deps);
    const [row] = await testDb.db.insert(users).values({
      publicId: ulid(), role: "admin", status: "active", nameEnc: "synthetic", emailEnc: "synthetic", emailIndex: "e".repeat(64),
    }).$returningId();
    fresh = fakePrincipal({ role: "admin", userId: row!.id, stepUpAt: NOW });
    stale = { ...fresh, stepUpAt: new Date(NOW.getTime() - STEP_UP_MAX_AGE_MS - 1_000) };
    none = { ...fresh, stepUpAt: null };
  }, 25_000);
  afterAll(async () => { await testDb?.cleanup(); });

  async function draft(slug: string) {
    const created = await policies.admin.createDocument(fresh, {
      slug, title: "Synthetic Terms", audience: "all", requiresAcceptance: false, requiresTypedSignature: false,
      versionLabel: "1.0", contentFormat: "safe_markdown", bodyText: "Synthetic terms body for publish tests.",
    });
    return created.draftVersionPublicId;
  }
  async function statusOf(versionPublicId: string) {
    const [v] = await testDb.db.select({ status: policyVersions.status }).from(policyVersions).where(eq(policyVersions.publicId, versionPublicId));
    return v!.status;
  }

  it("policies.manage is a step-up capability", () => {
    expect(STEP_UP_CAPABILITIES.has("policies.manage")).toBe(true);
  });

  it("service: a stale or missing step-up is refused, audited, and publishes nothing", async () => {
    const versionPublicId = await draft("terms-of-use");
    h.audit.clear();
    for (const p of [stale, none]) {
      await expect(policies.admin.publishVersion(p, { versionPublicId }))
        .rejects.toMatchObject({ code: "STEP_UP_REQUIRED", reasonCode: "STEP_UP_REQUIRED" });
    }
    expect(h.audit.named("authz.compliance.denied")).toHaveLength(2);
    expect(h.audit.named("policy.version.published")).toHaveLength(0);
    expect(await statusOf(versionPublicId)).toBe("draft");
    await policies.admin.publishVersion(fresh, { versionPublicId });
    expect(await statusOf(versionPublicId)).toBe("published");
  });

  it("router: a stale step-up is refused before the service runs", async () => {
    const versionPublicId = await draft("synthetic-other-policy");
    Object.assign(h.services, { compliance: { policies } });
    const as = (session: SessionPrincipal) => createCallerFactory(complianceRouter)({
      services: h.services, session, request: newRequestContext("test"), transport: { issue() {}, clear() {} },
    });
    await expect(as(stale).policies.admin.publishVersion({ versionPublicId }))
      .rejects.toMatchObject({ cause: { reasonCode: "STEP_UP_REQUIRED" } });
    expect(await statusOf(versionPublicId)).toBe("draft");
    await as(fresh).policies.admin.publishVersion({ versionPublicId });
    expect(await statusOf(versionPublicId)).toBe("published");
  });
});
