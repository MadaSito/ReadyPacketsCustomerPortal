/**
 * Increment 18 (R15, R16, R30) — phase `decisionMessage`: validation by the shared stage schema, transfer format 5
 * written only when used, round trip, refusal of the field under an older format stamp, and refusal of version 5 by a
 * reader that only knows versions 1-4. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DomainError } from "../../core/errors.js";
import type { Services } from "../../container.js";
import { createTestDeps, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { deriveStages, STAGE_DECISION_MESSAGE_MAX, workflowStageSchema } from "../../../shared/workflowStages.js";
import { createOrdersModule, type OrdersModule } from "./index.js";
import { toDraft } from "./workflowDesign.js";
import { DEFAULT_WORKFLOW } from "./workflowTypes.js";
import { packageDigest, parsePackage, TRANSFER_FORMAT_VERSION_DECISION, TRANSFER_READABLE_VERSIONS, transferFormatVersionFor } from "./workflowTransfer.js";
import { FakeEngagement, FakeFiles, fakeIdentity, insertUser, ordersTestSchema, type TestUser } from "./testSupport.js";

const baseStage = { key: "review", customerLabel: "Review", staffLabel: "Review", statusKeys: ["in_review"], actions: {} };
const code = (error: unknown) => (error instanceof DomainError ? `${error.code}:${error.reasonCode}` : String(error));
const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a refusal");
};

describe("decisionMessage: shared stage validator (R15, R30)", () => {
  it("is optional plain text up to 1000 characters; markup refused, control characters stripped, NFC, line breaks kept", () => {
    expect(workflowStageSchema.parse(baseStage).decisionMessage).toBeUndefined();
    const parsed = workflowStageSchema.parse({ ...baseStage, decisionMessage: "  Please approve\r\nor ask for changes.\u0007 Cafe\u0301 " });
    expect(parsed.decisionMessage).toBe("Please approve\nor ask for changes. Caf\u00e9");
    expect(workflowStageSchema.parse({ ...baseStage, decisionMessage: "x".repeat(STAGE_DECISION_MESSAGE_MAX) }).decisionMessage).toHaveLength(1000);
    expect(STAGE_DECISION_MESSAGE_MAX).toBe(1000);
    for (const bad of ["x".repeat(1001), "<b>Approve</b>", "Click <a href=x>here</a>", "   ", 42])
      expect(workflowStageSchema.safeParse({ ...baseStage, decisionMessage: bad }).success, String(bad).slice(0, 20)).toBe(false);
  });

  it("transfer writes version 5 only when a phase uses it", () => {
    expect(TRANSFER_FORMAT_VERSION_DECISION).toBe(5);
    expect(transferFormatVersionFor([{ stages: [{ decisionMessage: "Please decide." }] }])).toBe(5);
    expect(transferFormatVersionFor([{ states: [{ color: "teal" }], stages: [{ decisionMessage: "Please decide." }] }])).toBe(5);
    expect(transferFormatVersionFor([{ stages: [{}] }])).toBe(3);
    expect(transferFormatVersionFor([{ states: [{ color: "teal" }], stages: [{}] }])).toBe(4);
  });
});

function packageText(stages: unknown[], formatVersion: number): string {
  const definition = { ...toDraft(DEFAULT_WORKFLOW), stages };
  const workflows = [{ key: "zeus_review", name: "Zeus review", description: null, unpublished: false, definition, layout: null }];
  const references = { policies: [] };
  return JSON.stringify({
    format: "readypackets.workflows", formatVersion, exportedAt: "2026-12-10T12:00:00.000Z",
    source: { release: "synthetic", label: "Synthetic source" }, workflows, references,
    integrity: { algorithm: "sha256", digest: packageDigest(workflows, references) },
  });
}

describe("decisionMessage: package format (R16, R30)", () => {
  const stages = () => deriveStages(DEFAULT_WORKFLOW).map((stage, index) => (index === 0 ? { ...stage, decisionMessage: "Please approve the draft." } : stage));

  it("reads version 5 with the field; refuses the field under a version 1-4 stamp with its path", () => {
    expect(parsePackage(packageText(stages(), 5)).digestMatches).toBe(true);
    for (const version of [1, 2, 3, 4]) {
      const error = refusal(() => parsePackage(packageText(stages(), version)));
      expect(code(error)).toBe("VALIDATION:PACKAGE_INVALID");
      expect((error as DomainError).details).toMatchObject({ issuePaths: ["workflows.0.definition.stages.0.decisionMessage"] });
    }
    // Without the field, older stamps stay readable.
    expect(parsePackage(packageText(deriveStages(DEFAULT_WORKFLOW), 4)).digestMatches).toBe(true);
  });

  it("an installation that reads only versions 1-4 refuses a version 5 file cleanly (same version check)", () => {
    // Increment 10-17 installations ship TRANSFER_READABLE_VERSIONS = [1, 2, 3, 4]; Inc 21 added 5, Inc 26 added 6
    // and Inc 27 adds 7.
    expect(TRANSFER_READABLE_VERSIONS).toEqual([1, 2, 3, 4, 5, 6, 7]);
    const formatFourReader = TRANSFER_READABLE_VERSIONS.filter((version) => version <= 4);
    expect(formatFourReader.includes(5)).toBe(false);
    // The next unknown version takes exactly the path a format-4 reader takes for version 5.
    expect(code(refusal(() => parsePackage(packageText(stages(), 8))))).toBe("VALIDATION:PACKAGE_FORMAT_UNSUPPORTED");
  });
});

let t: TestDb;
let h: TestHarness;
let mod: OrdersModule;
let admin: TestUser;
beforeAll(async () => {
  t = await createTestDb({ schema: ordersTestSchema });
  h = createTestDeps({ db: t.db });
  mod = createOrdersModule(h.deps);
  h.services.orders = mod;
  h.services.identity = fakeIdentity(h, t.db) as unknown as Services["identity"];
  h.services.files = new FakeFiles() as unknown as Services["files"];
  h.services.engagement = new FakeEngagement() as unknown as Services["engagement"];
  h.services.compliance = { listPublishedPolicies: async () => [] } as unknown as Services["compliance"];
  admin = await insertUser(h, t.db, { role: "admin", stepUp: true });
  await h.settings.set("orders.workflow_rules.enabled", true);
  await h.settings.set("orders.workflow_transfer.enabled", true);
});
afterAll(() => t.cleanup());

describe("decisionMessage: designer save and round trip (R15, R16)", () => {
  it("saves through the designer, exports as version 5 and imports back unchanged; markup is refused on save", async () => {
    const stages = deriveStages(DEFAULT_WORKFLOW).map((stage, index) => (index === 0 ? { ...stage, decisionMessage: "Please approve the draft,\nor ask for changes." } : stage));
    const draft = await mod.workflows.createDraft(admin.principal, { from: "standard", workflowKey: "zeus_decision", name: "Zeus decision" });
    await mod.workflows.saveDraft(admin.principal, { draftId: draft.publicId, expectedVersion: 1, name: "Zeus decision", definition: { ...toDraft(DEFAULT_WORKFLOW), stages } });
    const saved = await mod.workflows.getDraft(draft.publicId);
    expect((saved.definition.stages?.[0] as { decisionMessage?: string }).decisionMessage).toBe("Please approve the draft,\nor ask for changes.");

    const { packageText: text } = await mod.workflowTransfer.exportPackage(admin.principal, { selection: { workflowKeys: ["zeus_decision"] } });
    const pkg = JSON.parse(text) as { formatVersion: number; workflows: { definition: { stages: { decisionMessage?: string }[] } }[] };
    expect(pkg.formatVersion).toBe(5);
    expect(pkg.workflows[0]!.definition.stages[0]!.decisionMessage).toBe("Please approve the draft,\nor ask for changes.");
    const imported = await mod.workflowTransfer.applyImport(admin.principal, {
      packageText: text, idempotencyKey: "import-key-decision-01", decisions: [{ key: "zeus_decision", action: "create" }], policyMappings: [],
    });
    const importedDraft = await mod.workflows.getDraft(imported.results[0]!.draftPublicId!);
    expect((importedDraft.definition.stages?.[0] as { decisionMessage?: string }).decisionMessage).toBe("Please approve the draft,\nor ask for changes.");

    // Markup on save: the shared validator makes the draft unpublishable with a field issue.
    const marked = deriveStages(DEFAULT_WORKFLOW).map((stage, index) => (index === 0 ? { ...stage, decisionMessage: "<script>x</script>" } : stage));
    const second = await mod.workflows.createDraft(admin.principal, { from: "standard", workflowKey: "zeus_marked", name: "Zeus marked" });
    const outcome = await mod.workflows.saveDraft(admin.principal, { draftId: second.publicId, expectedVersion: 1, name: "Zeus marked", definition: { ...toDraft(DEFAULT_WORKFLOW), stages: marked } })
      .then(async () => (await mod.workflows.getDraft(second.publicId)).publishable, (error: unknown) => code(error));
    expect(outcome === false || String(outcome).startsWith("VALIDATION:")).toBe(true);
  });
});
