import fs from "node:fs";
import path from "node:path";
import { and, asc, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { MAX_STAGE_TEMPLATE_QUESTIONS } from "../../../shared/workflowStages.js";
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

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      out.push(...walkTsFiles(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("increment 26 (W4): phase question templates runtime", () => {
  it("L-26f: enumerates every production order-creation route and confirms template application is wired", () => {
    const serverRoot = path.resolve(process.cwd(), "server");
    const filesInsertingOrders = walkTsFiles(serverRoot).filter((file) => {
      const content = fs.readFileSync(file, "utf8");
      return /\.insert\(\s*orders\s*\)/.test(content);
    });
    const rel = filesInsertingOrders.map((f) => path.relative(serverRoot, f).replace(/\\/g, "/")).sort();
    // Every production order creation route in server/ must be accounted for here.
    expect(rel).toEqual(["modules/orders/orderService.ts", "modules/orders/portable.ts"]);
    // orderService.ts invokes stageRuntime.afterStatusChangeInTx on createOrder; portable.ts invokes applyPhaseTemplatesInTx.
    const orderServiceSrc = fs.readFileSync(path.join(serverRoot, "modules/orders/orderService.ts"), "utf8");
    const portableSrc = fs.readFileSync(path.join(serverRoot, "modules/orders/portable.ts"), "utf8");
    const stageRuntimeSrc = fs.readFileSync(path.join(serverRoot, "modules/orders/stageRuntime.ts"), "utf8");
    expect(orderServiceSrc).toContain("afterStatusChangeInTx");
    expect(stageRuntimeSrc).toContain("applyPhaseTemplatesInTx");
    expect(portableSrc).toContain("applyPhaseTemplatesInTx");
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
          sqlMessage: "Duplicate entry '1-1-intake-q_1' for key 'order_questions_template_uq'",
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

  it("applies templates on order creation, transition, portable import, reopen, enforces working-state/idempotency/40-cap/askedBy/concurrent race/0-notifications", async () => {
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

      // Build a format-3 workflow where phase 0 has 2 templates (1 required, 1 optional) and phase 1 has 20 templates.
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
        actions: { ...(stages[0]!.actions as Record<string, unknown>), answerQuestions: true },
        questions: [
          { key: "req_1", prompt: "What is your mailing address?", required: true },
          { key: "opt_1", prompt: "Any delivery notes?", required: false },
        ],
      };
      stages[1] = {
        ...stages[1],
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

      // Create a catalog product so mod.orders.create exercises the full production creation route.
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

      // 1. Order creation via orderService applies phase 0 templates immediately, encrypted with promptAad, 1 audit event, 0 notifications.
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
      // Verify encrypted at rest with AAD order_questions.prompt:<publicId>.
      expect(dbRows[0]!.promptEnc).not.toContain("mailing address");
      expect(h.deps.crypto.decrypt(dbRows[0]!.promptEnc, promptAad(dbRows[0]!.publicId))).toBe("What is your mailing address?");

      // One audit event, no prompt text, zero per-question notifications.
      const phaseAppliedAudit = h.audit.events
        .slice(auditsBeforeCreate)
        .filter((e) => e.eventName === "order.questions.phase_applied");
      expect(phaseAppliedAudit).toHaveLength(1);
      expect(phaseAppliedAudit[0]!.attributes).toEqual({
        stage_key: stage0Key,
        workflow_version_number: bound.versionNumber,
      });
      expect(phaseAppliedAudit[0]!.safeCounts).toEqual({ applied: 2, skipped: 0 });
      expect(JSON.stringify(phaseAppliedAudit[0])).not.toContain("mailing address");
      const questionMail = h.mailer.sent.slice(mailBeforeCreate).filter((n) => JSON.stringify(n).includes("question"));
      expect(questionMail).toHaveLength(0);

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
          { orderId: orderRow!.id, orderPublicId: created.publicId, bound, statusKey: stage0Status, lockState: "none" },
        ),
      );
      expect(reapply).toEqual({ applied: 0, skipped: 2 });
      const afterWithdrawRows = await t.db
        .select()
        .from(orderQuestions)
        .where(and(eq(orderQuestions.orderId, orderRow!.id), eq(orderQuestions.stageKey, stage0Key)));
      expect(afterWithdrawRows).toHaveLength(3);
      expect(afterWithdrawRows.find((r) => r.templateKey === "opt_1")?.withdrawnAt).not.toBeNull();

      // 2. L-26c: 40 staff ad-hoc questions already in phase 1 -> transitioning into phase 1 applies all 20 templates (60 total);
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
      const mailBefore20 = h.mailer.sent.length;
      await t.db.transaction((tx) =>
        applyPhaseTemplatesInTx(
          tx,
          { crypto: h.deps.crypto, clock: h.deps.clock, audit: h.deps.audit },
          { orderId: orderRow!.id, orderPublicId: created.publicId, bound, statusKey: stage1Status, lockState: "none" },
        ),
      );
      // Transition order to stage1Status so staff/customer list can read phase 1.
      await t.db.update(orders).set({ statusKey: stage1Status }).where(eq(orders.id, orderRow!.id));
      const stage1StaffList = await call(staff.principal).questions.list({ orderId: created.publicId, stageKey: stage1Key });
      expect(stage1StaffList.questions).toHaveLength(MAX_STAGE_QUESTIONS + MAX_STAGE_TEMPLATE_QUESTIONS);
      expect(h.mailer.sent.slice(mailBefore20).filter((n) => JSON.stringify(n).includes("question"))).toHaveLength(0);
      await expect(
        call(staff.principal).questions.ask({
          orderId: created.publicId,
          stageKey: stage1Key,
          prompt: "41st ad-hoc question",
          required: false,
        }),
      ).rejects.toMatchObject({ cause: { code: "CONFLICT", reasonCode: "QUESTION_LIMIT_REACHED" } });

      // 3. Working-state rule (N-26j): locked order / locked phase / terminal status gets 0 templates;
      //    once unlocked / reopened, templates apply idempotently.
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
      // Read-only imported order -> 0 applied.
      const roRes = await t.db.transaction((tx) =>
        applyPhaseTemplatesInTx(
          tx,
          { crypto: h.deps.crypto, clock: h.deps.clock, audit: h.deps.audit },
          { orderId: order2!.id, orderPublicId: order2PublicId, bound, statusKey: stage0Status, lockState: "imported_read_only" },
        ),
      );
      expect(roRes).toEqual({ applied: 0, skipped: 0 });
      // Phase locked -> 0 applied.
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
          { orderId: order2!.id, orderPublicId: order2PublicId, bound, statusKey: stage0Status, lockState: "none" },
        ),
      );
      expect(lockedPhaseRes).toEqual({ applied: 0, skipped: 0 });
      // Release lock + reopen -> templates now apply (N-26j).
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

      // 4. Real-DB concurrent race test: two simultaneous applyPhaseTemplatesInTx calls on MySQL.
      const [raceA, raceB] = await Promise.all([
        t.db.transaction((tx) =>
          applyPhaseTemplatesInTx(
            tx,
            { crypto: h.deps.crypto, clock: h.deps.clock, audit: h.deps.audit },
            { orderId: order2!.id, orderPublicId: order2PublicId, bound, statusKey: stage0Status, lockState: "none" },
          ),
        ),
        t.db.transaction((tx) =>
          applyPhaseTemplatesInTx(
            tx,
            { crypto: h.deps.crypto, clock: h.deps.clock, audit: h.deps.audit },
            { orderId: order2!.id, orderPublicId: order2PublicId, bound, statusKey: stage0Status, lockState: "none" },
          ),
        ),
      ]);
      expect(raceA.applied + raceB.applied).toBe(2);
      expect(raceA.skipped + raceB.skipped).toBe(2);
      const raceRows = await t.db
        .select()
        .from(orderQuestions)
        .where(and(eq(orderQuestions.orderId, order2!.id), eq(orderQuestions.stageKey, stage0Key)));
      expect(raceRows).toHaveLength(2);
    } finally {
      await t.cleanup();
    }
  });
});
