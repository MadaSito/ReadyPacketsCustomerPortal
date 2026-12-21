/**
 * Increment 21 (R31): public Terms of Use read. One test per null branch. All data SYNTHETIC.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDeps, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext } from "../../core/requestContext.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { users, userSessions } from "../identity/schema.js";
import { createPublicTerms, PUBLIC_TERMS_SLUG } from "./publicTerms.js";
import { complianceRouter } from "./router.js";
import { policyDocuments, policyVersions } from "./schema.js";

const NOW = new Date("2026-11-20T12:00:00.000Z");
const HOUR = 3_600_000;

describe("policies.publicTerms", () => {
  let testDb: TestDb;
  let h: TestHarness;
  let publicTerms: ReturnType<typeof createPublicTerms>;

  beforeAll(async () => {
    testDb = await createTestDb({ schema: { users, userSessions, policyDocuments, policyVersions } });
    h = createTestDeps({ db: testDb.db, now: NOW });
    publicTerms = createPublicTerms(h.deps);
  }, 25_000);
  afterAll(async () => { await testDb?.cleanup(); });
  beforeEach(async () => {
    await testDb.db.delete(policyVersions);
    await testDb.db.delete(policyDocuments);
  });

  async function doc(opts: {
    slug?: string; active?: boolean; audience?: "all" | "customer" | "staff"; kind?: "standard" | "custom_acceptance";
  } = {}) {
    const [row] = await testDb.db.insert(policyDocuments).values({
      publicId: ulid(), slug: opts.slug ?? PUBLIC_TERMS_SLUG, title: "Synthetic Terms of Use",
      audience: opts.audience ?? "all", active: opts.active ?? true, kind: opts.kind ?? "standard",
    }).$returningId();
    return row!.id;
  }
  async function version(documentId: number, n: number, opts: { status?: "draft" | "published"; effectiveAt?: Date; origin?: "portal" } = {}) {
    await testDb.db.insert(policyVersions).values({
      publicId: ulid(), documentId, versionNumber: n, versionLabel: `${n}.0`, status: opts.status ?? "published",
      publishedAt: (opts.status ?? "published") === "published" ? NOW : null, bodyText: `Synthetic terms body v${n}.`,
      contentHash: "b".repeat(64), effectiveAt: opts.effectiveAt ?? new Date(NOW.getTime() - HOUR), contentFormat: "safe_markdown",
      ...(opts.origin ? { origin: opts.origin } : {}),
    });
  }

  it("returns only the fields for the effective published version", async () => {
    const id = await doc({ audience: "customer" });
    await version(id, 1);
    await version(id, 2, { effectiveAt: new Date(NOW.getTime() + HOUR) }); // future-dated: never early
    await version(id, 3, { status: "draft" });
    const res = await publicTerms();
    expect(res).toEqual({
      title: "Synthetic Terms of Use", versionLabel: "1.0", effectiveAt: expect.any(Date),
      bodyText: "Synthetic terms body v1.", contentFormat: "safe_markdown",
    });
    expect(Object.keys(res!).sort()).toEqual(["bodyText", "contentFormat", "effectiveAt", "title", "versionLabel"]);
    h.clock.advance(2 * HOUR);
    expect((await publicTerms())?.versionLabel).toBe("2.0");
    h.clock.set(NOW);
  });

  it("null: no terms-of-use document (other published documents are never returned)", async () => {
    await version(await doc({ slug: "privacy-notice" }), 1);
    expect(await publicTerms()).toBeNull();
  });

  it("null: document inactive", async () => {
    await version(await doc({ active: false }), 1);
    expect(await publicTerms()).toBeNull();
  });

  it("null: audience staff", async () => {
    await version(await doc({ audience: "staff" }), 1);
    expect(await publicTerms()).toBeNull();
  });

  it("null: not a standard document", async () => {
    await version(await doc({ kind: "custom_acceptance" }), 1);
    expect(await publicTerms()).toBeNull();
  });

  it("null: only a future-dated published version", async () => {
    await version(await doc(), 1, { effectiveAt: new Date(NOW.getTime() + 24 * HOUR) });
    expect(await publicTerms()).toBeNull();
  });

  it("null: no published version (draft only)", async () => {
    await version(await doc(), 1, { status: "draft" });
    expect(await publicTerms()).toBeNull();
  });

  it("is reachable without a session through the router", async () => {
    await version(await doc(), 1);
    Object.assign(h.services, { compliance: { publicTerms } });
    const caller = createCallerFactory(complianceRouter)({ services: h.services, session: null, request: newRequestContext("test"), transport: { issue() {}, clear() {} } });
    expect(await caller.policies.publicTerms()).toMatchObject({ versionLabel: "1.0" });
  });
});
