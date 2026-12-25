/** D4: pinned-phase questions. The order-row lock serializes writes and progression across both features. */
import { alias } from "drizzle-orm/mysql-core";
import { and, asc, count, desc, eq, isNull, lt, notExists } from "drizzle-orm";
import { MAX_STAGE_TEMPLATE_QUESTIONS, normalizePlainQuestionText } from "../../../shared/workflowStages.js";
import { conflict, notFound, validation } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import type { AuditEmitter, Clock, DbOrTx, FieldCrypto, SessionPrincipal, Tx } from "../../core/types.js";
import { users } from "../identity/schema.js";
import { lockBlocks, ORDER_NOT_FOUND } from "./policy.js";
import { canCustomerAnswer, createPhaseWorkAccess, stageNotOpen, type PhaseRef, type QuestionsDeps } from "./questionsAccess.js";
import { orderQuestionAnswers as answers, orderQuestions as questions } from "./questionsSchema.js";
import { orderPhaseLocks, orders, orderStageProgress } from "./schema.js";
import { stageIndexOfStatus, stageModelOf } from "./stageModel.js";
import type { BoundWorkflow } from "./workflows.js";
import { findState } from "./workflowTypes.js";

export const MAX_STAGE_QUESTIONS = 40;
export const MAX_ANSWER_VERSION = 1_000;
export const MAX_QUESTION_PROMPT_LENGTH = 2_000;
export const MAX_QUESTION_ANSWER_LENGTH = 8_000;
const HISTORY_PAGE_SIZE = 10;
const TEMPLATE_UNIQUE_INDEX = "order_questions_template_uq";
type QuestionRef = PhaseRef & { questionId: string };
const answerActor = alias(users, "question_answer_actor");
const askActor = alias(users, "question_ask_actor");
const withdrawActor = alias(users, "question_withdraw_actor");
const newerAnswer = alias(answers, "newer_question_answer");

export const promptAad = (id: string) => `order_questions.prompt:${id}`;
export const answerAad = (id: string) => `order_question_answers.body:${id}`;

export function normalizeQuestionText(text: string, field: "prompt" | "body") {
  const max = field === "prompt" ? MAX_QUESTION_PROMPT_LENGTH : MAX_QUESTION_ANSWER_LENGTH;
  const cleaned = normalizePlainQuestionText(text, max);
  if (cleaned === null) {
    throw validation("QUESTION_TEXT_INVALID", `Enter between 1 and ${max.toLocaleString("en-US")} characters of plain text.`, { field });
  }
  return cleaned;
}

/**
 * Increment 26 (L-26b, N-26f): returns true ONLY for MySQL duplicate-entry errors (errno 1062 / ER_DUP_ENTRY)
 * naming the phase-template unique index `order_questions_template_uq`. Any other 1062 (such as `public_id`) or
 * non-1062 database error returns false so the caller rethrows and rolls back the enclosing transaction.
 */
export function isTemplateDuplicateError(error: unknown): boolean {
  const candidates: unknown[] = [error];
  if (error && typeof error === "object" && "cause" in error) {
    candidates.push((error as { cause?: unknown }).cause);
  }
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") continue;
    const rec = candidate as { errno?: unknown; code?: unknown; sqlMessage?: unknown; message?: unknown };
    const isDup = rec.errno === 1062 || rec.code === "ER_DUP_ENTRY";
    if (!isDup) continue;
    const msg = typeof rec.sqlMessage === "string" ? rec.sqlMessage : typeof rec.message === "string" ? rec.message : "";
    if (msg.includes(TEMPLATE_UNIQUE_INDEX)) return true;
  }
  return false;
}

export interface ApplyPhaseTemplatesDeps {
  crypto: FieldCrypto;
  clock: Clock;
  audit: AuditEmitter;
}

export type PhaseTemplatesTrigger = "create" | "import" | "transition" | "reopen" | "review";

export interface ApplyPhaseTemplatesInput {
  orderId: number;
  orderPublicId: string;
  bound: BoundWorkflow;
  statusKey: string;
  lockState: string;
  /** Which runtime path triggered template application (recorded in audit attributes, N-26v). */
  trigger: PhaseTemplatesTrigger;
  /** True when the status is classified as canceled by `isCanceledStatus` (N-26t, N-26y; required at every call site). */
  canceled: boolean;
  /** Optional explicit stage key (used by in-place phase reopen). Defaults to the stage mapped to `statusKey`. */
  stageKey?: string;
}

export interface ApplyPhaseTemplatesResult {
  applied: number;
  skipped: number;
}

/**
 * Increment 26 (W4, L-26b, L-26f, N-26f, N-26j, N-26t, N-26u, N-26v, LD-26-1): single helper that materializes
 * workflow-defined phase question templates into `order_questions` inside the caller's transaction.
 *
 * - Serializes concurrent template writes itself by locking the target `orders` row `FOR UPDATE` as its first
 *   database statement after the pure early returns (re-locking a row the caller already holds is a no-op; a
 *   missing order fails with `ORDER_NOT_FOUND` rather than returning silently).
 * - Runs only for format-3 workflows (`!model.derived`) on unlocked orders (`lockState === "none"`),
 *   in a non-terminal, non-canceled status (`statusDef.kind !== "terminal" && !input.canceled`),
 *   on an unlocked phase in a working state (`"open"` or `"reopened"`).
 * - Idempotent via `order_questions_template_uq`: existing rows (including withdrawn ones) are skipped by index name;
 *   any other DB error propagates and aborts the transaction.
 * - Emits one `order.questions.phase_applied` audit event when `applied > 0` and sends zero per-question notifications.
 */
export async function applyPhaseTemplatesInTx(
  tx: Tx,
  deps: ApplyPhaseTemplatesDeps,
  input: ApplyPhaseTemplatesInput,
): Promise<ApplyPhaseTemplatesResult> {
  if (input.lockState !== "none") return { applied: 0, skipped: 0 };
  if (input.canceled) return { applied: 0, skipped: 0 };
  const model = stageModelOf(input.bound.definition);
  if (model.derived) return { applied: 0, skipped: 0 };
  const statusDef = findState(input.bound.definition, input.statusKey);
  if (!statusDef || statusDef.kind === "terminal") {
    return { applied: 0, skipped: 0 };
  }
  const toIndex = input.stageKey
    ? model.stages.findIndex((candidate) => candidate.key === input.stageKey)
    : stageIndexOfStatus(model, input.statusKey);
  if (toIndex < 0) return { applied: 0, skipped: 0 };
  const stage = model.stages[toIndex]!;
  if (!stage.questions?.length) return { applied: 0, skipped: 0 };

  // LD-26-1: enforce order-row serialization inside the helper itself so concurrent callers cannot deadlock on
  // `order_questions_template_uq` gap locks; re-locking an already-held row in the same tx is a no-op.
  const [lockedOrder] = await tx
    .select({ id: orders.id })
    .from(orders)
    .where(eq(orders.id, input.orderId))
    .limit(1)
    .for("update");
  if (!lockedOrder) throw ORDER_NOT_FOUND();

  const [activeLock] = await tx
    .select({ id: orderPhaseLocks.id })
    .from(orderPhaseLocks)
    .where(and(eq(orderPhaseLocks.orderId, input.orderId), eq(orderPhaseLocks.phaseKey, stage.key), eq(orderPhaseLocks.state, "locked")))
    .limit(1);
  if (activeLock) return { applied: 0, skipped: 0 };

  const [progress] = await tx
    .select({ state: orderStageProgress.state })
    .from(orderStageProgress)
    .where(
      and(
        eq(orderStageProgress.orderId, input.orderId),
        eq(orderStageProgress.workflowVersionId, input.bound.versionId),
        eq(orderStageProgress.stageKey, stage.key),
      ),
    )
    .limit(1);
  if (progress && progress.state !== "open" && progress.state !== "reopened") {
    return { applied: 0, skipped: 0 };
  }

  let applied = 0;
  let skipped = 0;
  for (const template of stage.questions) {
    const askedAt = deps.clock.now();
    const questionId = ulid(askedAt.getTime());
    try {
      // N-26u: On MySQL / InnoDB, a duplicate-key error (errno 1062 / ER_DUP_ENTRY) rolls back only this single
      // INSERT statement and leaves the enclosing transaction active and usable without needing a savepoint.
      await tx.insert(questions).values({
        publicId: questionId,
        orderId: input.orderId,
        workflowVersionId: input.bound.versionId,
        stageKey: stage.key,
        templateKey: template.key,
        promptEnc: deps.crypto.encrypt(template.prompt, promptAad(questionId)),
        required: template.required,
        askedByUserId: null,
        askedAt,
      });
      applied += 1;
    } catch (error) {
      if (isTemplateDuplicateError(error)) {
        skipped += 1;
      } else {
        throw error;
      }
    }
  }

  if (applied > 0) {
    await deps.audit.record(
      {
        category: "business",
        eventName: "order.questions.phase_applied",
        action: "create",
        outcome: "completed",
        actor: { role: "system" },
        resource: { type: "order", publicId: input.orderPublicId },
        attributes: {
          stage_key: stage.key,
          workflow_version_number: input.bound.versionNumber,
          trigger: input.trigger,
        },
        safeCounts: { applied, skipped },
      },
      tx,
    );
  }
  return { applied, skipped };
}

const inPhase = (orderId: number, workflowVersionId: number, stageKey: string) =>
  and(eq(questions.orderId, orderId), eq(questions.workflowVersionId, workflowVersionId), eq(questions.stageKey, stageKey));

/** Same pinned phase scope for progression and attention. Optional questions need not affect attention. */
export async function hasUnansweredStageQuestions(orderId: number, workflowVersionId: number, stageKey: string, db: DbOrTx, requiredOnly = true) {
  const [missing] = await db.select({ id: questions.id }).from(questions).where(and(
    inPhase(orderId, workflowVersionId, stageKey), requiredOnly ? eq(questions.required, true) : undefined, isNull(questions.withdrawnAt),
    notExists(db.select({ id: answers.id }).from(answers).where(eq(answers.questionId, questions.id))),
  )).limit(1);
  return Boolean(missing);
}

/** Must run in the same transaction, under the same order-row lock, as `next` or `submit`. */
export async function assertStageQuestionsAnswered(orderId: number, workflowVersionId: number, stageKey: string, tx: Tx) {
  if (await hasUnansweredStageQuestions(orderId, workflowVersionId, stageKey, tx)) {
    throw conflict("QUESTIONS_UNANSWERED", "Answer the required questions before continuing.");
  }
}

export function createQuestionsService(deps: QuestionsDeps) {
  const resolve = createPhaseWorkAccess(deps);
  const actor = (principal: SessionPrincipal) => ({ userId: principal.userId, role: principal.role });
  async function findQuestion(db: DbOrTx, orderId: number, versionId: number, ref: QuestionRef, activeOnly = false) {
    const [row] = await db.select({ id: questions.id, withdrawnAt: questions.withdrawnAt }).from(questions).where(and(
      inPhase(orderId, versionId, ref.stageKey), eq(questions.publicId, ref.questionId),
      activeOnly ? isNull(questions.withdrawnAt) : undefined,
    )).limit(1);
    if (!row) throw notFound("QUESTION_NOT_FOUND");
    return row;
  }
  function visibleAnswer(row: { publicId: string; bodyEnc: string; version: number; answeredAt: Date }) {
    return { version: row.version, body: deps.crypto.decrypt(row.bodyEnc, answerAad(row.publicId)), answeredAt: row.answeredAt };
  }
  async function listQuestions(db: DbOrTx, orderId: number, versionId: number, stageKey: string, staff: boolean) {
    return db.select({
      questionPublicId: questions.publicId, promptEnc: questions.promptEnc, required: questions.required,
      templateKey: questions.templateKey, askedByUserId: questions.askedByUserId,
      askedAt: questions.askedAt, withdrawnAt: questions.withdrawnAt, askedByPublicId: askActor.publicId,
      withdrawnByPublicId: withdrawActor.publicId,
      answer: { publicId: answers.publicId, bodyEnc: answers.bodyEnc, version: answers.version, answeredAt: answers.answeredAt },
      answeredByPublicId: answerActor.publicId,
    }).from(questions)
      .leftJoin(answers, and(eq(answers.questionId, questions.id), notExists(
        db.select({ id: newerAnswer.id }).from(newerAnswer)
          .where(and(eq(newerAnswer.questionId, answers.questionId), lt(answers.version, newerAnswer.version))),
      )))
      .leftJoin(askActor, eq(questions.askedByUserId, askActor.id))
      .leftJoin(withdrawActor, eq(questions.withdrawnByUserId, withdrawActor.id))
      .leftJoin(answerActor, eq(answers.answeredByUserId, answerActor.id))
      .where(and(inPhase(orderId, versionId, stageKey), staff ? undefined : isNull(questions.withdrawnAt)))
      .orderBy(asc(questions.id)).limit(MAX_STAGE_QUESTIONS + MAX_STAGE_TEMPLATE_QUESTIONS);
  }
  type ListedQuestion = Awaited<ReturnType<typeof listQuestions>>[number];
  function customerProjection(row: ListedQuestion) {
    return {
      questionId: row.questionPublicId, prompt: deps.crypto.decrypt(row.promptEnc, promptAad(row.questionPublicId)),
      required: row.required, askedAt: row.askedAt, latestAnswer: row.answer ? visibleAnswer(row.answer) : null,
    };
  }

  return {
    async customerList(principal: SessionPrincipal, input: PhaseRef) {
      return deps.db.transaction(async (tx) => {
        const { view, stage } = await resolve(principal, input, "customer", tx);
        const rows = await listQuestions(tx, view.id, view.workflowVersionId, input.stageKey, false);
        return { canAnswer: canCustomerAnswer(view, stage), questions: rows.map(customerProjection) };
      });
    },
    async list(principal: SessionPrincipal, input: PhaseRef) {
      return deps.db.transaction(async (tx) => {
        const { view, stage } = await resolve(principal, input, "staff", tx);
        const rows = await listQuestions(tx, view.id, view.workflowVersionId, input.stageKey, true);
        return {
          canManage: stage.answersEnabled && stage.staffQuestionsWritable && !lockBlocks(view.lockState, true, "order"),
          questions: rows.map((row) => {
            const projection = customerProjection(row);
            const askedBy = row.askedByUserId === null
              ? ({ kind: "workflow" } as const)
              : ({ kind: "staff", publicId: row.askedByPublicId } as const);
            return {
              ...projection,
              templateKey: row.templateKey,
              askedBy,
              askedByPublicId: row.askedByPublicId,
              withdrawnAt: row.withdrawnAt,
              withdrawnByPublicId: row.withdrawnByPublicId,
              latestAnswer: projection.latestAnswer ? { ...projection.latestAnswer, answeredByPublicId: row.answeredByPublicId } : null,
            };
          }),
        };
      });
    },
    async ask(principal: SessionPrincipal, input: PhaseRef & { prompt: string; required: boolean }) {
      const prompt = normalizeQuestionText(input.prompt, "prompt");
      return deps.db.transaction(async (tx) => {
        const { view, stage } = await resolve(principal, input, "staff", tx, true);
        if (!stage.answersEnabled || !stage.staffQuestionsWritable) throw stageNotOpen();
        // Increment 26 (L-26c): the 40-question cap applies only to staff ad-hoc questions (`template_key IS NULL`).
        const [total] = await tx.select({ count: count() }).from(questions)
          .where(and(inPhase(view.id, view.workflowVersionId, input.stageKey), isNull(questions.templateKey)));
        if (!total || total.count >= MAX_STAGE_QUESTIONS) throw conflict("QUESTION_LIMIT_REACHED", "This phase has reached its question limit.");
        const askedAt = deps.clock.now();
        const questionId = ulid(askedAt.getTime());
        await tx.insert(questions).values({
          publicId: questionId, orderId: view.id, workflowVersionId: view.workflowVersionId, stageKey: input.stageKey,
          promptEnc: deps.crypto.encrypt(prompt, promptAad(questionId)), required: input.required,
          askedByUserId: principal.userId, askedAt,
        });
        await deps.refreshAttentionInTx(view.id, tx);
        await deps.audit.record({
          category: "business", eventName: "order.question.asked", action: "create", outcome: "completed",
          actor: actor(principal), resource: { type: "order", publicId: view.publicId },
          attributes: { stage_key: input.stageKey, question_public_id: questionId, required: input.required },
        }, tx);
        return { questionId };
      });
    },
    async withdraw(principal: SessionPrincipal, input: QuestionRef) {
      return deps.db.transaction(async (tx) => {
        const { view, stage } = await resolve(principal, input, "staff", tx, true);
        if (!stage.answersEnabled || !stage.staffQuestionsWritable) throw stageNotOpen();
        const question = await findQuestion(tx, view.id, view.workflowVersionId, input);
        if (question.withdrawnAt) return { changed: false };
        await tx.update(questions).set({ withdrawnByUserId: principal.userId, withdrawnAt: deps.clock.now() }).where(eq(questions.id, question.id));
        await deps.refreshAttentionInTx(view.id, tx);
        await deps.audit.record({
          category: "business", eventName: "order.question.withdrawn", action: "update", outcome: "completed",
          actor: actor(principal), resource: { type: "order", publicId: view.publicId },
          attributes: { stage_key: input.stageKey, question_public_id: input.questionId },
        }, tx);
        return { changed: true };
      });
    },
    async answer(principal: SessionPrincipal, input: QuestionRef & { body: string; expectedVersion: number }) {
      const body = normalizeQuestionText(input.body, "body");
      return deps.db.transaction(async (tx) => {
        const { view } = await resolve(principal, input, "customer", tx, true);
        const question = await findQuestion(tx, view.id, view.workflowVersionId, input, true);
        const [latest] = await tx.select({ version: answers.version }).from(answers)
          .where(eq(answers.questionId, question.id)).orderBy(desc(answers.version)).limit(1);
        const current = latest?.version ?? 0;
        if (current !== input.expectedVersion) throw conflict("QUESTION_ANSWER_VERSION_CHANGED", "This answer changed. Reload it before saving your edit.");
        if (current >= MAX_ANSWER_VERSION) throw conflict("QUESTION_ANSWER_LIMIT_REACHED", "This answer has reached its edit limit.");
        const version = current + 1;
        const answeredAt = deps.clock.now();
        const publicId = ulid(answeredAt.getTime());
        await tx.insert(answers).values({
          publicId, questionId: question.id, version, bodyEnc: deps.crypto.encrypt(body, answerAad(publicId)),
          answeredByUserId: principal.userId, answeredAt,
        });
        await deps.refreshAttentionInTx(view.id, tx);
        await deps.audit.record({
          category: "business", eventName: "order.question.answered", action: "submit", outcome: "completed",
          actor: actor(principal), resource: { type: "order", publicId: view.publicId },
          attributes: { stage_key: input.stageKey, question_public_id: input.questionId, answer_version: version },
        }, tx);
        return { version };
      });
    },
    async history(principal: SessionPrincipal, input: QuestionRef & { beforeVersion?: number }) {
      return deps.db.transaction(async (tx) => {
        const { view } = await resolve(principal, input, "staff", tx);
        const question = await findQuestion(tx, view.id, view.workflowVersionId, input);
        const rows = await tx.select({
          publicId: answers.publicId, version: answers.version, bodyEnc: answers.bodyEnc,
          answeredAt: answers.answeredAt, answeredByPublicId: answerActor.publicId,
        }).from(answers).leftJoin(answerActor, eq(answers.answeredByUserId, answerActor.id))
          .where(and(eq(answers.questionId, question.id), input.beforeVersion ? lt(answers.version, input.beforeVersion) : undefined))
          .orderBy(desc(answers.version)).limit(HISTORY_PAGE_SIZE + 1);
        return {
          answers: rows.slice(0, HISTORY_PAGE_SIZE).map((row) => ({ ...visibleAnswer(row), answeredByPublicId: row.answeredByPublicId })),
          nextBeforeVersion: rows.length > HISTORY_PAGE_SIZE ? rows[HISTORY_PAGE_SIZE - 1]!.version : null,
        };
      });
    },
  };
}
