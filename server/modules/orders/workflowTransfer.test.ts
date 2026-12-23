/**
 * Increment 05 (A1) — workflow export / import: authorisation matrix, feature switch, round trip, drafts only,
 * idempotent apply, and the import abuse cases of contract §4 (oversized, deeply nested, wrong digest, unknown keys,
 * __proto__ / constructor keys, duplicate keys, 51 workflows, HTML in names, references to unknown policies).
 * Synthetic data only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, isNull } from "drizzle-orm";
import { DomainError } from "../../core/errors.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { Services } from "../../container.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { createTestDeps, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { createOrdersModule, type OrdersModule } from "./index.js";
import { ordersRouter } from "./router.js";
import { orderWorkflowDrafts, orderWorkflows, orderWorkflowVersions } from "./schema.js";
import { ORDER_WORKFLOW_TRANSFER_ENABLED } from "./settings.js";
import { deriveStages } from "../../../shared/workflowStages.js";
import { toDraft } from "./workflowDesign.js";
import { DEFAULT_WORKFLOW } from "./workflowTypes.js";
import { canonicalJson, jsonDepth, packageDigest, TRANSFER_FORMAT_VERSION_DISABLED, TRANSFER_READABLE_VERSIONS, transferFormatVersionFor } from "./workflowTransfer.js";
import { FakeEngagement, FakeFiles, fakeIdentity, insertUser, ordersTestSchema, type TestUser } from "./testSupport.js";

let t: TestDb;
let h: TestHarness;
let mod: OrdersModule;
let admin: TestUser;
let adminNoStepUp: TestUser;
let staff: TestUser;
let alice: TestUser;

const POLICY_TERMS = `01JD${"0".repeat(19)}T01`;
const POLICY_OTHER = `01JD${"0".repeat(19)}T02`;
const POLICY_STAFF = `01JD${"0".repeat(19)}T03`;
let published: { documentPublicId: string; slug: string; title: string; audience: string }[];

const code = (error: unknown) => (error instanceof DomainError ? `${error.code}:${error.reasonCode}` : String(error));
async function expectError(promise: Promise<unknown>, expected: string): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    expect(code(error)).toBe(expected);
    return error as DomainError;
  }
  throw new Error(`expected ${expected}`);
}
const call = (user: TestUser | null) =>
  createCallerFactory(ordersRouter)({ services: h.services, session: user?.principal ?? null, request: newRequestContext("test"), transport: { issue() {}, clear() {} } });
const transfer = () => mod.workflowTransfer;
let keySeq = 0;
const idem = () => `import-key-${String((keySeq += 1)).padStart(8, "0")}`;

type Pkg = { workflows: Record<string, unknown>[]; references: { policies: Record<string, unknown>[] }; integrity: { digest: string }; [key: string]: unknown };
async function exportAll(): Promise<Pkg> {
  const { packageText } = await transfer().exportPackage(admin.principal, { selection: { all: true } });
  return JSON.parse(packageText) as Pkg;
}
/** Re-seal after an edit (the digest then matches, so the edit itself is what is tested). */
const seal = (pkg: Pkg) => {
  pkg.integrity.digest = packageDigest(pkg.workflows, pkg.references);
  return JSON.stringify(pkg);
};
const counts = async () => ({
  workflows: (await t.db.select({ id: orderWorkflows.id }).from(orderWorkflows)).length,
  versions: (await t.db.select({ id: orderWorkflowVersions.id }).from(orderWorkflowVersions)).length,
  drafts: (await t.db.select({ id: orderWorkflowDrafts.id }).from(orderWorkflowDrafts)).length,
  defaultKey: (await t.db.select({ key: orderWorkflows.workflowKey }).from(orderWorkflows).where(eq(orderWorkflows.isDefault, true)))[0]?.key,
});
const clearDrafts = async () => {
  await t.db.delete(orderWorkflowDrafts).where(isNull(orderWorkflowDrafts.baseVersionId));
  await t.db.delete(orderWorkflowDrafts);
};

beforeAll(async () => {
  t = await createTestDb({ schema: ordersTestSchema });
  h = createTestDeps({ db: t.db });
  mod = createOrdersModule(h.deps);
  h.services.orders = mod;
  h.services.identity = fakeIdentity(h, t.db) as unknown as Services["identity"];
  h.services.files = new FakeFiles() as unknown as Services["files"];
  h.services.engagement = new FakeEngagement() as unknown as Services["engagement"];
  published = [
    { documentPublicId: POLICY_TERMS, slug: "terms", title: "Synthetic terms", audience: "customer" },
    { documentPublicId: POLICY_OTHER, slug: "other-terms", title: "Synthetic other terms", audience: "all" },
    { documentPublicId: POLICY_STAFF, slug: "staff-handbook", title: "Synthetic staff handbook", audience: "staff" },
  ];
  h.services.compliance = { listPublishedPolicies: async () => published } as unknown as Services["compliance"];
  admin = await insertUser(h, t.db, { role: "admin", stepUp: true });
  adminNoStepUp = await insertUser(h, t.db, { role: "admin" });
  staff = await insertUser(h, t.db, { role: "staff", stepUp: true });
  alice = await insertUser(h, t.db);
  await h.settings.set("orders.workflow_rules.enabled", true);
  await mod.workflows.installStandard(admin.principal);
  // A published workflow with an acceptance gate on a published customer policy.
  const draft = await mod.workflows.createDraft(admin.principal, { from: "standard", workflowKey: "intake", name: "Synthetic intake" });
  const definition = { ...toDraft(DEFAULT_WORKFLOW), acceptanceGates: [{ key: "terms", policyPublicId: POLICY_TERMS, point: "order_start" as const, signatureMode: "checkbox" as const, askAgainOnNewVersion: true }] };
  await mod.workflows.saveDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 1, name: "Synthetic intake", definition, layout: { nodes: [{ key: "submitted", x: 10, y: 20 }] } });
  await mod.workflows.publishDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 2, makeDefault: false });
});
afterAll(() => t.cleanup());
beforeEach(async () => {
  await h.settings.set("orders.workflow_transfer.enabled", true);
});

describe("workflow transfer: authorisation and switch", () => {
  it("anonymous, customers and staff are refused; admins need step-up to preview or apply", async () => {
    await expect(call(null).admin.workflows.transfer.status()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(call(alice).admin.workflows.transfer.status()).rejects.toMatchObject({ code: "FORBIDDEN" });
    for (const user of [alice, staff]) {
      await expect(call(user).admin.workflows.transfer.export({ selection: { all: true } })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(call(user).admin.workflows.transfer.preview({ packageText: "{}" })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(call(user).admin.workflows.transfer.applyImport({ packageText: "{}", idempotencyKey: idem(), decisions: [], policyMappings: [] })).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    await expect(call(adminNoStepUp).admin.workflows.transfer.preview({ packageText: "{}" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    // The service re-checks persisted step-up in the transaction (zero trust), not just the session snapshot.
    await expectError(transfer().preview(adminNoStepUp.principal, { packageText: "{}" }), "STEP_UP_REQUIRED:STEP_UP_REQUIRED");
    await expectError(transfer().exportPackage(staff.principal, { selection: { all: true } }), "FORBIDDEN:ACTOR_NOT_AUTHORIZED");
    // Increment 24 (B2): export needs a fresh step-up too, at the router and again in the transaction.
    await expect(call(adminNoStepUp).admin.workflows.transfer.export({ selection: { all: true } })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expectError(transfer().exportPackage(adminNoStepUp.principal, { selection: { all: true } }), "STEP_UP_REQUIRED:STEP_UP_REQUIRED");
    expect(await call(admin).admin.workflows.transfer.status()).toEqual({ enabled: true, canToggle: true, canExport: true, canImport: true, maxBytes: 2_097_152, maxWorkflows: 50 });
    // A body over 2 MiB is refused by the input schema before the service.
    await expect(call(admin).admin.workflows.transfer.preview({ packageText: "x".repeat(2_097_153) })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("D10: on by default; the on-page switch is admin-only, audited and needs no other setting", async () => {
    expect(ORDER_WORKFLOW_TRANSFER_ENABLED.default).toBe(true);
    await h.settings.set("orders.workflow_transfer.enabled", false);
    await expect(call(null).admin.workflows.transfer.setEnabled({ enabled: true })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    for (const user of [alice, staff]) await expect(call(user).admin.workflows.transfer.setEnabled({ enabled: true })).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Zero trust: the service re-checks persisted authority even when the router is bypassed.
    await expect(transfer().setEnabled(staff.principal, { enabled: true })).rejects.toBeInstanceOf(DomainError);
    await expect(transfer().setEnabled(alice.principal, { enabled: true })).rejects.toBeInstanceOf(DomainError);
    expect((await transfer().status(admin.principal)).enabled).toBe(false);
    await expect(call(admin).admin.workflows.transfer.setEnabled({ enabled: true, extra: 1 } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    h.audit.events.length = 0;
    expect(await call(admin).admin.workflows.transfer.setEnabled({ enabled: true })).toEqual({ enabled: true, changed: true });
    const event = h.audit.events.find((candidate) => candidate.eventName === "workflow.transfer_setting_changed");
    expect(event?.attributes).toMatchObject({ setting_key: "orders.workflow_transfer.enabled", from_value: "false", to_value: "true", via: "workflows_page" });
    expect((await transfer().status(admin.principal)).enabled).toBe(true);
    expect(await transfer().setEnabled(admin.principal, { enabled: true })).toEqual({ enabled: true, changed: false });
  });

  it("increment 24 (B2): export, preview and apply are refused while jobs drain for maintenance", async () => {
    const services = h.services as unknown as { jobAdmin?: unknown };
    const before = services.jobAdmin;
    const pkg = await exportAll();
    services.jobAdmin = { isDraining: async () => true };
    try {
      await expectError(transfer().exportPackage(admin.principal, { selection: { all: true } }), "MAINTENANCE:WORKFLOW_TRANSFER_MAINTENANCE");
      await expectError(transfer().preview(admin.principal, { packageText: "{}" }), "MAINTENANCE:WORKFLOW_TRANSFER_MAINTENANCE");
      await expectError(transfer().applyImport(admin.principal, { packageText: seal(pkg), idempotencyKey: idem(), decisions: [], policyMappings: [] }), "MAINTENANCE:WORKFLOW_TRANSFER_MAINTENANCE");
    } finally {
      services.jobAdmin = before;
    }
  });

  it("when switched off: every step is refused and status says so", async () => {
    await h.settings.set("orders.workflow_transfer.enabled", false);
    expect((await transfer().status(admin.principal)).enabled).toBe(false);
    await expectError(transfer().exportPackage(admin.principal, { selection: { all: true } }), "FORBIDDEN:WORKFLOW_TRANSFER_DISABLED");
    await expectError(transfer().preview(admin.principal, { packageText: "{}" }), "FORBIDDEN:WORKFLOW_TRANSFER_DISABLED");
    await expectError(transfer().applyImport(admin.principal, { packageText: seal(await exportAllWhileOff()), idempotencyKey: idem(), decisions: [], policyMappings: [] }), "FORBIDDEN:WORKFLOW_TRANSFER_DISABLED");
  });
});

async function exportAllWhileOff(): Promise<Pkg> {
  await h.settings.set("orders.workflow_transfer.enabled", true);
  const pkg = await exportAll();
  await h.settings.set("orders.workflow_transfer.enabled", false);
  return pkg;
}

describe("workflow transfer: export", () => {
  it("exports published definitions with layout and portable policy references, no local ids; audited", async () => {
    await clearDrafts();
    const standalone = await mod.workflows.createDraft(admin.principal, { from: "blank", workflowKey: "sketch", name: "Synthetic sketch" });
    const { fileName, packageText } = await transfer().exportPackage(admin.principal, { selection: { all: true } });
    expect(fileName).toMatch(/^readypackets-workflows-\d{8}-\d{4}\.json$/);
    const pkg = JSON.parse(packageText) as Pkg;
    expect(pkg).toMatchObject({ format: "readypackets.workflows", formatVersion: 2, source: { release: expect.any(String), label: expect.any(String) }, integrity: { algorithm: "sha256" } });
    expect(pkg.integrity.digest).toBe(packageDigest(pkg.workflows, pkg.references));
    expect(pkg.workflows.map((workflow) => [workflow.key, workflow.unpublished])).toEqual([
      ["intake", false],
      ["sketch", true],
      ["standard", false],
    ]);
    const intake = pkg.workflows[0] as { definition: { acceptanceGates: { policyRef: string }[] }; layout: unknown; description: unknown };
    expect(intake.definition.acceptanceGates[0]!.policyRef).toBe("policy_1");
    expect(intake.layout).toEqual({ nodes: [{ key: "submitted", x: 10, y: 20 }] });
    expect(intake.description).toBeNull();
    expect(pkg.references.policies).toEqual([{ ref: "policy_1", slug: "terms", title: "Synthetic terms", audience: "customer" }]);
    for (const secret of [POLICY_TERMS, admin.publicId, standalone.publicId]) expect(packageText).not.toContain(secret);
    expect(packageText).not.toMatch(/"(id|userId|workflowId|versionId|createdByUserId)"/);
    const event = h.audit.events.filter((e) => e.eventName === "workflow.exported").at(-1)!;
    expect(event).toMatchObject({ action: "export", attributes: { digest: pkg.integrity.digest, keys: "intake,sketch,standard", selection: "all" }, safeCounts: { workflows: 3, unpublished: 1, policy_references: 1 } });
  });

  it("a selection exports only the named keys; an unknown key is not found", async () => {
    const { packageText } = await transfer().exportPackage(admin.principal, { selection: { workflowKeys: ["standard"] } });
    const pkg = JSON.parse(packageText) as Pkg;
    expect(pkg.workflows.map((workflow) => workflow.key)).toEqual(["standard"]);
    expect(pkg.references.policies).toEqual([]);
    await expectError(transfer().exportPackage(admin.principal, { selection: { workflowKeys: ["nope_missing"] } }), "NOT_FOUND:WORKFLOW_NOT_FOUND");
  });

  it("canonical JSON sorts keys at every level and the depth scan ignores brackets in strings", () => {
    expect(canonicalJson({ b: [{ d: 1, c: "x" }], a: null })).toBe('{"a":null,"b":[{"c":"x","d":1}]}');
    expect(jsonDepth('{"a":"[[[[[[","b":[1]}', 24)).toBe(2);
  });
});

describe("workflow transfer: preview and apply", () => {
  it("preview shows existing workflows, suggested keys and slug matches; audited", async () => {
    await clearDrafts();
    const pkg = await exportAll();
    const preview = await transfer().preview(admin.principal, { packageText: JSON.stringify(pkg) });
    expect(preview.blocking).toEqual([]);
    const intake = preview.workflows.find((workflow) => workflow.key === "intake")!;
    expect(intake).toMatchObject({ valid: true, unpublished: false, existing: { name: "Synthetic intake", hasDraft: false }, suggestedKey: "intake_2" });
    expect(preview.references.policies).toEqual([
      { ref: "policy_1", slug: "terms", title: "Synthetic terms", audience: "customer", usedBy: ["intake"], resolution: { status: "matched", localPolicyPublicId: POLICY_TERMS, title: "Synthetic terms" } },
    ]);
    const event = h.audit.events.filter((e) => e.eventName === "workflow.import_previewed").at(-1)!;
    expect(event).toMatchObject({ outcome: "completed", attributes: { digest: preview.digest, digest_matches: true }, safeCounts: { workflows: 2, valid: 2, blocking: 0 } });
  });

  it("apply creates drafts only (create = unique key, draft = draft of the existing workflow); nothing is published", async () => {
    await clearDrafts();
    const pkg = await exportAll();
    const before = await counts();
    const key = idem();
    const input = { packageText: JSON.stringify(pkg), idempotencyKey: key, decisions: [{ key: "intake", action: "create" as const }, { key: "standard", action: "draft" as const }], policyMappings: [] };
    const result = await transfer().applyImport(admin.principal, input);
    expect(result.replayed).toBe(false);
    expect(result.results).toEqual([
      { key: "intake", action: "create", workflowKey: "intake_2", draftPublicId: expect.any(String) },
      { key: "standard", action: "draft", workflowKey: "standard", draftPublicId: expect.any(String) },
    ]);
    const after = await counts();
    expect(after).toEqual({ ...before, drafts: before.drafts + 2 });
    const created = await mod.workflows.getDraft(result.results[0]!.draftPublicId!);
    expect(created).toMatchObject({ workflowPublicId: null, workflowKey: "intake_2", name: "Synthetic intake" });
    expect(created.definition.acceptanceGates?.[0]?.policyPublicId).toBe(POLICY_TERMS);
    const drafted = await mod.workflows.getDraft(result.results[1]!.draftPublicId!);
    expect(drafted.workflowPublicId).not.toBeNull();
    const event = h.audit.events.filter((e) => e.eventName === "workflow.imported").at(-1)!;
    expect(event).toMatchObject({ resource: { type: "order_workflow_import", publicId: result.importPublicId }, attributes: { digest: pkg.integrity.digest, outcome: "intake:create=intake_2,standard:draft" }, safeCounts: { created: 1, drafted: 1, skipped: 0 } });

    // Replay with the same key and request: one effect. Same key, different choices: refused.
    const replay = await transfer().applyImport(admin.principal, { ...input, decisions: [...input.decisions].reverse() });
    expect(replay).toEqual({ ...result, replayed: true });
    expect((await counts()).drafts).toBe(after.drafts);
    // Same key and content but a tampered declared digest: the wrong digest blocks even a replay.
    const tampered = { ...pkg, integrity: { ...pkg.integrity, digest: "0".repeat(64) } };
    await expectError(transfer().applyImport(admin.principal, { ...input, packageText: JSON.stringify(tampered) }), "VALIDATION:PACKAGE_BLOCKED");
    await expectError(transfer().applyImport(admin.principal, { ...input, decisions: [{ key: "intake", action: "skip" }, { key: "standard", action: "skip" }] }), "CONFLICT:IDEMPOTENCY_KEY_REUSED");

    // The existing workflow now has a draft: "draft" is refused, nothing written.
    await expectError(transfer().applyImport(admin.principal, { ...input, idempotencyKey: idem(), decisions: [{ key: "intake", action: "skip" }, { key: "standard", action: "draft" }] }), "CONFLICT:WORKFLOW_DRAFT_EXISTS");
    expect((await counts()).drafts).toBe(after.drafts);
  });

  it("every workflow needs a decision; draft needs an existing workflow", async () => {
    await clearDrafts();
    const pkg = await exportAll();
    const text = JSON.stringify(pkg);
    await expectError(transfer().applyImport(admin.principal, { packageText: text, idempotencyKey: idem(), decisions: [{ key: "intake", action: "skip" }], policyMappings: [] }), "VALIDATION:DECISIONS_INCOMPLETE");
    pkg.workflows[0]!.key = "brand_new";
    await expectError(
      transfer().applyImport(admin.principal, { packageText: seal(pkg), idempotencyKey: idem(), decisions: [{ key: "brand_new", action: "draft" }, { key: "standard", action: "skip" }], policyMappings: [] }),
      "VALIDATION:IMPORT_NO_EXISTING_WORKFLOW",
    );
  });
});

describe("workflow transfer: import abuse cases (§4)", () => {
  const structural = async (text: string, expected: string) => {
    await expectError(transfer().preview(admin.principal, { packageText: text }), expected);
    await expectError(transfer().applyImport(admin.principal, { packageText: text, idempotencyKey: idem(), decisions: [], policyMappings: [] }), expected);
  };

  it("oversized, deeply nested, not JSON, wrong format version", async () => {
    await structural(`"${"x".repeat(2 * 1024 * 1024)}"`, "VALIDATION:PACKAGE_TOO_LARGE");
    // Multi-byte text: the limit is in UTF-8 bytes, not characters.
    await structural(`"${"é".repeat(1024 * 1024 + 1)}"`, "VALIDATION:PACKAGE_TOO_LARGE");
    await structural(`${"[".repeat(40)}${"]".repeat(40)}`, "VALIDATION:PACKAGE_TOO_DEEP");
    await structural("{not json", "VALIDATION:PACKAGE_NOT_JSON");
    // Very wide but shallow and under 2 MiB: refused as too large, never a RangeError (500).
    await structural(`[${"0,".repeat(600_000)}0]`, "VALIDATION:PACKAGE_TOO_LARGE");
    await structural(`{${Array.from({ length: 210_000 }, (_, i) => `"${i.toString(36)}":0`).join(",")}}`, "VALIDATION:PACKAGE_TOO_LARGE");
    const pkg = await exportAll();
    // Increment 26: version 6 is readable here (phase questions & folder switches); increment 27: version 7 too. The next unknown version is refused.
    await structural(JSON.stringify({ ...pkg, formatVersion: 8 }), "VALIDATION:PACKAGE_FORMAT_UNSUPPORTED");
    await structural(JSON.stringify({ ...pkg, format: "something.else" }), "VALIDATION:PACKAGE_FORMAT_UNSUPPORTED");
  });

  it("__proto__ / constructor / prototype keys and unknown keys are refused", async () => {
    const text = JSON.stringify(await exportAll());
    await structural(text.replace('"format"', '"__proto__":{"polluted":true},"format"'), "VALIDATION:PACKAGE_FORBIDDEN_KEY");
    await structural(text.replace('"states":[{', '"states":[{"constructor":{"prototype":{}},'), "VALIDATION:PACKAGE_FORBIDDEN_KEY");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const pkg = await exportAll();
    pkg.workflows[0]!.extra = "unexpected";
    await structural(seal(pkg), "VALIDATION:PACKAGE_INVALID");
    const pkg2 = await exportAll();
    (pkg2.workflows[0]!.definition as Record<string, unknown>).script = "alert(1)";
    await structural(seal(pkg2), "VALIDATION:PACKAGE_INVALID");
  });

  it("wrong digest blocks preview and apply; no 'import anyway'", async () => {
    const pkg = await exportAll();
    pkg.workflows[0]!.name = "Edited by hand";
    const text = JSON.stringify(pkg);
    const preview = await transfer().preview(admin.principal, { packageText: text });
    expect(preview.blocking.map((entry) => entry.code)).toEqual(["DIGEST_MISMATCH"]);
    expect(h.audit.events.filter((e) => e.eventName === "workflow.import_previewed").at(-1)).toMatchObject({ outcome: "denied", reasonCode: "DIGEST_MISMATCH", attributes: { digest_matches: false } });
    await expectError(
      transfer().applyImport(admin.principal, { packageText: text, idempotencyKey: idem(), decisions: pkg.workflows.map((workflow) => ({ key: String(workflow.key), action: "skip" as const })), policyMappings: [] }),
      "VALIDATION:PACKAGE_BLOCKED",
    );
  });

  it("duplicate workflow keys and 51 workflows are blocking", async () => {
    const pkg = await exportAll();
    pkg.workflows.push(structuredClone(pkg.workflows[0]!));
    expect((await transfer().preview(admin.principal, { packageText: seal(pkg) })).blocking.map((entry) => entry.code)).toEqual(["DUPLICATE_WORKFLOW_KEY"]);
    const many = await exportAll();
    const template = many.workflows.find((workflow) => workflow.key === "standard")!;
    many.workflows = Array.from({ length: 51 }, (_, index) => ({ ...structuredClone(template), key: `bulk_${index + 1}` }));
    const preview = await transfer().preview(admin.principal, { packageText: seal(many) });
    expect(preview.blocking.map((entry) => entry.code)).toEqual(["TOO_MANY_WORKFLOWS"]);
    expect(preview.workflows).toHaveLength(50);
    const bad = await exportAll();
    bad.workflows[0]!.key = "Bad-Key";
    expect((await transfer().preview(admin.principal, { packageText: seal(bad) })).blocking.map((entry) => entry.code)).toEqual(["WORKFLOW_KEY_INVALID"]);
  });

  it("HTML or script in names makes the workflow invalid: it can only be skipped", async () => {
    await clearDrafts();
    const pkg = await exportAll();
    const standard = pkg.workflows.find((workflow) => workflow.key === "standard")!;
    standard.name = "<script>alert(1)</script>";
    ((standard.definition as { states: { label: string }[] }).states[0]!).label = "<img src=x onerror=alert(1)>";
    const text = seal(pkg);
    const preview = await transfer().preview(admin.principal, { packageText: text });
    const row = preview.workflows.find((workflow) => workflow.key === "standard")!;
    expect(row.valid).toBe(false);
    expect(row.findings.filter((finding) => finding.code === "TEXT_MARKUP").map((finding) => finding.path)).toEqual(["name", "definition.states.0.label"]);
    await expectError(
      transfer().applyImport(admin.principal, { packageText: text, idempotencyKey: idem(), decisions: [{ key: "intake", action: "skip" }, { key: "standard", action: "create" }], policyMappings: [] }),
      "VALIDATION:WORKFLOW_INVALID",
    );
    const skipped = await transfer().applyImport(admin.principal, { packageText: text, idempotencyKey: idem(), decisions: [{ key: "intake", action: "create" }, { key: "standard", action: "skip" }], policyMappings: [] });
    expect(skipped.results.find((result) => result.key === "standard")).toEqual({ key: "standard", action: "skip", workflowKey: null, draftPublicId: null });
  });

  it("references: unknown refs are invalid; unmatched slugs need a mapping to a published customer policy or explicit gate removal", async () => {
    await clearDrafts();
    const unknownRef = await exportAll();
    ((unknownRef.workflows[0]!.definition as { acceptanceGates: { policyRef: string }[] }).acceptanceGates[0]!).policyRef = "policy_9";
    const unknownPreview = await transfer().preview(admin.principal, { packageText: seal(unknownRef) });
    expect(unknownPreview.workflows[0]).toMatchObject({ key: "intake", valid: false });
    expect(unknownPreview.workflows[0]!.findings.map((finding) => finding.code)).toContain("GATE_REFERENCE_UNKNOWN");

    const pkg = await exportAll();
    pkg.references.policies[0]!.slug = "missing-on-target";
    const text = seal(pkg);
    const preview = await transfer().preview(admin.principal, { packageText: text });
    expect(preview.references.policies[0]).toMatchObject({ ref: "policy_1", usedBy: ["intake"], resolution: { status: "not_found" } });
    expect(preview.workflows[0]!.valid).toBe(true);
    const decisions = [{ key: "intake", action: "create" as const }, { key: "standard", action: "skip" as const }];
    const apply = (policyMappings: { ref: string; localPolicyPublicId?: string; removeGates?: true }[]) => transfer().applyImport(admin.principal, { packageText: text, idempotencyKey: idem(), decisions, policyMappings });
    await expectError(apply([]), "VALIDATION:POLICY_MAPPING_REQUIRED");
    await expectError(apply([{ ref: "policy_1", localPolicyPublicId: POLICY_STAFF }]), "VALIDATION:POLICY_MAPPING_INVALID");
    await expectError(apply([{ ref: "policy_1", localPolicyPublicId: `01JD${"0".repeat(19)}T99` }]), "VALIDATION:POLICY_MAPPING_INVALID");
    await expectError(apply([{ ref: "policy_7", removeGates: true }]), "VALIDATION:POLICY_MAPPING_UNKNOWN_REF");
    // Skipping every workflow that uses the reference needs no mapping.
    const none = await transfer().applyImport(admin.principal, { packageText: text, idempotencyKey: idem(), decisions: [{ key: "intake", action: "skip" }, { key: "standard", action: "skip" }], policyMappings: [] });
    expect(none.results.every((result) => result.action === "skip")).toBe(true);

    const mapped = await apply([{ ref: "policy_1", localPolicyPublicId: POLICY_OTHER }]);
    const mappedDraft = await mod.workflows.getDraft(mapped.results[0]!.draftPublicId!);
    expect(mappedDraft.definition.acceptanceGates?.map((gate) => gate.policyPublicId)).toEqual([POLICY_OTHER]);
    const removed = await apply([{ ref: "policy_1", removeGates: true }]);
    const removedDraft = await mod.workflows.getDraft(removed.results[0]!.draftPublicId!);
    expect(removedDraft.definition.acceptanceGates ?? []).toEqual([]);
    expect(h.audit.events.filter((e) => e.eventName === "workflow.imported").at(-1)).toMatchObject({ attributes: { gates_removed: true } });
  });
});

describe("workflow transfer: format version 2 (increment 06, D8)", () => {
  const tasks = {
    uploads: [{ key: "voice", label: "Voice note", kind: "audio" as const, minCount: 1, maxCount: 1, allowedTypes: ["mp3", "m4a"], uploadedBy: ["customer" as const], capture: "record" as const, maxMinutes: 5 }],
    acknowledgements: [{ key: "brief_note", title: "Your brief", body: "Please confirm the brief below.", acceptedBy: "customer" as const, requireTypedName: false, source: "order_note" as const }],
    documents: [{ key: "contract", label: "Contract", responseModes: ["edit_in_portal" as const, "acknowledge" as const], required: true, allowedTypes: ["docx"] }],
  };

  it("exports version 2 and round-trips customer tasks", async () => {
    await clearDrafts();
    const pkg = await exportAll();
    expect(pkg.formatVersion).toBe(2);
    const workflow = pkg.workflows[0] as { definition: { states: { requirements?: unknown }[] } };
    workflow.definition.states[1]!.requirements = tasks;
    const preview = await transfer().preview(admin.principal, { packageText: seal(pkg) });
    expect(preview.blocking).toEqual([]);
    expect(preview.workflows.every((entry) => entry.valid)).toBe(true);
  });

  it("still imports version 1 files; refuses unknown task fields", async () => {
    await clearDrafts();
    const v1 = await exportAll();
    v1.formatVersion = 1;
    const preview = await transfer().preview(admin.principal, { packageText: seal(v1) });
    expect(preview.formatVersion).toBe(1);
    expect(preview.blocking).toEqual([]);
    const bad = await exportAll();
    (bad.workflows[0] as { definition: { states: { requirements?: unknown }[] } }).definition.states[1]!.requirements = {
      ...tasks,
      documents: [{ ...tasks.documents[0], script: "x" }],
    };
    await expectError(transfer().preview(admin.principal, { packageText: seal(bad) }), "VALIDATION:PACKAGE_INVALID");
  });
});

describe("workflow transfer: increment 10 phase policy acknowledgement (D2.7)", () => {
  const firstAck = (definition: { stages?: unknown[] }) => (definition.stages?.[0] as { acknowledgement?: Record<string, unknown> } | undefined)?.acknowledgement;
  it("exports the phase policy as a package reference and maps it back on import; unresolved keeps the requirement on the placeholder", async () => {
    await clearDrafts();
    const stages = deriveStages(DEFAULT_WORKFLOW).map((stage, index) =>
      index === 0 ? { ...stage, acknowledgement: { policy: "required" as const, source: "policy" as const, policyPublicId: POLICY_TERMS, signatureMode: "typed_name" as const } } : stage);
    const draft = await mod.workflows.createDraft(admin.principal, { from: "standard", workflowKey: "ice_queen", name: "Ice Queen phases" });
    await mod.workflows.saveDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 1, name: "Ice Queen phases", definition: { ...toDraft(DEFAULT_WORKFLOW), stages } });
    const { packageText } = await transfer().exportPackage(admin.principal, { selection: { workflowKeys: ["ice_queen"] } });
    const pkg = JSON.parse(packageText) as Pkg;
    expect(pkg.formatVersion).toBe(4);
    const ack = (pkg.workflows[0]!.definition as { stages: { acknowledgement: Record<string, unknown> }[] }).stages[0]!.acknowledgement;
    expect(ack).toEqual({ policy: "required", source: "policy", policyRef: "policy_1", signatureMode: "typed_name" });
    expect(pkg.references.policies).toEqual([{ ref: "policy_1", slug: "terms", title: "Synthetic terms", audience: "customer" }]);
    expect(packageText).not.toContain(POLICY_TERMS);

    // Matched by slug on the target: the local policy id comes back.
    const decisions = [{ key: "ice_queen", action: "create" as const }];
    const matched = await transfer().applyImport(admin.principal, { packageText, idempotencyKey: idem(), decisions, policyMappings: [] });
    const matchedDraft = await mod.workflows.getDraft(matched.results[0]!.draftPublicId!);
    expect(firstAck(matchedDraft.definition)).toMatchObject({ source: "policy", policyPublicId: POLICY_TERMS, signatureMode: "typed_name" });

    // Not on the target: a mapping is required (the reference counts as used), and an explicit removal keeps the
    // requirement on the placeholder so the draft cannot be published until an administrator picks a policy.
    pkg.references.policies[0]!.slug = "missing-on-target";
    const text = seal(pkg);
    const preview = await transfer().preview(admin.principal, { packageText: text });
    expect(preview.references.policies[0]).toMatchObject({ ref: "policy_1", usedBy: ["ice_queen"], resolution: { status: "not_found" } });
    expect(preview.workflows[0]!.findings.map((finding) => finding.code)).toContain("STAGE_ACK_POLICY_UNRESOLVED");
    await expectError(transfer().applyImport(admin.principal, { packageText: text, idempotencyKey: idem(), decisions, policyMappings: [] }), "VALIDATION:POLICY_MAPPING_REQUIRED");
    const mapped = await transfer().applyImport(admin.principal, { packageText: text, idempotencyKey: idem(), decisions, policyMappings: [{ ref: "policy_1", localPolicyPublicId: POLICY_OTHER }] });
    expect(firstAck((await mod.workflows.getDraft(mapped.results[0]!.draftPublicId!)).definition)?.policyPublicId).toBe(POLICY_OTHER);
    const removed = await transfer().applyImport(admin.principal, { packageText: text, idempotencyKey: idem(), decisions, policyMappings: [{ ref: "policy_1", removeGates: true }] });
    const removedDraft = await mod.workflows.getDraft(removed.results[0]!.draftPublicId!);
    expect(firstAck(removedDraft.definition)).toMatchObject({ policy: "required", source: "policy", policyPublicId: "0".repeat(26) });
    expect(removedDraft.publishable).toBe(false);

    // A local id from another installation is never accepted.
    const foreign = JSON.parse(packageText) as Pkg;
    const foreignAck = (foreign.workflows[0]!.definition as { stages: { acknowledgement: Record<string, unknown> }[] }).stages[0]!.acknowledgement;
    delete foreignAck.policyRef;
    foreignAck.policyPublicId = POLICY_TERMS;
    const foreignPreview = await transfer().preview(admin.principal, { packageText: seal(foreign) });
    expect(foreignPreview.workflows[0]).toMatchObject({ valid: false });
    expect(foreignPreview.workflows[0]!.findings.map((finding) => finding.code)).toContain("STAGE_ACK_POLICY_ID_FOREIGN");
  });

  it("never writes a local policy id, even from a malformed draft", async () => {
    await clearDrafts();
    const stages = deriveStages(DEFAULT_WORKFLOW).map((stage, index) =>
      index === 0 ? { ...stage, acknowledgement: { policy: "required", source: "policy", policyPublicId: 12345 } } : stage);
    const draft = await mod.workflows.createDraft(admin.principal, { from: "standard", workflowKey: "zeus_sketch", name: "Zeus sketch" });
    await mod.workflows.saveDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 1, name: "Zeus sketch", definition: { ...toDraft(DEFAULT_WORKFLOW), stages } });
    const { packageText } = await transfer().exportPackage(admin.principal, { selection: { workflowKeys: ["zeus_sketch"] } });
    expect(packageText).not.toContain("policyPublicId");
    expect(firstAck((JSON.parse(packageText) as Pkg).workflows[0]!.definition as { stages?: unknown[] })).toEqual({ policy: "required", source: "policy" });
  });
});

describe("workflow transfer: increment 10 status colours (D1.4)", () => {
  it("round-trips a named colour and Automatic; files without colour stay on format 2 or 3", async () => {
    await clearDrafts();
    const base = toDraft(DEFAULT_WORKFLOW);
    const states = base.states.map((state, index) => (index === 0 ? { ...state, color: "teal" as const } : index === 1 ? { ...state, color: null } : state));
    const draft = await mod.workflows.createDraft(admin.principal, { from: "standard", workflowKey: "ice_queen_colours", name: "Ice Queen colours" });
    await mod.workflows.saveDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 1, name: "Ice Queen colours", definition: { ...base, states } });
    const { packageText } = await transfer().exportPackage(admin.principal, { selection: { workflowKeys: ["ice_queen_colours"] } });
    const pkg = JSON.parse(packageText) as Pkg;
    expect(pkg.formatVersion).toBe(4);
    const exported = (pkg.workflows[0]!.definition as { states: { color?: unknown }[] }).states;
    expect(exported[0]!.color).toBe("teal");
    expect(exported.slice(1).every((state) => state.color === undefined || state.color === null)).toBe(true);
    const imported = await transfer().applyImport(admin.principal, { packageText, idempotencyKey: idem(), decisions: [{ key: "ice_queen_colours", action: "create" }], policyMappings: [] });
    const importedDraft = await mod.workflows.getDraft(imported.results[0]!.draftPublicId!);
    expect((importedDraft.definition.states[0] as { color?: unknown }).color).toBe("teal");

    // Unknown colour: refused with the field path, nothing stored.
    const before = await counts();
    (pkg.workflows[0]!.definition as { states: { color?: unknown }[] }).states[0]!.color = "#00ff00";
    const error = await expectError(transfer().preview(admin.principal, { packageText: seal(pkg) }), "VALIDATION:PACKAGE_COLOR_UNKNOWN");
    expect(error.details).toMatchObject({ issuePaths: ["workflows.0.definition.states.0.color"] });
    await expectError(transfer().applyImport(admin.principal, { packageText: seal(pkg), idempotencyKey: idem(), decisions: [{ key: "ice_queen_colours", action: "create" }], policyMappings: [] }), "VALIDATION:PACKAGE_COLOR_UNKNOWN");
    expect(await counts()).toEqual(before);

    // A workflow without colours is still written as an older format.
    const plain = JSON.parse((await transfer().exportPackage(admin.principal, { selection: { workflowKeys: ["standard"] } })).packageText) as Pkg;
    expect([2, 3]).toContain(plain.formatVersion);
  });
});

describe("workflow transfer: increment 27 format 7 (phase disabled switch, §9 / §11.2)", () => {
  type Def = { states: Record<string, unknown>[]; transitions: Record<string, unknown>[]; stages: Record<string, unknown>[] };
  /**
   * Adds a valid disabled phase: an extra status `on_hold` that nothing moves INTO (so H-27a has nothing to refuse)
   * in its own last phase `hold`, switched off. `gated` adds the team review, which publishing must acknowledge (N-27r).
   */
  function withDisabledHold(definition: Def, gated = false): Def {
    const out = structuredClone(definition);
    const active = out.states.find((state) => state.kind === "active")!;
    out.states.push({ ...active, key: "on_hold", label: "On hold", customerLabel: "On hold" });
    out.transitions.push({ ...out.transitions[0], from: "on_hold", to: active.key });
    const template = out.stages[0]!;
    out.stages.push({
      ...Object.fromEntries(Object.entries(template).filter(([key]) => !["questions", "stageActions", "folders", "fileSync"].includes(key))),
      key: "hold", label: "Hold", customerLabel: "On hold", statusKeys: ["on_hold"], completesOn: "manual",
      adminTasks: gated ? ["review_submission"] : [], disabled: true,
    });
    return out;
  }
  /** A published phases workflow; its stored version then gains the disabled phase (independent of publish rules). */
  async function publishedWithDisabledPhase(workflowKey: string, gated = false) {
    const draft = await mod.workflows.createDraft(admin.principal, { from: "phases", workflowKey, name: `Synthetic ${workflowKey}` });
    const published = await mod.workflows.publishDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 1, makeDefault: false });
    const [workflow] = await t.db.select().from(orderWorkflows).where(eq(orderWorkflows.publicId, published.workflowPublicId));
    const [version] = await t.db.select().from(orderWorkflowVersions).where(eq(orderWorkflowVersions.id, workflow!.currentVersionId!));
    const definition = withDisabledHold(version!.definition as unknown as Def, gated);
    await t.db.update(orderWorkflowVersions).set({ definition: definition as never }).where(eq(orderWorkflowVersions.id, version!.id));
    return { workflowKey, workflowPublicId: published.workflowPublicId, disabledIndex: definition.stages.length - 1 };
  }
  const exportOne = async (workflowKey: string): Promise<Pkg> =>
    JSON.parse((await transfer().exportPackage(admin.principal, { selection: { workflowKeys: [workflowKey] } })).packageText) as Pkg;
  const definitionOf = (pkg: Pkg) => (pkg.workflows[0] as { definition: Def }).definition;
  const stagesOf = (pkg: Pkg) => definitionOf(pkg).stages;
  const findingCodes = (preview: { workflows: { findings: { code: string }[] }[] }) => preview.workflows[0]!.findings.map((finding) => finding.code);

  it("writes version 7 only when a phase is disabled, and reads 1 through 7", () => {
    expect(TRANSFER_FORMAT_VERSION_DISABLED).toBe(7);
    expect(TRANSFER_READABLE_VERSIONS).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(transferFormatVersionFor([{ stages: [{ disabled: true }] }])).toBe(7);
    expect(transferFormatVersionFor([{ stages: [{ disabled: true, questions: [{ key: "q_1", prompt: "Why?", required: true }] }] }])).toBe(7);
    expect(transferFormatVersionFor([{ stages: [{ disabled: false }] }])).toBe(3);
    expect(transferFormatVersionFor([{ stages: [{}] }])).toBe(3);
    expect(transferFormatVersionFor([{ stages: [{ questions: [{ key: "q_1", prompt: "Why?", required: true }] }] }])).toBe(6);
  });

  it("round-trips a disabled phase: export is version 7 and the imported draft keeps disabled: true", async () => {
    await clearDrafts();
    const source = await publishedWithDisabledPhase("inc27_transfer_rt");
    const pkg = await exportOne(source.workflowKey);
    expect(pkg.formatVersion).toBe(7);
    expect(stagesOf(pkg)[source.disabledIndex]).toMatchObject({ key: "hold", disabled: true });
    expect(stagesOf(pkg).filter((stage) => Object.hasOwn(stage, "disabled"))).toHaveLength(1);
    const text = JSON.stringify(pkg);
    const preview = await transfer().preview(admin.principal, { packageText: text });
    expect(preview.formatVersion).toBe(7);
    expect(preview.blocking).toEqual([]);
    expect(preview.workflows[0]!.valid).toBe(true);
    const result = await transfer().applyImport(admin.principal, { packageText: text, idempotencyKey: idem(), decisions: [{ key: source.workflowKey, action: "create" }], policyMappings: [] });
    const imported = await mod.workflows.getDraft(result.results[0]!.draftPublicId!);
    const importedStages = imported.definition.stages as Record<string, unknown>[];
    expect(importedStages[source.disabledIndex]).toMatchObject({ key: "hold", disabled: true });
    expect(importedStages.filter((stage) => stage.disabled === true)).toHaveLength(1);
  });

  it("fails closed both ways: an older stamp carrying disabled is PACKAGE_INVALID at its path; an unknown newer version is PACKAGE_FORMAT_UNSUPPORTED", async () => {
    await clearDrafts();
    const source = await publishedWithDisabledPhase("inc27_transfer_fc");
    for (const stamp of [1, 2, 3, 4, 5, 6]) {
      for (const value of [true, false]) {
        const pkg = await exportOne(source.workflowKey);
        pkg.formatVersion = stamp;
        stagesOf(pkg)[source.disabledIndex]!.disabled = value;
        const error = await expectError(transfer().preview(admin.principal, { packageText: seal(pkg) }), "VALIDATION:PACKAGE_INVALID");
        expect(error.details?.issuePaths).toEqual([`workflows.0.definition.stages.${source.disabledIndex}.disabled`]);
      }
    }
    const newer = await exportOne(source.workflowKey);
    newer.formatVersion = 8;
    await expectError(transfer().preview(admin.principal, { packageText: seal(newer) }), "VALIDATION:PACKAGE_FORMAT_UNSUPPORTED");
  });

  it("files without disabled still import at versions 3 to 6", async () => {
    await clearDrafts();
    const source = await publishedWithDisabledPhase("inc27_transfer_old");
    for (const stamp of [3, 4, 5, 6]) {
      const pkg = await exportOne(source.workflowKey);
      delete stagesOf(pkg)[source.disabledIndex]!.disabled;
      pkg.formatVersion = stamp;
      const preview = await transfer().preview(admin.principal, { packageText: seal(pkg) });
      expect(preview.formatVersion).toBe(stamp);
      expect(preview.blocking).toEqual([]);
    }
  });

  it("H-27a on import: a transition into a disabled phase is an error finding and the workflow can only be skipped", async () => {
    await clearDrafts();
    const source = await publishedWithDisabledPhase("inc27_transfer_h27a");
    const pkg = await exportOne(source.workflowKey);
    const definition = definitionOf(pkg);
    definition.transitions.push({ ...definition.transitions[0], to: "on_hold" });
    const text = seal(pkg);
    const preview = await transfer().preview(admin.principal, { packageText: text });
    expect(preview.blocking).toEqual([]);
    expect(preview.workflows[0]!.valid).toBe(false);
    expect(preview.workflows[0]!.findings).toEqual(expect.arrayContaining([
      expect.objectContaining({ severity: "error", code: "STAGE_TRANSITION_TO_DISABLED", path: `definition.transitions.${definition.transitions.length - 1}.to` }),
    ]));
    const before = await counts();
    await expectError(
      transfer().applyImport(admin.principal, { packageText: text, idempotencyKey: idem(), decisions: [{ key: source.workflowKey, action: "create" }], policyMappings: [] }),
      "VALIDATION:WORKFLOW_INVALID",
    );
    expect(await counts()).toEqual(before);
  });

  it("lineage on import: a draft onto the existing workflow may not reuse a retired phase key (STAGE_KEY_RETIRED_REUSE names it)", async () => {
    await clearDrafts();
    const workflowKey = "inc27_transfer_lineage";
    const first = await mod.workflows.createDraft(admin.principal, { from: "phases", workflowKey, name: "Synthetic lineage" });
    const v1 = await mod.workflows.publishDraft(admin.principal, { draftId: first.publicId, expectedVersion: 1, makeDefault: false });
    const second = await mod.workflows.createDraft(admin.principal, { from: "copy", workflowId: v1.workflowPublicId, copyVersionId: (await mod.workflows.listVersions(v1.workflowPublicId)).versions[0]!.publicId });
    const loaded = await mod.workflows.getDraft(second.publicId);
    const stages = structuredClone(loaded.definition.stages) as Record<string, unknown>[];
    const retiredKey = stages[0]!.key as string;
    stages[0] = { ...stages[0], key: `${retiredKey.slice(0, 40)}_v2` };
    await mod.workflows.saveDraft(admin.principal, { draftId: second.publicId, expectedVersion: loaded.rowVersion, name: loaded.name, definition: { ...loaded.definition, stages } as never });
    await mod.workflows.publishDraft(admin.principal, { draftId: second.publicId, expectedVersion: loaded.rowVersion + 1, makeDefault: false });

    // The file carries the old key again (re-sealed so the digest is not what is tested).
    const pkg = await exportOne(workflowKey);
    stagesOf(pkg)[0]!.key = retiredKey;
    const text = seal(pkg);
    // Preview: blocked per action. "draft" is blocked at error level naming the key; the workflow itself stays valid,
    // so "create" stays allowed. No plain warning that apply would then contradict.
    const preview = await transfer().preview(admin.principal, { packageText: text });
    const entry = preview.workflows[0]!;
    expect(entry.existing).not.toBeNull();
    expect(entry.valid).toBe(true);
    expect(entry.blockedActions).toEqual([
      { action: "draft", severity: "error", code: "STAGE_KEY_RETIRED_REUSE", key: retiredKey, path: "definition.stages.0.key", message: expect.stringContaining(retiredKey) },
    ]);
    expect(entry.findings.map((finding) => finding.code)).not.toContain("STAGE_KEY_RETIRED_REUSE");

    // Apply agrees, action by action: every blocked action is refused with the same code and key; every other one works.
    const blocked = new Set(entry.blockedActions!.map((item) => item.action));
    const before = await counts();
    for (const action of ["draft", "create"] as const) {
      const request = { packageText: text, idempotencyKey: idem(), decisions: [{ key: workflowKey, action }], policyMappings: [] };
      if (blocked.has(action)) {
        const error = await expectError(transfer().applyImport(admin.principal, request), "VALIDATION:STAGE_KEY_RETIRED_REUSE");
        expect(error.details).toMatchObject({ key: workflowKey, stageKey: retiredKey, issuePaths: ["definition.stages.0.key"] });
        expect(error.message).toBe(entry.blockedActions![0]!.message);
        expect(await counts()).toEqual(before);
      } else {
        const created = await transfer().applyImport(admin.principal, request);
        expect(created.results[0]).toMatchObject({ action, draftPublicId: expect.any(String) });
      }
    }
    expect([...blocked]).toEqual(["draft"]);
  });

  it("preview and apply agree when nothing is retired: no blocked actions, and a draft onto the existing workflow is accepted", async () => {
    await clearDrafts();
    const source = await publishedWithDisabledPhase("inc27_transfer_noreuse");
    const text = JSON.stringify(await exportOne(source.workflowKey));
    const preview = await transfer().preview(admin.principal, { packageText: text });
    expect(preview.workflows[0]!.existing).not.toBeNull();
    expect(preview.workflows[0]!.blockedActions).toEqual([]);
    const result = await transfer().applyImport(admin.principal, { packageText: text, idempotencyKey: idem(), decisions: [{ key: source.workflowKey, action: "draft" }], policyMappings: [] });
    expect(result.results[0]).toMatchObject({ action: "draft", workflowKey: source.workflowKey, draftPublicId: expect.any(String) });
  });

  it("create-import of a disabled gated phase stays a draft and publishing still needs the acknowledgement (N-27r)", async () => {
    await clearDrafts();
    const source = await publishedWithDisabledPhase("inc27_transfer_gated", true);
    const pkg = await exportOne(source.workflowKey);
    expect(stagesOf(pkg)[source.disabledIndex]).toMatchObject({ key: "hold", disabled: true, adminTasks: ["review_submission"] });
    const before = await counts();
    const result = await transfer().applyImport(admin.principal, { packageText: JSON.stringify(pkg), idempotencyKey: idem(), decisions: [{ key: source.workflowKey, action: "create" }], policyMappings: [] });
    const draftId = result.results[0]!.draftPublicId!;
    expect(await counts()).toEqual({ ...before, drafts: before.drafts + 1 });
    const draft = await mod.workflows.getDraft(draftId);
    await expectError(
      mod.workflows.publishDraft(admin.principal, { draftId, expectedVersion: draft.rowVersion, makeDefault: false }),
      "VALIDATION:STAGE_DISABLED_GATE_UNACKNOWLEDGED",
    );
    expect(await counts()).toEqual({ ...before, drafts: before.drafts + 1 });
    const published = await mod.workflows.publishDraft(admin.principal, { draftId, expectedVersion: draft.rowVersion, makeDefault: false, acknowledgedDisabledGates: ["hold"] } as never);
    expect(published.versionNumber).toBe(1);
  });
});
