/**
 * Increment 21 (R24): "Add policies from files" preview + all-or-nothing commit. All data SYNTHETIC.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDeps, fakePrincipal, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { ulid } from "../../core/ids.js";
import type { SessionPrincipal } from "../../core/types.js";
import { newRequestContext } from "../../core/requestContext.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { users, userSessions } from "../identity/schema.js";
import { createBulkPoliciesService } from "./bulkPolicies.js";
import {
  analyzeBulkFile, BULK_POLICY_MAX_FILES, BULK_POLICY_MAX_TOTAL_BYTES, deriveTitle, hasForbiddenLabelChars, slugifyTitle, slugWithSuffix,
} from "./bulkPoliciesSchema.js";
import { hashPolicyContent } from "./domain.js";
import { complianceRouter } from "./router.js";
import { policyDocuments, policyVersions } from "./schema.js";

const NOW = new Date("2026-11-20T12:00:00.000Z");
const body = (heading: string, extra = "Synthetic policy text for Zeus Greene at example.test.") => `# ${heading}\n\n${extra}`;
const file = (fileName: string, bodyText: string) => ({ fileName, contentFormat: "safe_markdown" as const, bodyText });

describe("bulk policy helpers", () => {
  it("derives the title from the first # heading, otherwise the file name", () => {
    expect(deriveTitle("intro\n# Privacy Notice\n# Second", "x.md")).toBe("Privacy Notice");
    expect(deriveTitle("## Not a title\nplain", "cookie_policy.docx")).toBe("cookie policy");
  });

  it("makes slugs within 64 characters and suffixes them", () => {
    expect(slugifyTitle("Café Terms & Conditions!")).toBe("cafe-terms-conditions");
    expect(slugifyTitle("???")).toBe("policy");
    const long = slugifyTitle("a".repeat(100));
    expect(long).toHaveLength(64);
    expect(slugWithSuffix(long, 12)).toHaveLength(64);
    expect(slugWithSuffix(long, 12).endsWith("-12")).toBe(true);
  });

  it("refuses C0/C1 controls and bidi or invisible characters in titles", () => {
    for (const ch of ["\u0007", "\u0085", "\u061C", "\u200E", "\u200F", "\u202A", "\u202E", "\u2066", "\u2069", "\uFEFF"]) {
      expect(hasForbiddenLabelChars(`Terms${ch}x`)).toBe(true);
      expect(analyzeBulkFile(0, file("t.md", body(`Terms${ch}evil`))).issues).toContain("TITLE_INVALID_CHARACTERS");
    }
    for (const ch of ["\u2028", "\u2029", "\u180E", "\u2061", "\u2064", "\uFFF9", "\uFFFB", "\u{E0041}", "\u200B", "\u00AD"]) {
      expect(hasForbiddenLabelChars(`Terms${ch}x`)).toBe(true);
    }
    expect(hasForbiddenLabelChars("Plain Terms")).toBe(false);
    expect(hasForbiddenLabelChars("Café Übersicht – Terms")).toBe(false);
  });

  it("strips a leading BOM, normalises the body and hashes the normalised text", () => {
    const a = analyzeBulkFile(0, file("a.md", `\uFEFF# Terms\r\n\r\nSynthetic body text here.  `));
    expect(a.issues).toEqual([]);
    expect(a.normalizedBody).toBe("# Terms\n\nSynthetic body text here.");
    expect(a.sha256).toBe(hashPolicyContent("# Terms\n\nSynthetic body text here."));
    expect(analyzeBulkFile(0, file("short.txt", "tiny")).issues).toContain("BODY_INVALID");
  });
});

describe("bulk policy service", () => {
  let testDb: TestDb;
  let h: TestHarness;
  let admin: SessionPrincipal;
  let staleAdmin: SessionPrincipal;
  let customer: SessionPrincipal;
  let svc: ReturnType<typeof createBulkPoliciesService>;

  beforeAll(async () => {
    testDb = await createTestDb({ schema: { users, userSessions, policyDocuments, policyVersions } });
    h = createTestDeps({ db: testDb.db, now: NOW });
    svc = createBulkPoliciesService(h.deps);
    async function user(role: SessionPrincipal["role"], suffix: string, stepUpAt: Date | null) {
      const publicId = ulid();
      const [row] = await testDb.db.insert(users).values({
        publicId, role, status: "active", nameEnc: "synthetic", emailEnc: "synthetic", emailIndex: suffix.repeat(64),
      }).$returningId();
      return fakePrincipal({ role, userPublicId: publicId, userId: row!.id, stepUpAt });
    }
    admin = await user("admin", "a", NOW);
    staleAdmin = { ...(await user("admin", "b", null)) };
    customer = await user("customer", "c", NOW);
  }, 25_000);
  afterAll(async () => { await testDb?.cleanup(); });
  beforeEach(async () => {
    await testDb.db.delete(policyVersions);
    await testDb.db.delete(policyDocuments);
    h.audit.clear();
  });

  async function existingDoc(slug: string, kind: "standard" | "custom_acceptance" = "standard") {
    const publicId = ulid();
    const [doc] = await testDb.db.insert(policyDocuments).values({ publicId, slug, title: "Existing synthetic", audience: "customer", kind }).$returningId();
    await testDb.db.insert(policyVersions).values({
      publicId: ulid(), documentId: doc!.id, status: "published", publishedAt: NOW, versionLabel: "1.0", versionNumber: 1,
      bodyText: "Existing synthetic body.", contentHash: "a".repeat(64), effectiveAt: NOW,
    });
    return { publicId, id: doc!.id };
  }

  it("previews titles, unique suffixed slugs, existing slugs and invalid files without writing", async () => {
    await existingDoc("privacy-notice");
    const { items } = await svc.bulkPreview(admin, { files: [
      file("p.md", body("Privacy Notice")),
      file("t1.md", body("Terms")),
      file("t2.md", body("Terms", "A different synthetic terms text.")),
      file("bad.md", "tiny"),
    ] });
    expect(items.map((i) => [i.slug, i.status, i.defaultAction])).toEqual([
      ["privacy-notice-2", "slug_exists", "skip"],
      ["terms", "new", "create"],
      ["terms-2", "new", "create"],
      ["bad", "invalid", "skip"],
    ]);
    expect(items[0]!.allowedActions).toContain("new_version");
    expect(items[3]!.allowedActions).toEqual(["skip"]);
    expect(await testDb.db.select().from(policyDocuments)).toHaveLength(1);
    expect(h.audit.events).toHaveLength(0);
  });

  it("creates draft documents all-or-nothing with per-document and bulk audit, never publishing", async () => {
    const files = [file("a.md", body("Cookie Policy")), file("acceptable_use.txt", "Plain synthetic acceptable use text.")];
    const { items } = await svc.bulkPreview(admin, { files });
    const res = await svc.bulkCreate(admin, { files, choices: items.map((i) => ({ index: i.index, sha256: i.sha256, action: "create" as const })) });
    expect(res.documents.map((d) => d.slug)).toEqual(["cookie-policy", "acceptable-use"]);
    const docs = await testDb.db.select().from(policyDocuments);
    expect(docs.every((d) => d.audience === "customer" && d.requiresAcceptance === false)).toBe(true);
    const vers = await testDb.db.select().from(policyVersions);
    expect(vers.every((v) => v.status === "draft" && v.publishedAt === null)).toBe(true);
    expect(h.audit.named("policy.document.created")).toHaveLength(2);
    expect(h.audit.named("policy.bulk_created")).toEqual([expect.objectContaining({ safeCounts: { documents: 2 } })]);
  });

  it("is idempotent on a re-run (existing slugs skipped) and adds a draft version only when chosen", async () => {
    const files = [file("a.md", body("Refund Policy"))];
    await svc.bulkCreate(admin, { files, choices: [] });
    h.audit.clear();
    const again = await svc.bulkCreate(admin, { files, choices: [] });
    expect(again).toEqual({ documents: [], versions: [], skipped: [0] });
    expect(h.audit.events).toHaveLength(0);

    const { items } = await svc.bulkPreview(admin, { files });
    const v = await svc.bulkCreate(admin, { files, choices: [{ index: 0, sha256: items[0]!.sha256, action: "new_version" }] });
    expect(v.versions).toEqual([expect.objectContaining({ versionNumber: 2 })]);
    const [doc] = await testDb.db.select().from(policyDocuments).where(eq(policyDocuments.slug, "refund-policy"));
    const vers = await testDb.db.select().from(policyVersions).where(eq(policyVersions.documentId, doc!.id));
    expect(vers.map((x) => [x.versionNumber, x.versionLabel, x.status])).toEqual(expect.arrayContaining([[2, "2.0", "draft"]]));
    expect(h.audit.named("policy.version.draft_saved")).toHaveLength(1);
    expect(h.audit.named("policy.bulk_created")).toHaveLength(0);
  });

  it("refuses a changed file (CONFLICT) and an unskipped invalid file, writing nothing", async () => {
    const files = [file("a.md", body("Shipping Policy")), file("b.md", body("Returns Policy"))];
    const { items } = await svc.bulkPreview(admin, { files });
    const changed = [files[0]!, file("b.md", body("Returns Policy", "Edited synthetic text after preview."))];
    await expect(svc.bulkCreate(admin, { files: changed, choices: items.map((i) => ({ index: i.index, sha256: i.sha256, action: "create" as const })) }))
      .rejects.toMatchObject({ code: "CONFLICT", reasonCode: "BULK_PREVIEW_STALE" });
    await expect(svc.bulkCreate(admin, { files: [...files, file("bad.md", "tiny")], choices: [] }))
      .rejects.toMatchObject({ code: "VALIDATION", reasonCode: "BULK_FILE_INVALID" });
    await expect(svc.bulkCreate(admin, { files, choices: [{ index: 0, sha256: items[0]!.sha256, action: "new_version" }] }))
      .rejects.toMatchObject({ code: "CONFLICT", reasonCode: "BULK_PREVIEW_STALE" });
    expect(await testDb.db.select().from(policyDocuments)).toHaveLength(0);
    const ok = await svc.bulkCreate(admin, { files: [...files, file("bad.md", "tiny")], choices: [{ index: 2, sha256: analyzeBulkFile(2, file("bad.md", "tiny")).sha256, action: "skip" }] });
    expect(ok.documents).toHaveLength(2);
    expect(ok.skipped).toEqual([2]);
  });

  it("does not offer a new version on a non-standard document", async () => {
    await existingDoc("welcome-terms", "custom_acceptance");
    const files = [file("w.md", body("Welcome Terms"))];
    const { items } = await svc.bulkPreview(admin, { files });
    expect(items[0]).toMatchObject({ status: "slug_exists", existingDocument: { canAddVersion: false } });
    await expect(svc.bulkCreate(admin, { files, choices: [{ index: 0, sha256: items[0]!.sha256, action: "new_version" }] }))
      .rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("requires policies.manage with a fresh step-up, live in the transaction", async () => {
    const files = [file("a.md", body("Data Policy"))];
    await expect(svc.bulkCreate(staleAdmin, { files, choices: [] })).rejects.toMatchObject({ code: "STEP_UP_REQUIRED" });
    await expect(svc.bulkPreview(customer, { files })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(h.audit.named("authz.compliance.denied")).toHaveLength(2);
    expect(await testDb.db.select().from(policyDocuments)).toHaveLength(0);
  });

  it("enforces the 50-file and 3 MB limits in the router schema", async () => {
    const caller = createCallerFactory(complianceRouter);
    Object.assign(h.services, { compliance: { bulkPolicies: svc } });
    const as = caller({ services: h.services, session: admin, request: newRequestContext("test"), transport: { issue() {}, clear() {} } });
    const many = Array.from({ length: BULK_POLICY_MAX_FILES + 1 }, (_, i) => file(`f${i}.md`, body(`Policy ${i}`)));
    await expect(as.policies.admin.bulkPreview({ files: many })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const big = "x".repeat(170_000);
    const heavy = Array.from({ length: Math.ceil(BULK_POLICY_MAX_TOTAL_BYTES / big.length) + 1 }, (_, i) => file(`h${i}.md`, big));
    await expect(as.policies.admin.bulkPreview({ files: heavy })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const ok = await as.policies.admin.bulkPreview({ files: [file("a.md", body("Router Policy"))] });
    expect(ok.items).toHaveLength(1);
  });
});
