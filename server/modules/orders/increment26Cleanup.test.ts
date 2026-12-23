import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  MAX_STAGE_TEMPLATE_QUESTIONS,
  normalizeStageQuestionPrompt,
  STAGE_QUESTION_PROMPT_MAX,
  stageQuestionTemplateSchema,
  type WorkflowStage,
} from "../../../shared/workflowStages.js";
import { createTestDeps } from "../../../tests/helpers/fakes.js";
import { createTestDb } from "../../../tests/helpers/testDb.js";
import { DomainError } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { SessionPrincipal } from "../../core/types.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { createOrdersModule } from "./index.js";
import { normalizeQuestionText } from "./questions.js";
import { ordersRouter } from "./router.js";
import { orderGrants, orderPhaseLocks, orders, orderStageProgress, orderStatusCatalog, orderWorkflowDrafts, orderWorkflows, orderWorkflowVersions } from "./schema.js";
import { STANDARD_V3_DEFINITION } from "./stageModel.js";
import { fakeIdentity, insertUser, ordersTestSchema } from "./testSupport.js";
import { toDraft, validateDraft } from "./workflowDesign.js";
import {
  packageDigest,
  parsePackage,
  TRANSFER_FORMAT,
  TRANSFER_FORMAT_VERSION_CLEANUP,
  TRANSFER_FORMAT_VERSION_DECISION,
  TRANSFER_READABLE_VERSIONS,
  transferFormatVersionFor,
  workflowFindings,
} from "./workflowTransfer.js";
import { DEFAULT_WORKFLOW, workflowDefinitionSchema } from "./workflowTypes.js";

async function setupOrders() {
  const t = await createTestDb({ schema: ordersTestSchema });
  const h = createTestDeps({ db: t.db });
  const admin = await insertUser(h, t.db, { role: "admin", stepUp: true });
  const staff = await insertUser(h, t.db, { role: "staff" });
  const customer = await insertUser(h, t.db, { role: "customer" });
  const grantee = await insertUser(h, t.db, { role: "customer" });
  h.services.identity = fakeIdentity(h, t.db) as never;
  const mod = createOrdersModule(h.deps);
  h.services.orders = mod;
  await mod.statusCatalog.ensureSeeded();
  await mod.workflows.list();
  const makeCaller = createCallerFactory(ordersRouter);
  const call = (principal: SessionPrincipal) =>
    makeCaller({
      req: { headers: {}, ip: "127.0.0.1" } as never,
      res: {} as never,
      requestContext: newRequestContext("test"),
      principal,
      session: principal,
      services: h.services,
      db: t.db,
      logger: h.deps.logger,
      audit: h.deps.audit,
      clock: h.deps.clock,
    } as never);
  return { t, h, mod, call, admin, staff, customer, grantee };
}

describe("increment 26 (S2 / W3): drafts.create with copyDraftId", () => {
  it("clones an open draft into a new unpublished non-default draft and carries source_draft_public_id without prompt text", async () => {
    const { t, h, mod, call, admin } = await setupOrders();
    try {
      const source = await call(admin.principal).admin.workflows.drafts.create({
        from: "phases",
        workflowKey: "source_draft_wf",
        name: "Source Draft Workflow",
      });
      const loaded = await mod.workflows.getDraft(source.publicId);
      const stages = structuredClone(loaded.definition.stages ?? []) as Record<string, unknown>[];
      stages[0] = {
        ...stages[0],
        actions: { ...(stages[0]!.actions as Record<string, unknown>), answerQuestions: true },
        folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio", createDocuments: false, createAudio: true },
        questions: [{ key: "q_birth_year", prompt: "Sensitive prompt text never audited", required: true }],
      };
      await call(admin.principal).admin.workflows.drafts.save({
        draftId: source.publicId,
        expectedVersion: 1,
        name: "Source Draft Workflow",
        definition: { ...loaded.definition, stages },
        layout: { nodes: [{ key: loaded.definition.states[0]!.key, x: 120, y: 240 }] },
      });

      const cloned = await call(admin.principal).admin.workflows.drafts.create({
        from: "copy",
        copyDraftId: source.publicId,
        workflowKey: "cloned_draft_wf",
        name: "Source Draft Workflow (copy)",
      });
      expect(cloned.publicId).not.toBe(source.publicId);

      const clonedDraft = await mod.workflows.getDraft(cloned.publicId);
      expect(clonedDraft.workflowPublicId).toBeNull();
      expect(clonedDraft.workflowKey).toBe("cloned_draft_wf");
      expect(clonedDraft.layout).toEqual({ nodes: [{ key: loaded.definition.states[0]!.key, x: 120, y: 240 }] });
      expect((clonedDraft.definition.stages?.[0] as Record<string, unknown>)?.questions).toEqual([
        { key: "q_birth_year", prompt: "Sensitive prompt text never audited", required: true },
      ]);
      expect((clonedDraft.definition.stages?.[0] as Record<string, unknown>)?.folders).toEqual({
        documents: "{phase_key}/Docs",
        audio: "{phase_key}/Audio",
        createDocuments: false,
      });

      // Audit event carries source_draft_public_id and zero prompt/definition content.
      const cloneAudit = [...h.audit.events]
        .reverse()
        .find((e) => e.eventName === "workflow.draft.changed" && e.resource?.publicId === cloned.publicId);
      expect(cloneAudit?.attributes).toMatchObject({
        source: "copy",
        existing_workflow: false,
        source_draft_public_id: source.publicId,
      });
      expect(JSON.stringify(cloneAudit)).not.toContain("Sensitive prompt text");

      // Duplicate workflowKey refused with WORKFLOW_KEY_TAKEN.
      await expect(
        call(admin.principal).admin.workflows.drafts.create({
          from: "copy",
          copyDraftId: source.publicId,
          workflowKey: "cloned_draft_wf",
          name: "Duplicate",
        }),
      ).rejects.toMatchObject({ cause: { code: "CONFLICT", reasonCode: "WORKFLOW_KEY_TAKEN" } });

      // Missing both sources refused with COPY_VERSION_REQUIRED.
      await expect(
        call(admin.principal).admin.workflows.drafts.create({
          from: "copy",
          workflowKey: "missing_source_wf",
          name: "Missing source",
        }),
      ).rejects.toMatchObject({ cause: { code: "VALIDATION", reasonCode: "COPY_VERSION_REQUIRED" } });

      // Both copyVersionId and copyDraftId refused with COPY_SOURCE_CONFLICT.
      await expect(
        call(admin.principal).admin.workflows.drafts.create({
          from: "copy",
          copyVersionId: ulid(Date.now()),
          copyDraftId: source.publicId,
          workflowKey: "ambiguous_wf",
          name: "Ambiguous",
        }),
      ).rejects.toMatchObject({ cause: { code: "VALIDATION", reasonCode: "COPY_SOURCE_CONFLICT" } });

      // Unknown copyDraftId refused with WORKFLOW_DRAFT_NOT_FOUND.
      await expect(
        call(admin.principal).admin.workflows.drafts.create({
          from: "copy",
          copyDraftId: ulid(Date.now()),
          workflowKey: "unknown_draft_wf",
          name: "Unknown draft",
        }),
      ).rejects.toMatchObject({ cause: { code: "NOT_FOUND", reasonCode: "WORKFLOW_DRAFT_NOT_FOUND" } });
    } finally {
      await t.cleanup();
    }
  });
});

describe("increment 26 (S3 / W4): phase question validation and transfer v6", () => {
  function stageWithQuestions(questions: unknown[], answerQuestions = true) {
    const base = structuredClone(STANDARD_V3_DEFINITION);
    const stages = (base.stages ?? []).map((s, idx) =>
      idx === 0 ? { ...s, actions: { ...s.actions, answerQuestions }, questions } : s,
    );
    return { ...base, stages };
  }

  it("validates phase questions (limit 20, unique keys, plain text, no markup/bidi/controls, answerQuestions required)", () => {
    const twenty = Array.from({ length: MAX_STAGE_TEMPLATE_QUESTIONS }, (_, i) => ({
      key: `q_${i + 1}`,
      prompt: `Question ${i + 1}`,
      required: i % 2 === 0,
    }));
    expect(validateDraft(stageWithQuestions(twenty)).filter((i) => i.severity === "error")).toEqual([]);

    // 21 questions rejected.
    const twentyOne = [...twenty, { key: "q_21", prompt: "One too many", required: false }];
    expect(validateDraft(stageWithQuestions(twentyOne)).some((i) => i.severity === "error")).toBe(true);

    // Duplicate key rejected with STAGE_QUESTION_KEY_DUPLICATE.
    const dup = validateDraft(
      stageWithQuestions([
        { key: "q_dup", prompt: "First", required: false },
        { key: "q_dup", prompt: "Second", required: true },
      ]),
    );
    expect(dup.some((i) => i.code === "STAGE_QUESTION_KEY_DUPLICATE")).toBe(true);

    // answerQuestions === false with questions rejected with STAGE_QUESTIONS_ACTION_OFF.
    const actionOff = validateDraft(stageWithQuestions([{ key: "q_1", prompt: "Need info", required: true }], false));
    expect(actionOff.some((i) => i.code === "STAGE_QUESTIONS_ACTION_OFF")).toBe(true);

    // Control char, >2000 chars, and whitespace-only rejected in both validateDraft and normalizeQuestionText.
    for (const badPrompt of [
      "Control \u0007 bell",
      "a".repeat(STAGE_QUESTION_PROMPT_MAX + 1),
      "   ",
    ]) {
      const res = validateDraft(stageWithQuestions([{ key: "q_bad", prompt: badPrompt, required: false }]));
      expect(res.some((i) => i.severity === "error"), badPrompt.slice(0, 30)).toBe(true);
      expect(() => normalizeQuestionText(badPrompt, "prompt")).toThrow(DomainError);
    }
    // L-26i: bidi override characters are rejected on template prompts (validateDraft), without changing main's normalizeQuestionText.
    const bidiRes = validateDraft(stageWithQuestions([{ key: "q_bidi", prompt: "Safe text \u202e reversed", required: false }]));
    expect(bidiRes.some((i) => i.severity === "error")).toBe(true);

    // N-26n: required defaults to false.
    const parsedTemplate = stageQuestionTemplateSchema.parse({ key: "q_default", prompt: "Optional by default" });
    expect(parsedTemplate.required).toBe(false);

    // L-26g: empty questions: [] is normalized to absent on schema parse.
    const parsedEmpty = workflowDefinitionSchema.parse(stageWithQuestions([]));
    expect(parsedEmpty.stages?.[0]?.questions).toBeUndefined();

    // Legacy definition without questions or folder switches parses and re-serializes byte-identically.
    const parsedLegacy = workflowDefinitionSchema.parse(STANDARD_V3_DEFINITION);
    expect(parsedLegacy.stages?.[0]?.questions).toBeUndefined();
    expect("createDocuments" in (parsedLegacy.stages?.[0]?.folders ?? {})).toBe(false);
    expect("createAudio" in (parsedLegacy.stages?.[0]?.folders ?? {})).toBe(false);
  });

  it("bumps workflow transfer format conditionally to v6 and rejects v6 fields in older version stamps (N-26q)", () => {
    expect(TRANSFER_FORMAT_VERSION_CLEANUP).toBe(6);
    expect(TRANSFER_READABLE_VERSIONS).toContain(6);

    expect(transferFormatVersionFor([{ stages: [{}] }])).toBe(3);
    expect(transferFormatVersionFor([{ stages: [{ questions: [] }] }])).toBe(3);
    expect(transferFormatVersionFor([{ stages: [{ decisionMessage: "Choose." }] }])).toBe(TRANSFER_FORMAT_VERSION_DECISION);
    expect(transferFormatVersionFor([{ stages: [{ questions: [{ key: "q_1", prompt: "Why?", required: true }] }] }])).toBe(6);
    expect(transferFormatVersionFor([{ stages: [{ folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio", createDocuments: false } }] }])).toBe(6);
    expect(transferFormatVersionFor([{ stages: [{ folders: { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio", createAudio: false } }] }])).toBe(6);

    // Build a valid v6 package and parse it cleanly.
    const def = stageWithQuestions([{ key: "q_1", prompt: "Confirm address", required: true }]);
    const workflows = [{ key: "v6_wf", name: "V6 Workflow", description: null, unpublished: false, definition: def, layout: null }];
    const references = { policies: [] };
    const digest = packageDigest(workflows, references);
    const v6Text = JSON.stringify({
      format: TRANSFER_FORMAT,
      formatVersion: 6,
      exportedAt: "2026-12-22T12:00:00.000Z",
      source: { release: "test", label: "Test" },
      workflows,
      references,
      integrity: { algorithm: "sha256", digest },
    });
    const parsedV6 = parsePackage(v6Text);
    expect(parsedV6.digestMatches).toBe(true);
    expect(parsedV6.pkg.formatVersion).toBe(6);

    // Hand-edited v5 package carrying v6 `questions` is rejected with VALIDATION:PACKAGE_INVALID and exact issuePaths.
    const forgedV5 = JSON.stringify({
      format: TRANSFER_FORMAT,
      formatVersion: 5,
      exportedAt: "2026-12-22T12:00:00.000Z",
      source: { release: "test", label: "Test" },
      workflows,
      references,
      integrity: { algorithm: "sha256", digest },
    });
    let caught: unknown;
    try {
      parsePackage(forgedV5);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DomainError);
    expect((caught as DomainError).code).toBe("VALIDATION");
    expect((caught as DomainError).reasonCode).toBe("PACKAGE_INVALID");
    expect((caught as DomainError).details?.issuePaths).toEqual(["workflows.0.definition.stages.0.questions"]);
  });
});

describe("increment 26 (S4 / C1): single shared canUploadDocument predicate parity", () => {
  it("matches resolveStageForUpload across format 3 and derived format 1/2 states", async () => {
    const { t, mod, call, admin, staff, customer, grantee } = await setupOrders();
    try {
      // Publish a format-3 workflow where phase 1 allows document upload and phase 2 disables it.
      const v3Draft = await call(admin.principal).admin.workflows.drafts.create({
        from: "phases",
        workflowKey: "parity_v3",
        name: "Parity V3",
      });
      const loadedV3 = await mod.workflows.getDraft(v3Draft.publicId);
      const stages = structuredClone(loadedV3.definition.stages ?? []) as Record<string, unknown>[];
      stages[0] = { ...stages[0], actions: { ...(stages[0]!.actions as Record<string, unknown>), uploadDocuments: true } };
      stages[1] = { ...stages[1], actions: { ...(stages[1]!.actions as Record<string, unknown>), uploadDocuments: false } };
      await call(admin.principal).admin.workflows.drafts.save({
        draftId: v3Draft.publicId,
        expectedVersion: 1,
        name: "Parity V3",
        definition: { ...loadedV3.definition, stages },
      });
      const v3Published = await mod.workflows.publishDraft(admin.principal, {
        draftId: v3Draft.publicId,
        expectedVersion: 2,
        makeDefault: false,
      });
      const [v3Wf] = await t.db
        .select()
        .from(orderWorkflows)
        .where(eq(orderWorkflows.publicId, v3Published.workflowPublicId))
        .limit(1);
      const [v3Ver] = await t.db
        .select()
        .from(orderWorkflowVersions)
        .where(eq(orderWorkflowVersions.workflowId, v3Wf!.id))
        .limit(1);

      const v3OrderId = ulid(Date.now());
      const [v3Inserted] = await t.db
        .insert(orders)
        .values({
          publicId: v3OrderId,
          reference: v3OrderId,
          projectName: "Parity V3 Order",
          ownerUserId: customer.id,
          workflowVersionId: v3Ver!.id,
          statusKey: (stages[0]!.statusKeys as string[])[0]!,
          subtotalMinor: 100,
          totalMinor: 100,
          currency: "USD",
        })
        .$returningId();
      await t.db.insert(orderGrants).values({
        publicId: ulid(Date.now()),
        orderId: v3Inserted!.id,
        inviteeEmailIndex: "grantee-idx",
        inviteeEmailEnc: "grantee-enc",
        granteeUserId: grantee.id,
        role: "viewer",
        status: "active",
        grantedByUserId: admin.id,
      });

      async function assertParity(orderPublicId: string, actor: SessionPrincipal, stageKey: string, expected: boolean) {
        const ws = await call(actor).stages.workspace({ orderId: orderPublicId });
        const stage = ws.stages.find((s) => s.key === stageKey)!;
        expect(stage.canUploadDocument).toBe(expected);
        if (actor.role === "customer") {
          const admitted = await t.db
            .transaction((tx) => mod.stages.resolveStageForUpload({ orderPublicId, stageKey, intent: "document", actor }, tx))
            .then(() => true, () => false);
          expect(admitted).toBe(expected);
        }
      }

      const stage0Key = stages[0]!.key as string;
      const stage1Key = stages[1]!.key as string;

      // 1. Open current phase, uploadDocuments=true -> owner true, staff false, read-only grantee false, future phase false.
      await assertParity(v3OrderId, customer.principal, stage0Key, true);
      await assertParity(v3OrderId, staff.principal, stage0Key, false);
      await assertParity(v3OrderId, grantee.principal, stage0Key, false);
      await assertParity(v3OrderId, customer.principal, stage1Key, false);

      // 2. Phase locked -> false.
      await t.db.insert(orderPhaseLocks).values({
        orderId: v3Inserted!.id,
        workflowVersionId: v3Ver!.id,
        phaseKey: stage0Key,
        state: "locked",
        lockedAt: new Date(),
        lockedFromStatus: (stages[0]!.statusKeys as string[])[0]!,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await assertParity(v3OrderId, customer.principal, stage0Key, false);

      // Unlock phase, mark reopened -> true again.
      await t.db.delete(orderPhaseLocks).where(eq(orderPhaseLocks.orderId, v3Inserted!.id));
      await t.db.insert(orderStageProgress).values({
        orderId: v3Inserted!.id,
        workflowVersionId: v3Ver!.id,
        stageKey: stage0Key,
        state: "reopened",
        openedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await assertParity(v3OrderId, customer.principal, stage0Key, true);

      // 3. Order-level lock -> false.
      await t.db.update(orders).set({ lockState: "legal_hold" }).where(eq(orders.id, v3Inserted!.id));
      await assertParity(v3OrderId, customer.principal, stage0Key, false);
      await t.db.update(orders).set({ lockState: "none" }).where(eq(orders.id, v3Inserted!.id));

      // 4. Advance to phase 2 (uploadDocuments=false) -> false; phase 1 now completed -> false.
      await t.db.update(orders).set({ statusKey: (stages[1]!.statusKeys as string[])[0]! }).where(eq(orders.id, v3Inserted!.id));
      await assertParity(v3OrderId, customer.principal, stage1Key, false);
      await assertParity(v3OrderId, customer.principal, stage0Key, false);

      // 5. Canceled status -> false.
      const cancelState = loadedV3.definition.states.find((s) => s.key === "canceled" || s.key === "cancelled");
      if (cancelState) {
        await t.db.update(orders).set({ statusKey: cancelState.key }).where(eq(orders.id, v3Inserted!.id));
        await assertParity(v3OrderId, customer.principal, stage0Key, false);
      }

      // 6. Derived format 1/2 workflow parity.
      const legacyDraft = await call(admin.principal).admin.workflows.drafts.create({
        from: "standard",
        workflowKey: "parity_legacy",
        name: "Parity Legacy",
      });
      const loadedLegacy = await mod.workflows.getDraft(legacyDraft.publicId);
      const legacyPublished = await mod.workflows.publishDraft(admin.principal, {
        draftId: legacyDraft.publicId,
        expectedVersion: 1,
        makeDefault: false,
      });
      const [legacyWf] = await t.db
        .select()
        .from(orderWorkflows)
        .where(eq(orderWorkflows.publicId, legacyPublished.workflowPublicId))
        .limit(1);
      const [legacyVer] = await t.db
        .select()
        .from(orderWorkflowVersions)
        .where(eq(orderWorkflowVersions.workflowId, legacyWf!.id))
        .limit(1);
      const legacyOrderId = ulid(Date.now());
      const [legacyInserted] = await t.db
        .insert(orders)
        .values({
          publicId: legacyOrderId,
          reference: legacyOrderId,
          projectName: "Parity Legacy Order",
          ownerUserId: customer.id,
          workflowVersionId: legacyVer!.id,
          statusKey: loadedLegacy.definition.states[0]!.key,
          subtotalMinor: 100,
          totalMinor: 100,
          currency: "USD",
        })
        .$returningId();
      const legacyWs = await call(customer.principal).stages.workspace({ orderId: legacyOrderId });
      expect(legacyWs.derived).toBe(true);
      const currentLegacyKey = legacyWs.currentStageKey!;
      await assertParity(legacyOrderId, customer.principal, currentLegacyKey, true);
      await assertParity(legacyOrderId, staff.principal, currentLegacyKey, false);

      // N-26p regression: contributor grantee is permitted to upload on both format 3 and derived format 1/2
      // (identical to main's policy.ts:210-215), while viewer grantee is refused.
      await t.db.insert(orderGrants).values({
        publicId: ulid(Date.now()),
        orderId: legacyInserted!.id,
        inviteeEmailIndex: "grantee-legacy-idx",
        inviteeEmailEnc: "grantee-legacy-enc",
        granteeUserId: grantee.id,
        role: "contributor",
        status: "active",
        grantedByUserId: customer.id,
      });
      await assertParity(legacyOrderId, grantee.principal, currentLegacyKey, true);
      await t.db
        .update(orderGrants)
        .set({ role: "viewer" })
        .where(eq(orderGrants.orderId, legacyInserted!.id));
      await assertParity(legacyOrderId, grantee.principal, currentLegacyKey, false);

      await t.db.update(orders).set({ lockState: "legal_hold" }).where(eq(orders.id, legacyInserted!.id));
      await assertParity(legacyOrderId, customer.principal, currentLegacyKey, false);
    } finally {
      await t.cleanup();
    }
  });

  it("L-26g, L-26h, N-26l, N-26m: normalizes empty questions & defaults on save/clone/export/import, counts removed gates by key, and aligns reason codes", async () => {
    const { t, h, mod, call, admin } = await setupOrders();
    try {
      // N-26m: aligned reason codes.
      await expect(
        call(admin.principal).admin.workflows.drafts.create({
          from: "standard",
          workflowKey: "bad_non_copy",
          name: "Bad Non Copy",
          copyDraftId: ulid(Date.now()),
        }),
      ).rejects.toMatchObject({ cause: { code: "VALIDATION", reasonCode: "COPY_SOURCE_CONFLICT" } });

      // Create a phases draft, inject createDocuments: true + questions: [] directly into stored DB JSON (L-26h).
      const src = await call(admin.principal).admin.workflows.drafts.create({
        from: "phases",
        workflowKey: "dirty_src",
        name: "Dirty Src",
      });
      const loaded = await mod.workflows.getDraft(src.publicId);
      const dirtyDef = structuredClone(loaded.definition) as Record<string, unknown>;
      const dirtyStages = (dirtyDef.stages as Record<string, unknown>[]).map((s, idx) =>
        idx === 0
          ? {
              ...s,
              questions: [],
              folders: { ...(s.folders as Record<string, unknown>), createDocuments: true, createAudio: true },
            }
          : s,
      );
      dirtyDef.stages = dirtyStages;
      dirtyDef.acceptanceGates = [
        { key: "gate_a", point: "order_start", policyPublicId: ulid(Date.now()), signatureMode: "checkbox", askAgainOnNewVersion: false },
        { key: "gate_b", point: "order_start", policyPublicId: ulid(Date.now()), signatureMode: "checkbox", askAgainOnNewVersion: false },
      ];
      await t.db
        .update(orderWorkflowDrafts)
        .set({ definition: dirtyDef as typeof loaded.definition })
        .where(eq(orderWorkflowDrafts.publicId, src.publicId));

      // L-26h: cloning via copyDraftId parses and strips createDocuments: true, createAudio: true, and questions: [].
      const cloned = await call(admin.principal).admin.workflows.drafts.create({
        from: "copy",
        copyDraftId: src.publicId,
        workflowKey: "clean_clone",
        name: "Clean Clone",
      });
      const clonedLoaded = await mod.workflows.getDraft(cloned.publicId);
      const clonedStage0 = (clonedLoaded.definition.stages?.[0] ?? {}) as Record<string, unknown>;
      expect("questions" in clonedStage0).toBe(false);
      expect("createDocuments" in ((clonedStage0.folders ?? {}) as Record<string, unknown>)).toBe(false);
      expect("createAudio" in ((clonedStage0.folders ?? {}) as Record<string, unknown>)).toBe(false);

      // L-26g: export + re-import round-trip of the dirty stored draft never produces a v5 file with `questions: []`.
      const exported = await mod.workflowTransfer.exportPackage(admin.principal, { selection: { workflowKeys: ["dirty_src"] } });
      const parsedExport = parsePackage(exported.packageText);
      expect(parsedExport.digestMatches).toBe(true);
      const exportedStage0 = ((parsedExport.pkg.workflows[0]?.definition.stages?.[0] ?? {}) as Record<string, unknown>);
      expect("questions" in exportedStage0).toBe(false);

      // N-26l: remove two gates and add two different gates in one save -> acceptance_gates_removed = 2.
      const beforeAuditLen = h.audit.events.length;
      const nextDef = structuredClone(clonedLoaded.definition) as Record<string, unknown>;
      nextDef.acceptanceGates = [
        { key: "gate_c", point: "order_start", policyPublicId: ulid(Date.now()), signatureMode: "checkbox", askAgainOnNewVersion: false },
        { key: "gate_d", point: "order_start", policyPublicId: ulid(Date.now()), signatureMode: "checkbox", askAgainOnNewVersion: false },
      ];
      await call(admin.principal).admin.workflows.drafts.save({
        draftId: cloned.publicId,
        expectedVersion: 1,
        name: "Clean Clone",
        definition: nextDef,
      });
      const saveAudit = h.audit.events.slice(beforeAuditLen).find((e) => e.eventName === "workflow.draft.changed" && e.action === "update");
      expect(saveAudit?.safeCounts?.acceptance_gates_removed).toBe(2);
    } finally {
      await t.cleanup();
    }
  });

  it("D1: blocks validateDraft and publishDraft when the starting status is in the cancelled or done category (built-in or custom catalogue)", async () => {
    const { t, mod, call, admin } = await setupOrders();
    try {
      const created = await call(admin.principal).admin.workflows.drafts.create({
        from: "phases",
        workflowKey: "d1_cancel_start",
        name: "D1 Cancel Start",
      });
      const loaded = await mod.workflows.getDraft(created.publicId);
      const cancelDef = structuredClone(loaded.definition);
      const cancelState = cancelDef.states.find((s) => s.key.includes("cancel"));
      const oldInitial = cancelDef.states.find((s) => s.kind === "initial");
      expect(cancelState).toBeDefined();
      expect(oldInitial).toBeDefined();
      // Promote cancelled status to initial and demote old initial to active.
      oldInitial!.kind = "active";
      cancelState!.kind = "initial";
      cancelDef.transitions.push({
        from: cancelState!.key,
        to: oldInitial!.key,
        allowedBy: ["staff"],
        notifyCustomer: false,
        requiresNote: false,
      });

      const cancelIssues = validateDraft(cancelDef);
      expect(cancelIssues.some((i) => i.severity === "error" && i.code === "INITIAL_CANCELED")).toBe(true);

      await call(admin.principal).admin.workflows.drafts.save({
        draftId: created.publicId,
        expectedVersion: 1,
        name: "D1 Cancel Start",
        definition: cancelDef,
      });
      await expect(
        call(admin.principal).admin.workflows.drafts.publish({
          draftId: created.publicId,
          expectedVersion: 2,
          makeDefault: false,
        }),
      ).rejects.toMatchObject({ cause: { code: "VALIDATION" } });

      // Built-in `done` category status (`completed`) as start status -> INITIAL_TERMINAL.
      const doneDef = structuredClone(loaded.definition);
      const doneState = doneDef.states.find((s) => s.key === "completed");
      const doneOldInit = doneDef.states.find((s) => s.kind === "initial");
      expect(doneState).toBeDefined();
      doneOldInit!.kind = "active";
      doneState!.kind = "initial";
      doneDef.transitions.push({
        from: doneState!.key,
        to: doneOldInit!.key,
        allowedBy: ["staff"],
        notifyCustomer: false,
        requiresNote: false,
      });
      const doneIssues = validateDraft(doneDef);
      expect(doneIssues.some((i) => i.severity === "error" && i.code === "INITIAL_TERMINAL")).toBe(true);

      // Custom admin-created catalogue status with `category: "done"` -> refused via live catalogue lookup in validate & publishDraft.
      await t.db.insert(orderStatusCatalog).values({
        publicId: ulid(Date.now()),
        key: "archived_final",
        staffLabel: "Archived Final",
        customerLabel: "Archived",
        category: "done",
        tone: "success",
        color: null,
        attention: "none",
        position: 99,
        retired: false,
        retiredAt: null,
      });
      const customDoneDef = structuredClone(loaded.definition);
      const customInit = customDoneDef.states.find((s) => s.kind === "initial")!;
      const oldInitKey = customInit.key;
      customInit.key = "archived_final";
      customInit.label = "Archived Final";
      customInit.customerLabel = "Archived";
      for (const tr of customDoneDef.transitions) {
        if (tr.from === oldInitKey) tr.from = "archived_final";
        if (tr.to === oldInitKey) tr.to = "archived_final";
      }
      for (const st of (customDoneDef.stages ?? []) as WorkflowStage[]) {
        st.statusKeys = st.statusKeys.map((k) => (k === oldInitKey ? "archived_final" : k));
      }
      const validatedCustom = await mod.workflows.validate(customDoneDef);
      expect(validatedCustom.publishable).toBe(false);
      expect(validatedCustom.issues.some((i) => i.severity === "error" && i.code === "INITIAL_TERMINAL")).toBe(true);

      await call(admin.principal).admin.workflows.drafts.save({
        draftId: created.publicId,
        expectedVersion: 2,
        name: "D1 Custom Done Start",
        definition: customDoneDef,
      });
      await expect(
        call(admin.principal).admin.workflows.drafts.publish({
          draftId: created.publicId,
          expectedVersion: 3,
          makeDefault: false,
        }),
      ).rejects.toMatchObject({ cause: { code: "VALIDATION" } });
    } finally {
      await t.cleanup();
    }
  });

  it("R2 read-path guarantee: stored published version with legacy markup label and cancelled start status still loads, drives an order, and exports; editing into a draft refuses it", async () => {
    const { t, mod, call, admin, customer } = await setupOrders();
    try {
      const wfPublicId = ulid(Date.now());
      const [wf] = await t.db
        .insert(orderWorkflows)
        .values({
          publicId: wfPublicId,
          workflowKey: "legacy_pre_rule",
          name: "Legacy Pre Rule",
          isDefault: false,
        })
        .$returningId();
      const legacyDef = {
        states: [
          { key: "canceled", label: "Legacy <b>Start</b>", customerLabel: "Started", kind: "initial" as const, tone: "neutral" as const },
          { key: "completed", label: "Done", customerLabel: "Done", kind: "terminal" as const, tone: "success" as const },
        ],
        transitions: [{ from: "canceled", to: "completed", allowedBy: ["staff" as const], notifyCustomer: false, requiresNote: false }],
      };
      const verPublicId = ulid(Date.now());
      const [ver] = await t.db
        .insert(orderWorkflowVersions)
        .values({
          publicId: verPublicId,
          workflowId: wf!.id,
          versionNumber: 1,
          createdByUserId: admin.id,
          definition: legacyDef,
        })
        .$returningId();
      await t.db.update(orderWorkflows).set({ currentVersionId: ver!.id }).where(eq(orderWorkflows.id, wf!.id));

      // 1. Read paths succeed without throwing.
      const listed = await mod.workflows.list();
      expect(listed.some((w) => w.publicId === wfPublicId)).toBe(true);
      const versions = await mod.workflows.listVersions(wfPublicId);
      expect(versions.versions).toHaveLength(1);
      const fetchedVer = await mod.workflows.getVersion(verPublicId);
      expect(fetchedVer.definition.states[0]?.label).toBe("Legacy <b>Start</b>");

      // 2. Order bound to the stored version still loads and drives workspace cleanly.
      const orderPublicId = ulid(Date.now());
      await t.db.insert(orders).values({
        publicId: orderPublicId,
        reference: orderPublicId,
        projectName: "Legacy Order",
        ownerUserId: customer.id,
        workflowVersionId: ver!.id,
        statusKey: "canceled",
        subtotalMinor: 100,
        totalMinor: 100,
        currency: "USD",
      });
      const ws = await call(customer.principal).stages.workspace({ orderId: orderPublicId });
      expect(ws.stages.length).toBeGreaterThan(0);

      // 3. Exporting the existing stored version still succeeds.
      const exported = await mod.workflowTransfer.exportPackage(admin.principal, {
        selection: { workflowKeys: ["legacy_pre_rule"] },
      });
      expect(parsePackage(exported.packageText).digestMatches).toBe(true);

      // 4. Editing it into a new draft is where the refusal appears, naming both fields.
      const editDraft = await call(admin.principal).admin.workflows.drafts.create({
        from: "copy",
        copyVersionId: verPublicId,
        workflowId: wfPublicId,
      });
      const draftView = await mod.workflows.getDraft(editDraft.publicId);
      expect(draftView.publishable).toBe(false);
      expect(draftView.issues.some((i) => i.code === "INITIAL_CANCELED" && i.path === "states.0")).toBe(true);
      expect(draftView.issues.some((i) => i.code === "TEXT_MARKUP" && i.path === "states.0.label")).toBe(true);
      await expect(
        call(admin.principal).admin.workflows.drafts.publish({
          draftId: editDraft.publicId,
          expectedVersion: 1,
          makeDefault: false,
        }),
      ).rejects.toMatchObject({ cause: { code: "VALIDATION" } });
    } finally {
      await t.cleanup();
    }
  });

  it("D2 business text, seeded/default workflows, and workflowTransfer deduplication non-merging", () => {
    // Ordinary business text must pass everywhere.
    const ordinaryStrings = ["Terms & Conditions", "Q&A", "Review < 5 business days", "3 > 2", "R&D"];
    for (const s of ordinaryStrings) {
      expect(normalizeStageQuestionPrompt(s), `prompt rejected ordinary text: ${s}`).toBe(s);
      expect(stageQuestionTemplateSchema.safeParse({ key: "q_ok", prompt: s, required: false }).success).toBe(true);
    }

    // Every seeded/default workflow definition passes the tightened validator and schema.
    for (const seeded of [DEFAULT_WORKFLOW, STANDARD_V3_DEFINITION]) {
      const parsed = workflowDefinitionSchema.parse(seeded);
      const issues = validateDraft(toDraft(parsed)).filter((i) => i.severity === "error");
      expect(issues).toEqual([]);
    }

    // workflowTransfer deduplication never merges findings with different paths or different codes, and preserves refusal.
    const findings = workflowFindings(
      {
        key: "dedup_check",
        name: "Dedup Check",
        description: null,
        unpublished: false,
        definition: {
          states: [
            { key: "draft", label: "Bad <b>label</b>", customerLabel: "Bad <i>customer</i>", kind: "initial", tone: "neutral" },
            { key: "done", label: "Done", customerLabel: "Done", kind: "terminal", tone: "success" },
          ],
          transitions: [{ from: "draft", to: "done", allowedBy: ["staff"], notifyCustomer: false, requiresNote: false }],
        },
        layout: null,
      },
      new Set(),
      null,
      true,
    );
    const markupPaths = findings.filter((f) => f.code === "TEXT_MARKUP").map((f) => f.path);
    expect(markupPaths).toEqual(["definition.states.0.label", "definition.states.0.customerLabel"]);
  });

  it("D2: rejects markup in phase question prompts and other free-text workflow fields, and guarantees designer-publish -> export -> re-import round-trip", async () => {
    const { t, mod, call, admin } = await setupOrders();
    try {
      // Direct schema + normalizer rejection of markup in phase question prompts.
      expect(normalizeStageQuestionPrompt("Include <b>case</b> number?")).toBeNull();
      const parsedPrompt = stageQuestionTemplateSchema.safeParse({ key: "q_markup", prompt: "Is <script>x</script> ok?", required: false });
      expect(parsedPrompt.success).toBe(false);
      // Plain text with math comparison or non-tag `<` followed by space + digit remains allowed (matches workflowTransfer.ts regex).
      expect(normalizeStageQuestionPrompt("Is amount < 500?")).toBe("Is amount < 500?");

      const created = await call(admin.principal).admin.workflows.drafts.create({
        from: "phases",
        workflowKey: "d2_markup_check",
        name: "D2 Markup Check",
      });
      const loaded = await mod.workflows.getDraft(created.publicId);

      // Router rejects markup in workflow name on save & create.
      await expect(
        call(admin.principal).admin.workflows.drafts.create({
          from: "phases",
          workflowKey: "d2_bad_name",
          name: "Bad <b>Name</b>",
        }),
      ).rejects.toThrow();

      // Draft validation rejects markup in question prompt, state label, state customerLabel, transition actionLabel, and stage labels.
      const cases: Array<{ label: string; mutate: (def: typeof loaded.definition) => void; expectPath: string }> = [
        {
          label: "stage question prompt",
          mutate: (def) => {
            ((def.stages as WorkflowStage[])[0]!).questions = [{ key: "q_1", prompt: "Enter <b>details</b>", required: false }];
          },
          expectPath: "stages.0.questions.0.prompt",
        },
        {
          label: "state label",
          mutate: (def) => {
            def.states[0]!.label = "Draft <i>label</i>";
          },
          expectPath: "states.0.label",
        },
        {
          label: "state customerLabel",
          mutate: (def) => {
            def.states[0]!.customerLabel = "Customer <em>view</em>";
          },
          expectPath: "states.0.customerLabel",
        },
        {
          label: "transition actionLabel",
          mutate: (def) => {
            def.transitions[0]!.actionLabel = "Go <span>now</span>";
          },
          expectPath: "transitions.0.actionLabel",
        },
        {
          label: "stage staffLabel",
          mutate: (def) => {
            ((def.stages as WorkflowStage[])[0]!).staffLabel = "Phase <script>1</script>";
          },
          expectPath: "stages.0.staffLabel",
        },
        {
          label: "stage customerLabel",
          mutate: (def) => {
            ((def.stages as WorkflowStage[])[0]!).customerLabel = "Step <img>";
          },
          expectPath: "stages.0.customerLabel",
        },
      ];
      for (const c of cases) {
        const copy = structuredClone(loaded.definition);
        c.mutate(copy);
        const issues = validateDraft(copy);
        expect(
          issues.some((i) => i.severity === "error" && i.code === "TEXT_MARKUP" && i.path === c.expectPath),
          `expected TEXT_MARKUP at ${c.expectPath} for ${c.label}, got ${JSON.stringify(issues)}`,
        ).toBe(true);
      }

      // Round-trip property test: a matrix of definitions accepted & published by the designer must export and re-import cleanly with valid: true.
      const roundTripPayloads = [
        {
          key: "rt_plain_questions",
          name: "Round Trip Plain Questions",
          prompts: ["What is the court case number?", "Is balance < 500 or > 1000?", "Notes (A & B) — plain text only"],
          createDocuments: false,
          createAudio: true,
        },
        {
          key: "rt_unicode_questions",
          name: "Round Trip Unicode Café",
          prompts: ["Confirmar número de expediente (sí / no)", "Provide secondary contact — if applicable"],
          createDocuments: true,
          createAudio: false,
        },
      ];
      for (const variant of roundTripPayloads) {
        const d = await call(admin.principal).admin.workflows.drafts.create({
          from: "phases",
          workflowKey: variant.key,
          name: variant.name,
        });
        const g = await mod.workflows.getDraft(d.publicId);
        const def = structuredClone(g.definition);
        const stage0 = (def.stages as WorkflowStage[])[0]!;
        stage0.actions = { ...stage0.actions, answerQuestions: true };
        stage0.questions = variant.prompts.map((prompt, idx) => ({
          key: `rt_q_${idx + 1}`,
          prompt,
          required: idx === 0,
        }));
        stage0.folders = {
          documents: "{phase_key}/Documents",
          audio: "{phase_key}/Audio",
          ...(variant.createDocuments ? {} : { createDocuments: false }),
          ...(variant.createAudio ? {} : { createAudio: false }),
        };
        expect(validateDraft(def).filter((i) => i.severity === "error")).toEqual([]);
        await call(admin.principal).admin.workflows.drafts.save({
          draftId: d.publicId,
          expectedVersion: 1,
          name: variant.name,
          definition: def,
        });
        await call(admin.principal).admin.workflows.drafts.publish({
          draftId: d.publicId,
          expectedVersion: 2,
          makeDefault: false,
        });
        const exported = await mod.workflowTransfer.exportPackage(admin.principal, {
          selection: { workflowKeys: [variant.key] },
        });
        const parsed = parsePackage(exported.packageText);
        expect(parsed.digestMatches).toBe(true);
        const preview = await mod.workflowTransfer.preview(admin.principal, { packageText: exported.packageText });
        expect(preview.blocking).toEqual([]);
        const row = preview.workflows.find((w) => w.key === variant.key);
        expect(row?.valid, `re-import preview failed for ${variant.key}: ${JSON.stringify(row?.findings)}`).toBe(true);
        expect(row?.findings.filter((f) => f.severity === "error")).toEqual([]);
        const applied = await mod.workflowTransfer.applyImport(admin.principal, {
          packageText: exported.packageText,
          idempotencyKey: ulid(Date.now()),
          policyMappings: [],
          decisions: [{ key: variant.key, action: "create" }],
        });
        expect(applied.results[0]?.action).toBe("create");
      }
    } finally {
      await t.cleanup();
    }
  });
});
