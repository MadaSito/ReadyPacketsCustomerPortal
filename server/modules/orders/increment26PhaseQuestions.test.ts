import fs from "node:fs";
import path from "node:path";
import { and, asc, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  MAX_STAGE_TEMPLATE_QUESTIONS,
  normalizePlainQuestionText,
  normalizeStageQuestionPrompt,
  stageQuestionTemplateSchema,
} from "../../../shared/workflowStages.js";
import { createTestDeps } from "../../../tests/helpers/fakes.js";
import { createTestDb } from "../../../tests/helpers/testDb.js";
import { ulid } from "../../core/ids.js";
import { newRequestContext } from "../../core/requestContext.js";
import type { SessionPrincipal } from "../../core/types.js";
import { createCallerFactory } from "../../trpc/trpc.js";
import { createOrdersModule } from "./index.js";
import { applyPhaseTemplatesInTx, assertStageQuestionsAnswered, isTemplateDuplicateError, MAX_STAGE_QUESTIONS, promptAad } from "./questions.js";
import { orderQuestions } from "./questionsSchema.js";
import { ordersRouter } from "./router.js";
import { orderPhaseLocks, orders, orderStageProgress, orderWorkflows, orderWorkflowVersions } from "./schema.js";
import { fakeIdentity, insertUser, ordersTestSchema } from "./testSupport.js";

function walkSourceFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      out.push(...walkSourceFiles(full));
    } else if (
      /\.(?:ts|mjs|js)$/.test(entry.name) &&
      !/\.test\.(?:ts|mjs|js)$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

describe("increment 26 (W4): phase question templates runtime", () => {
  it("L-26k: insertOrderRowInTx in orderInsert.ts is the sole production writer to orders across server/ and scripts/", () => {
    const repoRoot = process.cwd();
    const files = [
      ...walkSourceFiles(path.join(repoRoot, "server")),
      ...walkSourceFiles(path.join(repoRoot, "scripts")),
    ];

    const literalMatches: { file: string; count: number }[] = [];
    const aliasedMatches: { file: string; count: number }[] = [];
    const rawSqlMatches: { file: string; count: number }[] = [];

    for (const file of files) {
      const content = fs.readFileSync(file, "utf8");
      const rel = path.relative(repoRoot, file).replace(/\\/g, "/");

      // 1. Literal Drizzle `.insert(orders)`
      const literalCount = (content.match(/\.insert\(\s*orders\s*\)/g) ?? []).length;
      if (literalCount > 0) literalMatches.push({ file: rel, count: literalCount });

      // 2. Aliased imports (`orders as <alias>` or `<ns>.orders`) used in `.insert(...)`
      let aliasCount = (content.match(/\.insert\(\s*[A-Za-z_$][\w$]*\.orders\s*\)/g) ?? []).length;
      for (const m of content.matchAll(/\borders\s+as\s+([A-Za-z_$][\w$]*)\b/g)) {
        const alias = m[1]!;
        const re = new RegExp(`\\.insert\\(\\s*${alias}\\s*\\)`, "g");
        aliasCount += (content.match(re) ?? []).length;
      }
      if (aliasCount > 0) aliasedMatches.push({ file: rel, count: aliasCount });

      // 3. Raw SQL `INSERT [IGNORE] INTO orders` or `REPLACE INTO orders`
      const rawCount = (content.match(/\b(?:INSERT(?:\s+IGNORE)?|REPLACE)\s+INTO\s+[`"]?orders[`"]?(?=\s|\()/gi) ?? []).length;
      if (rawCount > 0) rawSqlMatches.push({ file: rel, count: rawCount });
    }

    expect(literalMatches).toEqual([{ file: "server/modules/orders/orderInsert.ts", count: 1 }]);
    expect(aliasedMatches).toEqual([]);
    expect(rawSqlMatches).toEqual([]);

    const orderServiceSrc = fs.readFileSync(path.join(repoRoot, "server/modules/orders/orderService.ts"), "utf8");
    const portableSrc = fs.readFileSync(path.join(repoRoot, "server/modules/orders/portable.ts"), "utf8");
    expect(orderServiceSrc).toContain("insertOrderRowInTx");
    expect(portableSrc).toContain("insertOrderRowInTx");
  });

  it("L-26b / N-26f: recognizes only MySQL 1062 / ER_DUP_ENTRY on order_questions_template_uq", () => {
    expect(
      isTemplateDuplicateError({
        errno: 1062,
        code: "ER_DUP_ENTRY",
        sqlMessage: "Duplicate entry '1-1-intake-q_1' for key 'order_questions.order_questions_template_uq'",
      }),
    ).toBe(true);
    expect(
      isTemplateDuplicateError({
        cause: {
          errno: 1062,
          code: "ER_DUP_ENTRY",
          sqlMessage: "Duplicate entry '1-1-intake-q_1' for key 'order_questions.order_questions_template_uq'",
        },
      }),
    ).toBe(true);
    // 1062 on another unique index (e.g. public_id) MUST NOT be swallowed.
    expect(
      isTemplateDuplicateError({
        errno: 1062,
        code: "ER_DUP_ENTRY",
        sqlMessage: "Duplicate entry '01ABC' for key 'order_questions.order_questions_public_id_uq'",
      }),
    ).toBe(false);
    // Non-1062 DB errors MUST NOT be swallowed.
    expect(isTemplateDuplicateError({ errno: 1205, code: "ER_LOCK_WAIT_TIMEOUT", message: "order_questions_template_uq" })).toBe(false);
    expect(isTemplateDuplicateError(new Error("boom"))).toBe(false);
  });

  it("L-26i: accepts RLM/LRM/ALM in customer answers, staff ad-hoc prompts, and template prompts while refusing bidi overrides on template prompts only", async () => {
    const hebrewWithRlm = "שלום\u200f 123";
    const arabicWithAlmRlm = "مرحبا\u061c\u200f 456";
    const withLrm = "Order\u200e #42";

    // Plain question text (used by customer answers and staff ad-hoc prompts) keeps main's rule: never refuses RLM/LRM/ALM.
    expect(normalizePlainQuestionText(hebrewWithRlm, 2000)).toBe(hebrewWithRlm);
    expect(normalizePlainQuestionText(arabicWithAlmRlm, 2000)).toBe(arabicWithAlmRlm);
    expect(normalizePlainQuestionText(withLrm, 2000)).toBe(withLrm);

    // Template prompts also accept RLM, LRM, and ALM.
    expect(normalizeStageQuestionPrompt(hebrewWithRlm)).toBe(hebrewWithRlm);
    expect(normalizeStageQuestionPrompt(arabicWithAlmRlm)).toBe(arabicWithAlmRlm);
    expect(normalizeStageQuestionPrompt(withLrm)).toBe(withLrm);
    expect(stageQuestionTemplateSchema.safeParse({ key: "rtl_q", prompt: hebrewWithRlm, required: false }).success).toBe(true);

    // Template prompts refuse bidirectional override/isolate controls (U+202A–U+202E, U+2066–U+2069) with an explicit reason.
    for (const ch of ["\u202a", "\u202b", "\u202c", "\u202d", "\u202e", "\u2066", "\u2067", "\u2068", "\u2069"]) {
      const parsed = stageQuestionTemplateSchema.safeParse({ key: "bad_bidi", prompt: `Prompt ${ch} text`, required: false });
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.message).toMatch(/bidirectional override/i);
      }
    }

    // End-to-end route check: staff ad-hoc prompt and customer answer containing RLM in Hebrew/Arabic text succeed.
    const t = await createTestDb({ schema: ordersTestSchema });
    try {
      const h = createTestDeps({ db: t.db });
      const mod = createOrdersModule(h.deps);
      Object.assign(h.services, { orders: mod, identity: fakeIdentity(h, t.db) });
      const admin = await insertUser(h, t.db, { role: "admin", stepUp: true });
      const staff = await insertUser(h, t.db, { role: "staff" });
      const customer = await insertUser(h, t.db, { role: "customer" });
      const caller = createCallerFactory(ordersRouter);
      const call = (session: SessionPrincipal) =>
        caller({ services: h.services, session, request: newRequestContext("test"), transport: { issue() {}, clear() {} } });

      const draft = await call(admin.principal).admin.workflows.drafts.create({
        from: "phases",
        workflowKey: "l26i_rtl",
        name: "L26i RTL",
      });
      const loaded = await mod.workflows.getDraft(draft.publicId);
      const stages = structuredClone(loaded.definition.stages ?? []) as Record<string, unknown>[];
      const stage0Key = stages[0]!.key as string;
      stages[0] = {
        ...stages[0],
        actions: { ...(stages[0]!.actions as Record<string, unknown>), answerQuestions: true },
      };
      await call(admin.principal).admin.workflows.drafts.save({
        draftId: draft.publicId,
        expectedVersion: 1,
        name: "L26i RTL",
        definition: { ...loaded.definition, stages },
      });
      await mod.workflows.publishDraft(admin.principal, {
        draftId: draft.publicId,
        expectedVersion: 2,
        makeDefault: true,
      });

      const group = await mod.catalog.createGroup(admin.principal, {
        name: "RTL Group",
        description: "",
        sortOrder: 1,
        active: true,
        groupKey: "rtl-group",
        packetNumber: 1,
      });
      const product = await mod.catalog.createProduct(admin.principal, {
        groupId: group.publicId,
        productKey: "rtl-product",
        sortOrder: 1,
        active: true,
        name: "RTL Packet",
        description: "Synthetic RTL product",
        features: [],
        priceMinor: 1000,
        currency: "USD",
      });
      const created = await mod.orders.create(customer.principal, {
        projectName: "Apollo Greene Packet",
        items: [{ productPublicId: product.publicId, quantity: 1 }],
        idempotencyKey: `l26i-${ulid(Date.now())}`,
      });

      const asked = await call(staff.principal).questions.ask({
        orderId: created.publicId,
        stageKey: stage0Key,
        prompt: hebrewWithRlm,
        required: true,
      });
      const answered = await call(customer.principal).questions.answer({
        orderId: created.publicId,
        stageKey: stage0Key,
        questionId: asked.questionId,
        body: arabicWithAlmRlm,
        expectedVersion: 0,
      });
      expect(answered.version).toBe(1);
      const listed = await call(staff.principal).questions.list({ orderId: created.publicId, stageKey: stage0Key });
      expect(listed.questions[0]!.prompt).toBe(hebrewWithRlm);
      expect(listed.questions[0]!.latestAnswer?.body).toBe(arabicWithAlmRlm);
    } finally {
      await t.cleanup();
    }
  });

  it("N-26t / N-26y: applyPhaseTemplatesInTx decides by state kind + canceled flag (never key substring), and callers pass isCanceledStatus so a catalogue-canceled non-terminal status gets 0 templates", async () => {
    const t = await createTestDb({ schema: ordersTestSchema });
    try {
      const h = createTestDeps({ db: t.db });
      const mod = createOrdersModule(h.deps);
      Object.assign(h.services, { orders: mod, identity: fakeIdentity(h, t.db) });
      const admin = await insertUser(h, t.db, { role: "admin", stepUp: true });
      const staff = await insertUser(h, t.db, { role: "staff" });
      const customer = await insertUser(h, t.db, { role: "customer" });
      const caller = createCallerFactory(ordersRouter);
      const call = (session: SessionPrincipal) =>
        caller({ services: h.services, session, request: newRequestContext("test"), transport: { issue() {}, clear() {} } });

      const draft = await call(admin.principal).admin.workflows.drafts.create({
        from: "phases",
        workflowKey: "n26t_cancel_key",
        name: "N26t Cancel Key",
      });
      const loaded = await mod.workflows.getDraft(draft.publicId);
      const states = structuredClone(loaded.definition.states);
      const transitions = structuredClone(loaded.definition.transitions);
      const stages = structuredClone(loaded.definition.stages ?? []) as Record<string, unknown>[];
      const stage0Status = (stages[0]!.statusKeys as string[])[0]!;
      const cancelReviewKey = "pending_cancellation_review";
      const terminalCancelKey = states.find((s) => s.kind === "terminal" && s.key.includes("cancel"))?.key ?? "cancelled";

      states.push({
        key: cancelReviewKey,
        label: "Pending cancellation review",
        customerLabel: "Cancellation review",
        kind: "active",
        tone: "warning",
      });
      transitions.push(
        { from: stage0Status, to: cancelReviewKey, allowedBy: ["staff", "admin"], notifyCustomer: false, requiresNote: false },
        { from: cancelReviewKey, to: terminalCancelKey, allowedBy: ["staff", "admin"], notifyCustomer: false, requiresNote: false },
      );
      stages[0] = {
        ...stages[0],
        statusKeys: [...(stages[0]!.statusKeys as string[]), cancelReviewKey],
        actions: { ...(stages[0]!.actions as Record<string, unknown>), answerQuestions: true },
        questions: [{ key: "cancel_reason_q", prompt: "Why are you requesting a review?", required: false }],
      };

      await call(admin.principal).admin.workflows.drafts.save({
        draftId: draft.publicId,
        expectedVersion: 1,
        name: "N26t Cancel Key",
        definition: { ...loaded.definition, states, transitions, stages },
      });
      const pub = await mod.workflows.publishDraft(admin.principal, {
        draftId: draft.publicId,
        expectedVersion: 2,
        makeDefault: true,
      });
      const [wf] = await t.db.select().from(orderWorkflows).where(eq(orderWorkflows.publicId, pub.workflowPublicId)).limit(1);
      const [ver] = await t.db.select().from(orderWorkflowVersions).where(eq(orderWorkflowVersions.workflowId, wf!.id)).limit(1);
      const bound = await mod.workflows.byVersionId(t.db, ver!.id);

      const orderPublicId = ulid(Date.now());
      const [inserted] = await t.db
        .insert(orders)
        .values({
          publicId: orderPublicId,
          reference: orderPublicId,
          projectName: "Athena Greene Packet",
          ownerUserId: customer.id,
          workflowVersionId: ver!.id,
          statusKey: cancelReviewKey,
          lockState: "none",
          subtotalMinor: 100,
          totalMinor: 100,
          currency: "USD",
        })
        .$returningId();

      // N-26t: applyPhaseTemplatesInTx itself never inspects statusKey.includes("cancel"): when canceled is false on a non-terminal status, templates apply.
      const resActive = await t.db.transaction((tx) =>
        applyPhaseTemplatesInTx(
          tx,
          { crypto: h.deps.crypto, clock: h.deps.clock, audit: h.deps.audit },
          { orderId: inserted!.id, orderPublicId, bound, statusKey: cancelReviewKey, lockState: "none", trigger: "transition", canceled: false },
        ),
      );
      expect(resActive).toEqual({ applied: 1, skipped: 0 });

      // Terminal canceled status MUST NOT receive templates even when canceled flag is false.
      const resTerminal = await t.db.transaction((tx) =>
        applyPhaseTemplatesInTx(
          tx,
          { crypto: h.deps.crypto, clock: h.deps.clock, audit: h.deps.audit },
          { orderId: inserted!.id, orderPublicId, bound, statusKey: terminalCancelKey, lockState: "none", trigger: "transition", canceled: false },
        ),
      );
      expect(resTerminal).toEqual({ applied: 0, skipped: 0 });

      // N-26y: route-level check — a non-terminal status classified as canceled by isCanceledStatus / statusCatalog
      // receives 0 templates on portable import (insertOrderRowInTx) and on status transition (stageRuntime).
      const now = h.deps.clock.now();
      const importedCanceledActive = await t.db.transaction((tx) =>
        mod.importOrder(
          {
            importId: ulid(Date.now()),
            sourceInstallationId: "src-inst-n26y",
            sourceOrderPublicId: ulid(Date.now()),
            targetOwnerUserId: customer.id,
            projectName: "N26y Canceled Active Import",
            statusKey: cancelReviewKey,
            editable: true,
            subtotalMinor: 1000,
            totalMinor: 1000,
            currency: "USD",
            createdAt: now,
            lineItems: [],
            statusHistory: [],
          },
          tx,
        ),
      );
      const importedCanceledQs = await t.db
        .select()
        .from(orderQuestions)
        .where(eq(orderQuestions.orderId, importedCanceledActive.id));
      expect(importedCanceledQs).toHaveLength(0);

      // Same for transition into a catalogue-canceled non-terminal status: 0 templates applied.
      const orderForTransitionPublicId = ulid(Date.now());
      const [orderForTransition] = await t.db
        .insert(orders)
        .values({
          publicId: orderForTransitionPublicId,
          reference: orderForTransitionPublicId,
          projectName: "N26y Canceled Transition",
          ownerUserId: customer.id,
          workflowVersionId: ver!.id,
          statusKey: stage0Status,
          lockState: "none",
          subtotalMinor: 100,
          totalMinor: 100,
          currency: "USD",
        })
        .$returningId();
      await call(staff.principal).transition({
        orderId: orderForTransitionPublicId,
        toStatus: cancelReviewKey,
        expectedVersion: 1,
      });
      const transitionCanceledQs = await t.db
        .select()
        .from(orderQuestions)
        .where(eq(orderQuestions.orderId, orderForTransition!.id));
      expect(transitionCanceledQs).toHaveLength(0);
    } finally {
      await t.cleanup();
    }
  });

  it("L-26j: applies phase templates across order creation, status transition, portable import, stages.review (changes_requested), and stages.reopen (current phase), enforcing idempotency, 40-cap, askedBy, working-state, race, and 0 notifications", async () => {
    const t = await createTestDb({ schema: ordersTestSchema });
    try {
      const h = createTestDeps({ db: t.db });
      const mod = createOrdersModule(h.deps);
      Object.assign(h.services, { orders: mod, identity: fakeIdentity(h, t.db) });
      const admin = await insertUser(h, t.db, { role: "admin", stepUp: true });
      const staff = await insertUser(h, t.db, { role: "staff" });
      const customer = await insertUser(h, t.db, { role: "customer" });
      const caller = createCallerFactory(ordersRouter);
      const call = (session: SessionPrincipal) =>
        caller({ services: h.services, session, request: newRequestContext("test"), transport: { issue() {}, clear() {} } });

      // Build a format-3 workflow:
      // - stage 0: progression "customer" + review_submission (non-locked submit so stages.review changes_requested reopens in place), 2 templates
      // - stage 1: progression "submit_lock" (locked submit so stages.reopen on current phase unlocks & applies), 20 templates
      const draft = await call(admin.principal).admin.workflows.drafts.create({
        from: "phases",
        workflowKey: "w4_runtime",
        name: "W4 Runtime",
      });
      const loaded = await mod.workflows.getDraft(draft.publicId);
      const twentyTemplates = Array.from({ length: MAX_STAGE_TEMPLATE_QUESTIONS }, (_, i) => ({
        key: `t_${i + 1}`,
        prompt: `Template prompt ${i + 1}`,
        required: i === 0,
      }));
      const stages = structuredClone(loaded.definition.stages ?? []) as Record<string, unknown>[];
      const stage0Key = stages[0]!.key as string;
      const stage1Key = stages[1]!.key as string;
      const stage0Status = (stages[0]!.statusKeys as string[])[0]!;
      const stage1Status = (stages[1]!.statusKeys as string[])[0]!;
      stages[0] = {
        ...stages[0],
        progression: "next",
        completesOn: "customer",
        adminTasks: ["review_submission"],
        actions: { ...(stages[0]!.actions as Record<string, unknown>), answerQuestions: true },
        questions: [
          { key: "req_1", prompt: "What is your mailing address?", required: true },
          { key: "opt_1", prompt: "Any delivery notes?", required: false },
        ],
      };
      stages[1] = {
        ...stages[1],
        progression: "submit_lock",
        adminTasks: ["review_submission"],
        actions: { ...(stages[1]!.actions as Record<string, unknown>), answerQuestions: true },
        questions: twentyTemplates,
      };
      await call(admin.principal).admin.workflows.drafts.save({
        draftId: draft.publicId,
        expectedVersion: 1,
        name: "W4 Runtime",
        definition: { ...loaded.definition, stages },
      });
      const pub = await mod.workflows.publishDraft(admin.principal, {
        draftId: draft.publicId,
        expectedVersion: 2,
        makeDefault: true,
      });
      const [wf] = await t.db.select().from(orderWorkflows).where(eq(orderWorkflows.publicId, pub.workflowPublicId)).limit(1);
      const [ver] = await t.db.select().from(orderWorkflowVersions).where(eq(orderWorkflowVersions.workflowId, wf!.id)).limit(1);
      const bound = await mod.workflows.byVersionId(t.db, ver!.id);

      const group = await mod.catalog.createGroup(admin.principal, {
        name: "Synthetic W4 Group",
        description: "",
        sortOrder: 1,
        active: true,
        groupKey: "w4-group",
        packetNumber: 1,
      });
      const product = await mod.catalog.createProduct(admin.principal, {
        groupId: group.publicId,
        productKey: "w4-starter",
        sortOrder: 1,
        active: true,
        name: "Starter Packet",
        description: "Synthetic W4 product",
        features: [],
        priceMinor: 5000,
        currency: "USD",
      });

      // 1. Order creation route (orderService.create -> insertOrderRowInTx, trigger: "create").
      const auditsBeforeCreate = h.audit.events.length;
      const mailBeforeCreate = h.mailer.sent.length;
      const created = await mod.orders.create(customer.principal, {
        projectName: "Zeus Greene Packet",
        items: [{ productPublicId: product.publicId, quantity: 1 }],
        idempotencyKey: `w4-idem-${ulid(Date.now())}`,
      });
      const [orderRow] = await t.db.select().from(orders).where(eq(orders.publicId, created.publicId)).limit(1);
      expect(orderRow!.statusKey).toBe(stage0Status);

      const dbRows = await t.db
        .select()
        .from(orderQuestions)
        .where(and(eq(orderQuestions.orderId, orderRow!.id), eq(orderQuestions.stageKey, stage0Key)))
        .orderBy(asc(orderQuestions.id));
      expect(dbRows).toHaveLength(2);
      expect(dbRows.map((r) => r.templateKey)).toEqual(["req_1", "opt_1"]);
      expect(dbRows.every((r) => r.askedByUserId === null)).toBe(true);
      expect(dbRows[0]!.promptEnc).not.toContain("mailing address");
      expect(h.deps.crypto.decrypt(dbRows[0]!.promptEnc, promptAad(dbRows[0]!.publicId))).toBe("What is your mailing address?");

      const createAudits = h.audit.events.slice(auditsBeforeCreate).filter((e) => e.eventName === "order.questions.phase_applied");
      expect(createAudits).toHaveLength(1);
      expect(createAudits[0]!.attributes).toEqual({
        stage_key: stage0Key,
        workflow_version_number: bound.versionNumber,
        trigger: "create",
      });
      expect(createAudits[0]!.safeCounts).toEqual({ applied: 2, skipped: 0 });
      expect(JSON.stringify(createAudits[0])).not.toContain("mailing address");
      expect(h.mailer.sent.slice(mailBeforeCreate).filter((n) => JSON.stringify(n).includes("question"))).toHaveLength(0);

      // L-26e: StaffQuestion.askedBy vs CustomerQuestion shape.
      await call(staff.principal).questions.ask({
        orderId: created.publicId,
        stageKey: stage0Key,
        prompt: "Staff follow-up question?",
        required: false,
      });
      const staffListed = await call(staff.principal).questions.list({ orderId: created.publicId, stageKey: stage0Key });
      expect(staffListed.questions).toHaveLength(3);
      expect(staffListed.questions[0]!.askedBy).toEqual({ kind: "workflow" });
      expect(staffListed.questions[0]!.templateKey).toBe("req_1");
      expect(staffListed.questions[2]!.askedBy).toEqual({ kind: "staff", publicId: staff.publicId });
      expect(staffListed.questions[2]!.templateKey).toBeNull();

      const customerListed = await call(customer.principal).questions.customerList({ orderId: created.publicId, stageKey: stage0Key });
      expect(customerListed.questions).toHaveLength(3);
      expect("askedBy" in (customerListed.questions[0] as Record<string, unknown>)).toBe(false);
      expect("askedByPublicId" in (customerListed.questions[0] as Record<string, unknown>)).toBe(false);

      // assertStageQuestionsAnswered blocks when required template unanswered, passes once answered.
      await expect(
        t.db.transaction((tx) => assertStageQuestionsAnswered(orderRow!.id, ver!.id, stage0Key, tx)),
      ).rejects.toMatchObject({ code: "CONFLICT", reasonCode: "QUESTIONS_UNANSWERED" });
      await call(customer.principal).questions.answer({
        orderId: created.publicId,
        stageKey: stage0Key,
        questionId: dbRows[0]!.publicId,
        body: "123 Olympus Way",
        expectedVersion: 0,
      });
      await expect(
        t.db.transaction((tx) => assertStageQuestionsAnswered(orderRow!.id, ver!.id, stage0Key, tx)),
      ).resolves.toBeUndefined();

      // Withdraw optional template -> re-applying phase 0 NEVER re-adds it and skips both existing rows.
      await call(staff.principal).questions.withdraw({
        orderId: created.publicId,
        stageKey: stage0Key,
        questionId: dbRows[1]!.publicId,
      });
      const reapply = await t.db.transaction((tx) =>
        applyPhaseTemplatesInTx(
          tx,
          { crypto: h.deps.crypto, clock: h.deps.clock, audit: h.deps.audit },
          { orderId: orderRow!.id, orderPublicId: created.publicId, bound, statusKey: stage0Status, lockState: "none", trigger: "reopen", canceled: false },
        ),
      );
      expect(reapply).toEqual({ applied: 0, skipped: 2 });

      // 2. Route-level L-26j: stages.review with changes_requested reopens non-locked current phase and applies missing templates (trigger: "review").
      const wsBeforeSubmit0 = await call(customer.principal).stages.workspace({ orderId: created.publicId });
      await call(customer.principal).stages.submit({
        orderId: created.publicId,
        stageKey: stage0Key,
        expectedVersion: wsBeforeSubmit0.version,
      });
      // Delete the withdrawn template row only to prove stages.review (changes_requested) actually invokes applyPhaseTemplatesInTx on reopen.
      await t.db.delete(orderQuestions).where(eq(orderQuestions.id, dbRows[1]!.id));
      const wsBeforeReview = await call(staff.principal).stages.workspace({ orderId: created.publicId });
      const auditsBeforeReview = h.audit.events.length;
      const reviewed = await call(staff.principal).stages.review({
        orderId: created.publicId,
        stageKey: stage0Key,
        outcome: "changes_requested",
        note: "Please clarify delivery notes.",
        expectedVersion: wsBeforeReview.version,
      });
      expect(reviewed.reopenedForChanges).toBe(true);
      const reviewAudits = h.audit.events.slice(auditsBeforeReview).filter((e) => e.eventName === "order.questions.phase_applied");
      expect(reviewAudits).toHaveLength(1);
      expect(reviewAudits[0]!.attributes).toEqual({
        stage_key: stage0Key,
        workflow_version_number: bound.versionNumber,
        trigger: "review",
      });
      expect(reviewAudits[0]!.safeCounts).toEqual({ applied: 1, skipped: 1 });

      // 3. Route-level L-26j + L-26c: 40 staff ad-hoc questions already in phase 1 -> status transition route into phase 1
      //    applies all 20 templates (60 total), emits exactly 1 phase_applied event (trigger: "transition"), 0 notifications;
      //    41st staff ad-hoc ask is refused with QUESTION_LIMIT_REACHED.
      const now = h.deps.clock.now();
      for (let i = 0; i < MAX_STAGE_QUESTIONS; i += 1) {
        const qId = ulid(now.getTime() + i);
        await t.db.insert(orderQuestions).values({
          publicId: qId,
          orderId: orderRow!.id,
          workflowVersionId: ver!.id,
          stageKey: stage1Key,
          templateKey: null,
          promptEnc: h.deps.crypto.encrypt(`Ad-hoc ${i + 1}`, promptAad(qId)),
          required: false,
          askedByUserId: staff.id,
          askedAt: now,
        });
      }
      const [currentOrderForTransition] = await t.db.select({ version: orders.version }).from(orders).where(eq(orders.id, orderRow!.id)).limit(1);
      const auditsBeforeTransition = h.audit.events.length;
      const mailBeforeTransition = h.mailer.sent.length;
      await call(staff.principal).transition({
        orderId: created.publicId,
        toStatus: stage1Status,
        expectedVersion: currentOrderForTransition!.version,
      });
      const transitionAudits = h.audit.events.slice(auditsBeforeTransition).filter((e) => e.eventName === "order.questions.phase_applied");
      expect(transitionAudits).toHaveLength(1);
      expect(transitionAudits[0]!.attributes).toEqual({
        stage_key: stage1Key,
        workflow_version_number: bound.versionNumber,
        trigger: "transition",
      });
      expect(transitionAudits[0]!.safeCounts).toEqual({ applied: MAX_STAGE_TEMPLATE_QUESTIONS, skipped: 0 });
      const stage1StaffList = await call(staff.principal).questions.list({ orderId: created.publicId, stageKey: stage1Key });
      expect(stage1StaffList.questions).toHaveLength(MAX_STAGE_QUESTIONS + MAX_STAGE_TEMPLATE_QUESTIONS);
      expect(h.mailer.sent.slice(mailBeforeTransition).filter((n) => JSON.stringify(n).includes("question"))).toHaveLength(0);
      await expect(
        call(staff.principal).questions.ask({
          orderId: created.publicId,
          stageKey: stage1Key,
          prompt: "41st ad-hoc question",
          required: false,
        }),
      ).rejects.toMatchObject({ cause: { code: "CONFLICT", reasonCode: "QUESTION_LIMIT_REACHED" } });

      // 4. Route-level L-26j: stages.reopen on the current phase unlocks & applies templates (trigger: "reopen"), 1 audit event.
      const requiredStage1 = stage1StaffList.questions.find((q) => q.templateKey === "t_1")!;
      await call(customer.principal).questions.answer({
        orderId: created.publicId,
        stageKey: stage1Key,
        questionId: requiredStage1.questionId,
        body: "Answer for required t_1",
        expectedVersion: 0,
      });
      const wsBeforeSubmit1 = await call(customer.principal).stages.workspace({ orderId: created.publicId });
      const stage1AckSha = wsBeforeSubmit1.stages.find((s) => s.key === stage1Key)!.acknowledgement.textSha256;
      await call(customer.principal).stages.submit({
        orderId: created.publicId,
        stageKey: stage1Key,
        expectedVersion: wsBeforeSubmit1.version,
        ...(stage1AckSha ? { ack: { accepted: true as const, textSha256: stage1AckSha } } : {}),
      });
      // Remove one optional template row to verify stages.reopen on the current phase runs applyPhaseTemplatesInTx.
      await t.db
        .delete(orderQuestions)
        .where(and(eq(orderQuestions.orderId, orderRow!.id), eq(orderQuestions.stageKey, stage1Key), eq(orderQuestions.templateKey, "t_20")));
      const wsBeforeReopen = await call(admin.principal).stages.workspace({ orderId: created.publicId });
      const auditsBeforeReopen = h.audit.events.length;
      await call(admin.principal).stages.reopen({
        orderId: created.publicId,
        stageKey: stage1Key,
        reason: "Customer needs to revisit phase 1",
        confirm: true,
        expectedVersion: wsBeforeReopen.version,
      });
      const reopenAudits = h.audit.events.slice(auditsBeforeReopen).filter((e) => e.eventName === "order.questions.phase_applied");
      expect(reopenAudits).toHaveLength(1);
      expect(reopenAudits[0]!.attributes).toEqual({
        stage_key: stage1Key,
        workflow_version_number: bound.versionNumber,
        trigger: "reopen",
      });
      expect(reopenAudits[0]!.safeCounts).toEqual({ applied: 1, skipped: MAX_STAGE_TEMPLATE_QUESTIONS - 1 });

      // 5. Route-level L-26j: portable import (mod.importOrder -> insertOrderRowInTx) in a templated phase
      //    applies templates with trigger: "import" and emits exactly 1 phase_applied event; read-only import applies 0.
      const auditsBeforeImport = h.audit.events.length;
      const importedEditable = await t.db.transaction((tx) =>
        mod.importOrder(
          {
            importId: ulid(Date.now()),
            sourceInstallationId: "src-inst-1",
            sourceOrderPublicId: ulid(Date.now()),
            targetOwnerUserId: customer.id,
            projectName: "Hermes Greene Imported",
            statusKey: stage0Status,
            editable: true,
            subtotalMinor: 5000,
            totalMinor: 5000,
            currency: "USD",
            createdAt: now,
            lineItems: [],
            statusHistory: [],
          },
          tx,
        ),
      );
      const importedRows = await t.db
        .select()
        .from(orderQuestions)
        .where(and(eq(orderQuestions.orderId, importedEditable.id), eq(orderQuestions.stageKey, stage0Key)));
      expect(importedRows).toHaveLength(2);
      const importAudits = h.audit.events.slice(auditsBeforeImport).filter((e) => e.eventName === "order.questions.phase_applied");
      expect(importAudits).toHaveLength(1);
      expect(importAudits[0]!.attributes).toEqual({
        stage_key: stage0Key,
        workflow_version_number: bound.versionNumber,
        trigger: "import",
      });
      expect(importAudits[0]!.safeCounts).toEqual({ applied: 2, skipped: 0 });

      const auditsBeforeRoImport = h.audit.events.length;
      const importedReadOnly = await t.db.transaction((tx) =>
        mod.importOrder(
          {
            importId: ulid(Date.now()),
            sourceInstallationId: "src-inst-1",
            sourceOrderPublicId: ulid(Date.now()),
            targetOwnerUserId: customer.id,
            projectName: "Poseidon Greene ReadOnly",
            statusKey: stage0Status,
            editable: false,
            subtotalMinor: 5000,
            totalMinor: 5000,
            currency: "USD",
            createdAt: now,
            lineItems: [],
            statusHistory: [],
          },
          tx,
        ),
      );
      const roRows = await t.db
        .select()
        .from(orderQuestions)
        .where(eq(orderQuestions.orderId, importedReadOnly.id));
      expect(roRows).toHaveLength(0);
      expect(h.audit.events.slice(auditsBeforeRoImport).filter((e) => e.eventName === "order.questions.phase_applied")).toHaveLength(0);

      // 6. Working-state rule (N-26j) & real-DB concurrent race test on MySQL.
      const order2PublicId = ulid(Date.now());
      const [order2] = await t.db
        .insert(orders)
        .values({
          publicId: order2PublicId,
          reference: order2PublicId,
          projectName: "Hera Greene Packet",
          ownerUserId: customer.id,
          workflowVersionId: ver!.id,
          statusKey: stage0Status,
          lockState: "imported_read_only",
          subtotalMinor: 100,
          totalMinor: 100,
          currency: "USD",
        })
        .$returningId();
      await t.db.insert(orderPhaseLocks).values({
        orderId: order2!.id,
        workflowVersionId: ver!.id,
        phaseKey: stage0Key,
        state: "locked",
        lockedAt: now,
        lockedFromStatus: stage0Status,
        createdAt: now,
        updatedAt: now,
      });
      const lockedPhaseRes = await t.db.transaction((tx) =>
        applyPhaseTemplatesInTx(
          tx,
          { crypto: h.deps.crypto, clock: h.deps.clock, audit: h.deps.audit },
          { orderId: order2!.id, orderPublicId: order2PublicId, bound, statusKey: stage0Status, lockState: "none", trigger: "reopen", canceled: false },
        ),
      );
      expect(lockedPhaseRes).toEqual({ applied: 0, skipped: 0 });
      await t.db.update(orderPhaseLocks).set({ state: "unlocked" }).where(eq(orderPhaseLocks.orderId, order2!.id));
      await t.db.update(orders).set({ lockState: "none" }).where(eq(orders.id, order2!.id));
      await t.db.insert(orderStageProgress).values({
        orderId: order2!.id,
        workflowVersionId: ver!.id,
        stageKey: stage0Key,
        state: "reopened",
        openedAt: now,
        createdAt: now,
        updatedAt: now,
      });

      const auditsBeforeRace = h.audit.events.length;
      const [raceA, raceB] = await Promise.all([
        t.db.transaction((tx) =>
          applyPhaseTemplatesInTx(
            tx,
            { crypto: h.deps.crypto, clock: h.deps.clock, audit: h.deps.audit },
            { orderId: order2!.id, orderPublicId: order2PublicId, bound, statusKey: stage0Status, lockState: "none", trigger: "reopen", canceled: false },
          ),
        ),
        t.db.transaction((tx) =>
          applyPhaseTemplatesInTx(
            tx,
            { crypto: h.deps.crypto, clock: h.deps.clock, audit: h.deps.audit },
            { orderId: order2!.id, orderPublicId: order2PublicId, bound, statusKey: stage0Status, lockState: "none", trigger: "reopen", canceled: false },
          ),
        ),
      ]);
      // LD-26-1: order-row FOR UPDATE lock serializes both transactions deterministically without InnoDB 1213 deadlock.
      const sortedRace = [raceA, raceB].sort((a, b) => b.applied - a.applied);
      expect(sortedRace).toEqual([
        { applied: 2, skipped: 0 },
        { applied: 0, skipped: 2 },
      ]);
      const raceRows = await t.db
        .select()
        .from(orderQuestions)
        .where(and(eq(orderQuestions.orderId, order2!.id), eq(orderQuestions.stageKey, stage0Key)));
      expect(raceRows).toHaveLength(2);
      const raceAudits = h.audit.events
        .slice(auditsBeforeRace)
        .filter((e) => e.eventName === "order.questions.phase_applied" && e.resource?.publicId === order2PublicId);
      expect(raceAudits).toHaveLength(1);

      // LD-26-1 third case: prove applyPhaseTemplatesInTx acquires the orders row FOR UPDATE lock.
      let releaseHolder!: () => void;
      const holderReady = new Promise<void>((resolve) => {
        // resolved inside the holder transaction after FOR UPDATE succeeds
        releaseHolder = resolve;
      });
      let commitHolder!: () => void;
      const waitForCommit = new Promise<void>((resolve) => {
        commitHolder = resolve;
      });
      const holderTx = t.db.transaction(async (lockTx) => {
        await lockTx.select({ id: orders.id }).from(orders).where(eq(orders.id, order2!.id)).limit(1).for("update");
        releaseHolder();
        await waitForCommit;
      });
      await holderReady;

      let blockedResolved = false;
      const blockedCall = t.db
        .transaction((tx) =>
          applyPhaseTemplatesInTx(
            tx,
            { crypto: h.deps.crypto, clock: h.deps.clock, audit: h.deps.audit },
            { orderId: order2!.id, orderPublicId: order2PublicId, bound, statusKey: stage0Status, lockState: "none", trigger: "reopen", canceled: false },
          ),
        )
        .then((res) => {
          blockedResolved = true;
          return res;
        });

      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(blockedResolved).toBe(false);
      commitHolder();
      await holderTx;
      const afterUnlock = await blockedCall;
      expect(afterUnlock).toEqual({ applied: 0, skipped: 2 });

      // Vanished order fails with ORDER_NOT_FOUND rather than returning silently.
      await expect(
        t.db.transaction((tx) =>
          applyPhaseTemplatesInTx(
            tx,
            { crypto: h.deps.crypto, clock: h.deps.clock, audit: h.deps.audit },
            { orderId: 999_999_999, orderPublicId: ulid(), bound, statusKey: stage0Status, lockState: "none", trigger: "reopen", canceled: false },
          ),
        ),
      ).rejects.toMatchObject({ code: "NOT_FOUND", reasonCode: "ORDER_NOT_FOUND" });
    } finally {
      await t.cleanup();
    }
  });
});
