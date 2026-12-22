import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { MAX_STAGE_TEMPLATE_QUESTIONS, STAGE_QUESTION_PROMPT_MAX } from "../../../shared/workflowStages.js";
import { createTestDeps } from "../../../tests/helpers/fakes.js";
import { createTestDb } from "../../../tests/helpers/testDb.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { SessionPrincipal } from "../../core/types.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { createOrdersModule } from "./index.js";
import { ordersRouter } from "./router.js";
import { orderGrants, orderPhaseLocks, orders, orderStageProgress, orderWorkflows, orderWorkflowVersions } from "./schema.js";
import { STANDARD_V3_DEFINITION } from "./stageModel.js";
import { fakeIdentity, insertUser, ordersTestSchema } from "./testSupport.js";
import { validateDraft } from "./workflowDesign.js";
import {
  packageDigest,
  parsePackage,
  TRANSFER_FORMAT,
  TRANSFER_FORMAT_VERSION_CLEANUP,
  TRANSFER_FORMAT_VERSION_DECISION,
  TRANSFER_READABLE_VERSIONS,
  transferFormatVersionFor,
} from "./workflowTransfer.js";
import { workflowDefinitionSchema } from "./workflowTypes.js";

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

      // Both copyVersionId and copyDraftId refused with COPY_SOURCE_AMBIGUOUS.
      await expect(
        call(admin.principal).admin.workflows.drafts.create({
          from: "copy",
          copyVersionId: ulid(Date.now()),
          copyDraftId: source.publicId,
          workflowKey: "ambiguous_wf",
          name: "Ambiguous",
        }),
      ).rejects.toMatchObject({ cause: { code: "VALIDATION", reasonCode: "COPY_SOURCE_AMBIGUOUS" } });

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

    // HTML markup, bidi override, control char, and >2000 chars all rejected.
    for (const badPrompt of [
      "<script>alert(1)</script>",
      "Safe text \u202e reversed",
      "Control \u0007 bell",
      "a".repeat(STAGE_QUESTION_PROMPT_MAX + 1),
      "   ",
    ]) {
      const res = validateDraft(stageWithQuestions([{ key: "q_bad", prompt: badPrompt, required: false }]));
      expect(res.some((i) => i.severity === "error"), badPrompt.slice(0, 30)).toBe(true);
    }

    // Legacy definition without questions or folder switches parses and re-serializes byte-identically.
    const parsedLegacy = workflowDefinitionSchema.parse(STANDARD_V3_DEFINITION);
    expect(parsedLegacy.stages?.[0]?.questions).toBeUndefined();
    expect("createDocuments" in (parsedLegacy.stages?.[0]?.folders ?? {})).toBe(false);
    expect("createAudio" in (parsedLegacy.stages?.[0]?.folders ?? {})).toBe(false);
  });

  it("bumps workflow transfer format conditionally to v6 and rejects v6 fields in older version stamps", () => {
    expect(TRANSFER_FORMAT_VERSION_CLEANUP).toBe(6);
    expect(TRANSFER_READABLE_VERSIONS).toContain(6);

    expect(transferFormatVersionFor([{ stages: [{}] }])).toBe(3);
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

    // Hand-edited v5 package carrying v6 `questions` is rejected with PACKAGE_INVALID.
    const forgedV5 = JSON.stringify({
      format: TRANSFER_FORMAT,
      formatVersion: 5,
      exportedAt: "2026-12-22T12:00:00.000Z",
      source: { release: "test", label: "Test" },
      workflows,
      references,
      integrity: { algorithm: "sha256", digest },
    });
    expect(() => parsePackage(forgedV5)).toThrow();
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
      await t.db.update(orders).set({ lockState: "legal_hold" }).where(eq(orders.id, legacyInserted!.id));
      await assertParity(legacyOrderId, customer.principal, currentLegacyKey, false);
    } finally {
      await t.cleanup();
    }
  });
});
