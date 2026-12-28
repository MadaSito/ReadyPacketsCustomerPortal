/**
 * Increment 07 (D1/D3/D9): phases-first workflows — `orders.stages.*` procedures and the stage ports other owners
 * call (files, assurance, engagement, portable ops, compliance). See API.md "Increment 07".
 *
 * Rules: the customer works only in the CURRENT stage (open / reopened, not locked); earlier stages are read-only,
 * later stages are `future` (STAGE_NOT_OPEN). Gates and requirements are never bypassed. A status change for a stage
 * is an allowed transition of the pinned version, or an audited administrator override. Every write recalculates
 * progress and attention in the same transaction.
 */
import { and, eq } from "drizzle-orm";
import { roleHasCapability } from "../../../shared/capabilities.js";
import { stageAckHasPolicy, stageAckSource, type StageAckSignature, type StageAckSource, type StageAdminTask, type StageGovernance, type StageUploadIntent, type WorkflowStage } from "../../../shared/workflowStages.js";
import type { StageFileSyncPlan } from "../../../shared/orderStageFileSync.js";
import { conflict, DomainError, forbidden, notFound, validation } from "../../core/errors.js";
import { getRequestContext } from "../../core/requestContext.js";
import { ulid } from "../../core/ids.js";
import type { AuditEmitter, Clock, Db, DbOrTx, FieldCrypto, Logger, SessionPrincipal, Tx } from "../../core/types.js";
import { hasFreshStepUp } from "../../trpc/trpc.js";
import type { ActorCheck } from "./actor.js";
import type { OrderGatePhase, OrderGatesService, PhasePolicyInfo } from "./gates.js";
import type { OrderService } from "./orderService.js";
import { ORDER_NOT_FOUND, orderLocked, type OrderPolicy } from "./policy.js";
import { applyPhaseTemplatesInTx, assertStageQuestionsAnswered } from "./questions.js";
import type { ResolvedQuestionStage } from "./questionsAccess.js";
import type { RequirementsService } from "./requirements.js";
import { sha256Hex } from "./requirements.js";
import { orderNotes, orderPhaseLocks, orders, orderStageProgress, orderWorkflows, type OrderPaymentState } from "./schema.js";
import { isCanceledStatus, type StageProgressRow, type StageRuntime } from "./stageRuntime.js";
import { autoAdvanceTarget, customerChoicesFrom, customerMayNext, customerPhaseStep, customerStepKind, stageAckText, stageIndexOfStatus, stageModelOf, teamAcceptMove, type StageModel } from "./stageModel.js";
import type { OrderAccessView } from "./types.js";
import type { BoundWorkflow, WorkflowService } from "./workflows.js";
import { findState, transitionsFrom, type WorkflowActor } from "./workflowTypes.js";

export interface StagesDeps {
  db: Db;
  clock: Clock;
  audit: AuditEmitter;
  crypto: FieldCrypto;
  logger: Logger;
  policy: OrderPolicy;
  actorCheck: ActorCheck;
  workflows: Pick<WorkflowService, "byVersionId">;
  requirements: Pick<RequirementsService, "assertRequirementsMetInTx" | "forOrder">;
  gates: Pick<OrderGatesService, "assertCustomerMayWork"> & Partial<Pick<OrderGatesService, "attachPhaseView" | "phasePolicy" | "acceptPhaseInTx" | "phaseAcceptance" | "phaseAcceptanceDenied">>;
  /** Increment 10 (D2.3): deduplicated operational alert (warning) when a required phase policy is unavailable. */
  opsAlert?: (input: { dedupKey: string; code: string; title: string; orderPublicId: string }) => Promise<void>;
  orders: Pick<OrderService, "applyStatusInTx" | "notifyStatusChanged">;
  runtime: StageRuntime;
}

export type StageViewState = "future" | "open" | "submitted" | "in_review" | "accepted" | "reopened";

export interface StageWorkspaceStage {
  key: string;
  customerLabel: string;
  staffLabel?: string;
  index: number;
  state: StageViewState;
  completed: boolean;
  locked: boolean;
  viewable: boolean;
  futureReason?: "PREVIOUS_PHASE_OPEN" | "NOT_REACHED";
  progression: WorkflowStage["progression"];
  acknowledgement: StageWorkspaceAcknowledgement;
  contentMarkdown: string | null;
  /** Increment 18 (R15): plain text for "Your decision is needed"; null = the default text. Render as text only. */
  decisionMessage: string | null;
  actions: WorkflowStage["actions"];
  governance: StageGovernance | null;
  adminTasks?: StageAdminTask[];
  submittedAt: string | null;
  review: { outcome: "accepted" | "changes_requested"; note: string | null; at: string } | null;
  canNext: boolean;
  /** Current phase, customer view: "payment" = waiting for payment confirmation, "team" = staff complete it,
   *  "status_action" = finish it with the order's named actions (e.g. Approve / Request changes). */
  waitingOn: "payment" | "team" | "status_action" | null;
  canSubmit: boolean;
  /** Increment 26 (C1 / S4): server-computed permission for the customer to upload a document in this phase now. */
  canUploadDocument: boolean;
  canReview: boolean;
  canReopen: boolean;
  /** Lead ruling (fd47cee6), staff view: "Request changes" on this phase reopens it for the customer (current phase,
   *  no lock). False = the phase stays with the team and, when locked, an administrator must reopen it. */
  requestChangesReopens?: boolean;
  /** Changes were requested on a locked phase: it waits for an administrator's reopen (attention reason `reopen_needed`). */
  reopenNeeded?: boolean;
}

/** Increment 10 (D2.3): `policyDocument` (not `policy`, which is the None / Optional / Required setting). */
export interface StageWorkspaceAcknowledgement {
  policy: WorkflowStage["acknowledgement"]["policy"];
  /** The note (source message or both); null when policy is none or the source is policy only. */
  message: string | null;
  textSha256: string | null;
  /** "message" for every phase without a policy (and when policy is none). */
  source: StageAckSource;
  policyDocument: { policyPublicId: string; signatureMode: StageAckSignature } | null;
  /**
   * Once a policy was accepted on submit (else null). Title, version and `acceptedAt` come from the acceptance row
   * (receipt); `acceptancePublicId` for the owner and staff only. The phase's submit time is `submittedAt`.
   */
  evidence: { acceptancePublicId?: string; policyTitle: string | null; versionNumber: number; acceptedAt: string } | null;
}

export interface StageWorkspace {
  orderId: string;
  version: number;
  workflowFormat: 1 | 2 | 3;
  derived: boolean;
  progress: { percent: number; canceled: boolean; currentIndex: number; total: number; currentLabel: string | null };
  currentStageKey: string | null;
  orderLocked: boolean;
  /**
   * Increment 18 (R8): the phase after the current one, so the customer button can read "Continue to the next phase"
   * (`opensImmediately`) or "Open phase N"; null when the current phase is the last one (the only case for
   * the final-phase wording), or when there is no current phase (finished or canceled order). `number` is 1-based.
   * `opensImmediately` = finishing the current phase moves the order straight into the next phase through an allowed
   * customer transition, with no staff review or status change in between (the same rule Next / Submit apply).
   */
  next: StageWorkspaceNext | null;
  stages: StageWorkspaceStage[];
  /**
   * QA Case 8 (locked phase + status requirement): how many acknowledgements of the order's CURRENT status this viewer
   * can accept now (`orders.requirements.forOrder` → `canAccept`). Accepting one is not a phase edit, so this is
   * independent of the phase state, lock and `waitingOn`. Always 0 for staff, read-only viewers and blocked orders.
   * The client shows "Complete these items before continuing" from this field, never from workflow settings.
   * Set by `orders.stages.workspace`; required in the type, and the base workspace answers 0 before it is filled.
   */
  customerAcknowledgementsPending: number;
}

export interface StageWorkspaceNext {
  number: number;
  label: string;
  opensImmediately: boolean;
}

const actorOf = (principal: SessionPrincipal) => ({ userId: principal.userId, role: principal.role });
const staleVersion = () => conflict("STALE_VERSION", "This order was changed by someone else. Reload and try again.");
const stageNotFound = () => notFound("STAGE_NOT_FOUND");
const stageNotOpen = () => conflict("STAGE_NOT_OPEN", "This phase is not open yet. Finish the current phase first.");
const stageLocked = () => new DomainError("FORBIDDEN", "STAGE_LOCKED", "This phase is locked. Ask our team to reopen it if something needs to change.");
const stageActionOff = () => conflict("STAGE_ACTION_OFF", "This action is not available in this phase.");
const isStaffSide = (view: Pick<OrderAccessView, "accessRole">) => view.accessRole === "staff" || view.accessRole === "admin";
const workingStates = new Set<StageViewState>(["open", "reopened"]);
/** Review L-S3 (b): the refusals an automatic phase move may meet and absorb (the accept or submit stands). */
export const AUTOMATIC_MOVE_REFUSALS: ReadonlySet<string> = new Set([
  "ORDER_ACCEPTANCE_REQUIRED", // compliance: the owner's acceptance of the current policy is missing
  "AGREEMENT_REQUIRED", // gates.ts: the order agreement is not accepted
  "ORDER_GATES_UNAVAILABLE", // gates.ts: the gate check could not run (fails closed)
  "REQUIREMENTS_UNMET", // requirements.ts: uploads, acknowledgements or documents of the status are missing
]);
/** Strict `orders.stages.submit` / `next` input (D2.3 adds `policyAck`). */
export interface StageSubmitInput {
  orderId: string;
  stageKey: string;
  expectedVersion: number;
  ack?: { accepted: true; textSha256: string };
  policyAck?: { policyVersionId: string; textSha256: string; typedName?: string };
}
const POLICY_UNAVAILABLE_MESSAGE = "This phase cannot be submitted right now. Our team has been told.";

/** Thrown inside the submit transaction; the alert is raised after the rollback, then the error is rethrown. */
class PhasePolicyUnavailable extends DomainError {
  constructor(readonly workflowVersionId: number, readonly stageKey: string, readonly stageLabel: string, readonly workflowId: number, readonly orderPublicId: string) {
    super("CONFLICT", "POLICY_UNAVAILABLE", POLICY_UNAVAILABLE_MESSAGE);
  }
}

/** Normalised acknowledgement settings of a pinned phase (absent fields = today's behaviour). */
export function phaseAckSettings(stage: Pick<WorkflowStage, "acknowledgement">): OrderGatePhase["acknowledgement"] {
  const ack = stage.acknowledgement;
  const withPolicy = stageAckHasPolicy(ack);
  return {
    policy: ack.policy,
    source: ack.policy === "none" ? "message" : stageAckSource(ack),
    policyPublicId: withPolicy ? (ack.policyPublicId ?? null) : null,
    signatureMode: withPolicy ? (ack.signatureMode ?? "checkbox") : "checkbox",
  };
}

function staffActor(principal: SessionPrincipal): WorkflowActor {
  return principal.role === "admin" ? "admin" : "staff";
}

export function createStagesService(deps: StagesDeps) {
  const { runtime } = deps;

  /* ------------------------------------------------------------------------------------------ projection */

  interface Projection {
    model: StageModel;
    rows: StageProgressRow[];
    lockedKeys: Set<string>;
    currentIndex: number;
    canceled: boolean;
  }

  async function project(db: DbOrTx, view: Pick<OrderAccessView, "id" | "statusKey" | "workflowVersionId">, bound: BoundWorkflow, forUpdate = false): Promise<Projection> {
    const model = stageModelOf(bound.definition);
    const rows = model.derived ? [] : await runtime.progressRows(db, view.id, view.workflowVersionId, forUpdate);
    const locks = await db.select({ phaseKey: orderPhaseLocks.phaseKey, state: orderPhaseLocks.state }).from(orderPhaseLocks).where(eq(orderPhaseLocks.orderId, view.id));
    const lookup = await runtime.statusLookup(db, bound, view.statusKey);
    return {
      model,
      rows,
      lockedKeys: new Set(model.derived ? [] : locks.filter((row) => row.state === "locked").map((row) => row.phaseKey)),
      currentIndex: stageIndexOfStatus(model, view.statusKey),
      canceled: isCanceledStatus(view.statusKey, lookup),
    };
  }

  function stateAt(projection: Projection, index: number): StageViewState {
    const stage = projection.model.stages[index]!;
    const row = projection.rows.find((candidate) => candidate.stageKey === stage.key);
    if (row && (row.state !== "accepted" || index <= projection.currentIndex || projection.currentIndex < 0)) return row.state;
    if (projection.currentIndex < 0) return "future";
    if (index < projection.currentIndex) return "accepted";
    if (index === projection.currentIndex) return "open";
    return "future";
  }

  function isViewable(projection: Projection, index: number): boolean {
    const key = projection.model.stages[index]!.key;
    return (projection.currentIndex >= 0 && index <= projection.currentIndex) || projection.rows.some((row) => row.stageKey === key);
  }

  function findStage(projection: Projection, stageKey: string): { stage: WorkflowStage; index: number } {
    const index = projection.model.stages.findIndex((stage) => stage.key === stageKey);
    if (index < 0) throw stageNotFound();
    return { stage: projection.model.stages[index]!, index };
  }

  async function loadOrderRow(db: DbOrTx, orderPublicId: string, forUpdate: boolean) {
    const query = db.select().from(orders).where(eq(orders.publicId, orderPublicId)).limit(1);
    const [row] = forUpdate ? await query.for("update") : await query;
    if (!row) throw ORDER_NOT_FOUND();
    return row;
  }

  async function bumpVersion(tx: Tx, orderId: number, version: number): Promise<number> {
    const result = await tx.update(orders).set({ version: version + 1, updatedAt: deps.clock.now() }).where(and(eq(orders.id, orderId), eq(orders.version, version)));
    const affected = (result as unknown as [{ affectedRows?: number }])[0]?.affectedRows ?? (result as unknown as { affectedRows?: number }).affectedRows;
    if (affected !== 1) throw staleVersion();
    return version + 1;
  }

  async function progressRow(tx: Tx, orderId: number, workflowVersionId: number, stage: WorkflowStage): Promise<StageProgressRow> {
    const rows = await runtime.progressRows(tx, orderId, workflowVersionId, true);
    const existing = rows.find((row) => row.stageKey === stage.key);
    if (existing) return existing;
    await runtime.openStage(tx, orderId, workflowVersionId, stage, rows);
    const [created] = await runtime.progressRows(tx, orderId, workflowVersionId, true).then((list) => list.filter((row) => row.stageKey === stage.key));
    return created!;
  }

  async function insertNote(tx: Tx, orderId: number, principal: SessionPrincipal, visibility: "customer" | "internal", body: string): Promise<string> {
    const publicId = ulid(deps.clock.now().getTime());
    await tx.insert(orderNotes).values({
      publicId,
      orderId,
      authorUserId: principal.userId,
      authorRole: principal.role,
      visibility,
      bodyEnc: deps.crypto.encrypt(body, `order_notes.body:${publicId}`),
      createdAt: deps.clock.now(),
    });
    return publicId;
  }

  async function noteBody(db: DbOrTx, publicId: string | null): Promise<string | null> {
    if (!publicId) return null;
    const [row] = await db.select({ bodyEnc: orderNotes.bodyEnc, visibility: orderNotes.visibility }).from(orderNotes).where(eq(orderNotes.publicId, publicId)).limit(1);
    if (!row || row.visibility !== "customer") return null;
    try {
      return deps.crypto.decrypt(row.bodyEnc, `order_notes.body:${publicId}`);
    } catch {
      return null;
    }
  }

  /** The first allowed transition (for `actor`) from the current status into one of `targets`, in target order. */
  function pickTransition(bound: BoundWorkflow, fromStatus: string, actor: WorkflowActor, targets: readonly string[]): string | null {
    const allowed = new Set(transitionsFrom(bound.definition, fromStatus, actor).map((transition) => transition.to));
    return targets.find((target) => target !== fromStatus && allowed.has(target)) ?? null;
  }

  /**
   * Review L-S1: an automatic move (after a submit or a team accept) runs in a savepoint. A domain refusal (an
   * acceptance gate, a requirement) rolls back only the move: the submit or the accept stands, the status stays, and
   * the refusal is logged and returned for the audit event. The customer's choice is then offered as usual.
   * Review L-S3 (b): only `AUTOMATIC_MOVE_REFUSALS` count as a refusal. Any other error (a stale version, a missing
   * transition, an outage such as FILES_UNAVAILABLE, a bug) propagates and rolls back the submit or accept with it:
   * the outcome is unknown, so nothing is half-recorded and the caller sees the error and can retry.
   */
  async function tryAutomaticMove(
    tx: Tx,
    orderPublicId: string,
    input: Parameters<StagesDeps["orders"]["applyStatusInTx"]>[1],
  ): Promise<{ moved: Awaited<ReturnType<StagesDeps["orders"]["applyStatusInTx"]>> | null; refusedReason: string | null }> {
    try {
      const moved = await tx.transaction((savepoint) => deps.orders.applyStatusInTx(savepoint as Tx, input));
      return { moved, refusedReason: null };
    } catch (error) {
      // Review L-S3 (b): only the expected refusals are absorbed; anything else fails the whole step (see the doc above).
      if (!(error instanceof DomainError) || !AUTOMATIC_MOVE_REFUSALS.has(error.reasonCode)) throw error;
      deps.logger.warn("automatic phase move refused", { orderPublicId, toStatus: input.toStatus, reasonCode: error.reasonCode, moveReason: input.reasonCode });
      return { moved: null, refusedReason: error.reasonCode };
    }
  }

  /** Statuses an order may move to when `stage` is done: the next stage's statuses (in order). */
  function nextStageTargets(model: StageModel, index: number): string[] {
    return model.stages[index + 1]?.statusKeys ?? [];
  }

  /** R8: finishing stage `index` (Next, or Submit without a team review) moves the order straight into the next phase. */
  function nextOpensImmediately(bound: BoundWorkflow, statusKey: string, model: StageModel, index: number, target = index + 1): boolean {
    const stage = model.stages[index];
    if (!stage || !model.stages[target]) return false;
    if ((stage.progression === "submit_lock" || stage.completesOn === "customer") && stage.adminTasks.includes("review_submission")) return false;
    // Lead ruling (a): a submitted phase moves by itself only along the customer's single forward choice.
    if (customerStepKind(stage) === "submit" && target === index + 1) return autoAdvanceTarget(customerChoicesFrom(bound.definition, model, statusKey)) !== null;
    return pickTransition(bound, statusKey, "customer", target === index + 1 ? nextStageTargets(model, index) : model.stages[target]!.statusKeys) !== null;
  }

  /**
   * Increment 19 (display only): the stage `workspace.next` names. Format 3 keeps the following stage. Derived
   * models (formats 1/2) skip stages whose statuses are all terminal (completed, canceled …), so the last working
   * stage and a terminal status show no next phase (the final-phase wording) instead of "Canceled"/"Completed".
   */
  function displayNextIndex(bound: BoundWorkflow, model: StageModel, index: number): number {
    if (!model.derived) return index + 1;
    const kindOf = new Map(bound.definition.states.map((state) => [state.key, state.kind] as const));
    for (let at = index + 1; at < model.stages.length; at += 1)
      if (model.stages[at]!.statusKeys.some((key) => kindOf.get(key) !== "terminal")) return at;
    return -1;
  }

  async function record(tx: Tx, principal: SessionPrincipal | null, eventName: string, orderPublicId: string, attributes: Record<string, string | number | boolean>, category: "business" | "admin" = "business") {
    await deps.audit.record(
      {
        category,
        eventName,
        action: eventName.split(".").pop() ?? "update",
        outcome: "completed",
        actor: principal ? actorOf(principal) : { role: "system" },
        resource: { type: "order", publicId: orderPublicId },
        attributes,
      },
      tx,
    );
  }

  /* ------------------------------------------------------------------------------------------ workspace */

  async function workspaceAck(db: DbOrTx, stage: WorkflowStage, row: StageProgressRow | null, receipt: boolean): Promise<StageWorkspaceAcknowledgement> {
    const settings = phaseAckSettings(stage);
    const withNote = settings.policy !== "none" && settings.source !== "policy";
    const ack: StageWorkspaceAcknowledgement = {
      policy: settings.policy,
      message: withNote ? stageAckText(stage) : null,
      textSha256: withNote ? sha256Hex(stageAckText(stage)) : null,
      source: settings.source,
      policyDocument: settings.policyPublicId ? { policyPublicId: settings.policyPublicId, signatureMode: settings.signatureMode } : null,
      evidence: null,
    };
    const accepted = row?.ackPolicyAcceptancePublicId && row.ackPolicyVersion !== null && row.ackAt ? row : null;
    if (!accepted) return ack;
    // Lead ruling: the evidence date and title come from the acceptance row itself (the receipt), never from
    // the progress row's ackAt (= the submit / note time, shown as "submitted"). Unreadable → no evidence shown.
    const receiptRow = deps.gates.phaseAcceptance
      ? await deps.gates.phaseAcceptance({ tx: db, acceptancePublicId: accepted.ackPolicyAcceptancePublicId! }).catch(() => null)
      : null;
    if (!receiptRow) return ack;
    return {
      ...ack,
      evidence: {
        ...(receipt ? { acceptancePublicId: accepted.ackPolicyAcceptancePublicId! } : {}),
        policyTitle: receiptRow.policyTitle,
        versionNumber: receiptRow.versionNumber,
        acceptedAt: receiptRow.acceptedAt,
      },
    };
  }

  /** D2.2: the phases the workspace shows `actor` (pinned version), for the acceptance provider's context. */
  async function phasesFor(db: DbOrTx, orderPublicId: string, actor: SessionPrincipal): Promise<OrderGatePhase[]> {
    const view = await deps.policy.assertCanReadOrder(actor, orderPublicId, { tx: db as Tx });
    const bound = await deps.workflows.byVersionId(db, view.workflowVersionId);
    const projection = await project(db, view, bound);
    if (projection.model.derived) return [];
    const staff = isStaffSide(view);
    return projection.model.stages.flatMap((stage, index) =>
      staff || isViewable(projection, index) ? [{ key: stage.key, customerLabel: stage.customerLabel, staffLabel: stage.staffLabel, acknowledgement: phaseAckSettings(stage) }] : [],
    );
  }
  deps.gates.attachPhaseView?.(phasesFor);

type CustomerUploadDenial = "not_owner" | "order_locked" | "stage_not_open" | "stage_locked" | "stage_action_off";

/**
 * Increment 26 (C1 / S4): single shared server predicate for customer phase upload eligibility.
 * Used by both `buildWorkspace` (`canUploadDocument`) and `resolveStageForUpload` (upload admission).
 */
function customerUploadDenial(input: {
  derived: boolean;
  canWriteFile: boolean;
  orderLockedNow: boolean;
  canceled: boolean;
  isCurrent: boolean;
  state: StageViewState;
  phaseLocked: boolean;
  actionAllowed: boolean;
}): CustomerUploadDenial | null {
  if (!input.canWriteFile) return "not_owner";
  if (input.orderLockedNow) return "order_locked";
  if (input.canceled || !input.isCurrent) return "stage_not_open";
  if (!workingStates.has(input.state)) return "stage_not_open";
  if (input.derived) return null;
  if (input.phaseLocked) return "stage_locked";
  if (!input.actionAllowed) return "stage_action_off";
  return null;
}

function throwCustomerUploadDenial(denial: CustomerUploadDenial): never {
  if (denial === "not_owner") throw forbidden("ORDER_READ_ONLY");
  if (denial === "stage_locked" || denial === "order_locked") throw stageLocked();
  if (denial === "stage_action_off") throw stageActionOff();
  throw stageNotOpen();
}

  async function buildWorkspace(db: DbOrTx, principal: SessionPrincipal, view: OrderAccessView, bound: BoundWorkflow): Promise<StageWorkspace> {
    const projection = await project(db, view, bound);
    const staff = isStaffSide(view);
    const [order] = await db.select({ progressPercent: orders.progressPercent }).from(orders).where(eq(orders.id, view.id)).limit(1);
    const format = projection.model.format;
    const v3 = format === 3;
    const orderLockedNow = view.lockState !== "none";
    const owner = view.accessRole === "owner";
    const stages: StageWorkspaceStage[] = [];
    for (const [index, stage] of projection.model.stages.entries()) {
      const state = stateAt(projection, index);
      const row = projection.rows.find((candidate) => candidate.stageKey === stage.key) ?? null;
      const locked = projection.lockedKeys.has(stage.key);
      const viewable = isViewable(projection, index);
      const current = index === projection.currentIndex;
      // QA click-through 3d314197: one shared predicate (stageModel.customerPhaseStep) decides Submit / Next / waitingOn,
      // the same one the orders.get choices and the status-change guard use.
      const step = customerPhaseStep({
        stage,
        state,
        // QA (3:18 PM): derived formats 1/2 included, so an older-format order at a customer-decision status reports
        // waitingOn "status_action" (the choices on orders.get) instead of nothing (a pre-existing dead end).
        active: owner && current && !orderLockedNow && !projection.canceled && findState(bound.definition, view.statusKey)?.kind !== "terminal",
        phaseLocked: locked,
        choices: owner && current ? customerChoicesFrom(bound.definition, projection.model, view.statusKey) : [],
      });
      stages.push({
        key: stage.key,
        customerLabel: stage.customerLabel,
        ...(staff ? { staffLabel: stage.staffLabel } : {}),
        index,
        state,
        completed: state === "accepted" || (projection.currentIndex >= 0 && index < projection.currentIndex),
        locked,
        viewable: staff || viewable,
        ...(state === "future" ? { futureReason: index === projection.currentIndex + 1 ? ("PREVIOUS_PHASE_OPEN" as const) : ("NOT_REACHED" as const) } : {}),
        progression: stage.progression,
        acknowledgement: await workspaceAck(db, stage, row, staff || owner),
        contentMarkdown: staff || viewable ? (stage.content?.markdown ?? null) : null,
        decisionMessage: staff || viewable ? (stage.decisionMessage || null) : null,
        actions: stage.actions,
        governance: v3 ? (stage.governance ?? {}) : null,
        ...(staff ? { adminTasks: [...stage.adminTasks] } : {}),
        submittedAt: row?.submittedAt ? row.submittedAt.toISOString() : null,
        review: row?.reviewOutcome && row.reviewedAt ? { outcome: row.reviewOutcome, note: await noteBody(db, row.reviewNotePublicId), at: row.reviewedAt.toISOString() } : null,
        canNext: step.canNext,
        /** Lead ruling (QA e8fe1ec): why the customer has no Next/Submit on the current phase (null = they do, or not theirs). */
        waitingOn: step.waitingOn,
        canSubmit: step.canSubmit,
        canUploadDocument:
          !staff &&
          customerUploadDenial({
            derived: projection.model.derived,
            canWriteFile: view.accessRole === "owner" || view.accessRole === "contributor",
            orderLockedNow,
            canceled: projection.canceled,
            isCurrent: current,
            state,
            phaseLocked: locked,
            actionAllowed: stage.actions.uploadDocuments,
          }) === null,
        canReview: v3 && staff && roleHasCapability(principal.role, "orders.stage.review") && (state === "submitted" || state === "in_review") && !projection.canceled,
        canReopen:
          v3 && principal.role === "admin" && view.accessRole === "admin" && !projection.canceled && !orderLockedNow && (locked || state === "submitted" || state === "in_review" || state === "accepted") && viewable,
        requestChangesReopens: v3 && staff && index === projection.currentIndex && !locked,
        reopenNeeded: v3 && locked && state === "in_review" && row?.reviewOutcome === "changes_requested",
      });
    }
    const currentStage = projection.currentIndex >= 0 ? projection.model.stages[projection.currentIndex]! : null;
    // `next` is display only: returned by this query and read by the client wording; no server decision uses it.
    const nextIndex = currentStage && !projection.canceled ? displayNextIndex(bound, projection.model, projection.currentIndex) : -1;
    const nextStage = nextIndex >= 0 ? projection.model.stages[nextIndex] ?? null : null;
    const next: StageWorkspaceNext | null = currentStage && nextStage
      ? {
          number: nextIndex + 1,
          label: staff ? nextStage.staffLabel : nextStage.customerLabel,
          opensImmediately: nextOpensImmediately(bound, view.statusKey, projection.model, projection.currentIndex, nextIndex),
        }
      : null;
    return {
      orderId: view.publicId,
      version: view.version,
      workflowFormat: format,
      derived: projection.model.derived,
      progress: {
        percent: order?.progressPercent ?? 0,
        canceled: projection.canceled,
        currentIndex: projection.currentIndex,
        total: projection.model.stages.length,
        currentLabel: currentStage ? (staff ? currentStage.staffLabel : currentStage.customerLabel) : null,
      },
      currentStageKey: currentStage?.key ?? null,
      orderLocked: orderLockedNow,
      next,
      stages,
      customerAcknowledgementsPending: 0,
    };
  }

  /* ------------------------------------------------------------------------------- customer: next / submit */

  async function customerStep(principal: SessionPrincipal, input: StageSubmitInput, kind: "next" | "submit") {
    try {
      return await customerStepTx(principal, input, kind);
    } catch (error) {
      // Outside the rolled-back tx (pool, no order lock): the provider records denied-signature evidence; never throws.
      if (kind === "submit") await deps.gates.phaseAcceptanceDenied?.({ actor: principal, orderPublicId: input.orderId, error }).catch(() => undefined);
      if (error instanceof PhasePolicyUnavailable) {
        const [workflow] = await deps.db.select({ name: orderWorkflows.name }).from(orderWorkflows).where(eq(orderWorkflows.id, error.workflowId)).limit(1).catch(() => []);
        // After the rollback (nothing submitted): one open alert per workflow phase, never personal data or text.
        await deps
          .opsAlert?.({
            dedupKey: `phase_policy:${error.workflowVersionId}:${error.stageKey}`,
            code: "PHASE_POLICY_UNAVAILABLE",
            title: `Policy for phase ${error.stageLabel} of workflow ${workflow?.name ?? "(unnamed)"} is not available`.slice(0, 120),
            orderPublicId: error.orderPublicId,
          })
          .catch(() => undefined);
        throw new DomainError("CONFLICT", "POLICY_UNAVAILABLE", POLICY_UNAVAILABLE_MESSAGE);
      }
      throw error;
    }
  }

  async function customerStepTx(principal: SessionPrincipal, input: StageSubmitInput, kind: "next" | "submit") {
    const outcome = await deps.db.transaction(async (tx) => {
      const view = await deps.policy.assertCanWriteOrder(principal, input.orderId, { kind: "status", tx, forUpdate: true });
      await deps.actorCheck(principal, tx);
      if (view.accessRole !== "owner") throw forbidden("STAGE_OWNER_ONLY");
      if (view.version !== input.expectedVersion) throw staleVersion();
      const bound = await deps.workflows.byVersionId(tx, view.workflowVersionId);
      const projection = await project(tx, view, bound, true);
      if (projection.model.derived) throw stageActionOff();
      const { stage, index } = findStage(projection, input.stageKey);
      if (projection.canceled || index !== projection.currentIndex) throw stageNotOpen();
      if (!workingStates.has(stateAt(projection, index))) throw stageNotOpen();
      if (projection.lockedKeys.has(stage.key)) throw stageLocked();
      if (kind === "next" && stage.progression === "next" && !customerMayNext(stage))
        throw conflict("STAGE_NOT_CUSTOMER_ACTIONABLE", stage.completesOn === "payment" ? "This phase completes when payment is confirmed." : "Our team completes this phase. Nothing is needed from you right now.");
      const expectedKind = customerStepKind(stage);
      if (kind === "next" && expectedKind === "next" && pickTransition(bound, view.statusKey, "customer", nextStageTargets(projection.model, index)) !== null)
        throw conflict("STAGE_USE_STATUS_ACTION", "Use the actions at the top of the order, such as Approve or Request changes, to finish this phase.");
      // Increment 21 (R9): a phase the customer completes is always finished with Submit (no lock unless submit_lock).
      if (kind !== expectedKind)
        throw conflict(
          "STAGE_PROGRESSION",
          stage.completesOn === "customer" ? "This phase is finished with Submit." : kind === "next" ? "This phase is finished with Submit and lock." : "This phase is finished with Next.",
        );
      await deps.gates.assertCustomerMayWork({ tx, orderId: view.id, actor: principal, action: "phase_submit", statusKey: view.statusKey });
      await deps.requirements.assertRequirementsMetInTx(tx, view, bound);
      await assertStageQuestionsAnswered(view.id, view.workflowVersionId, stage.key, tx);
      const ackPolicy = stage.acknowledgement.policy;
      const ackSettings = phaseAckSettings(stage);
      const expectedSha = sha256Hex(stageAckText(stage));
      // D2.3 table: which parts this phase asks for (none = nothing asked, whatever is sent is ignored).
      const asksNote = kind === "submit" && ackPolicy !== "none" && ackSettings.source !== "policy";
      const asksPolicy = kind === "submit" && ackPolicy !== "none" && ackSettings.policyPublicId !== null;
      let policyInfo: Extract<PhasePolicyInfo, { available: true }> | null = null;
      if (asksNote) {
        if (ackPolicy === "required" && !input.ack) throw validation("ACK_REQUIRED", "Please read and accept the statement before submitting.");
        if (input.ack && input.ack.textSha256 !== expectedSha) throw conflict("ACK_TEXT_CHANGED", "The statement changed. Read it again before submitting.");
      }
      if (asksPolicy && (ackPolicy === "required" || input.policyAck)) {
        const info = deps.gates.phasePolicy && deps.gates.acceptPhaseInTx ? await deps.gates.phasePolicy({ tx, policyPublicId: ackSettings.policyPublicId! }) : null;
        if (info?.available) policyInfo = info;
        // Required and unavailable (or no port) → fail closed; optional and unavailable → the policy part is left out.
        else if (ackPolicy === "required") throw new PhasePolicyUnavailable(view.workflowVersionId, stage.key, stage.staffLabel, bound.workflowId, view.publicId);
        if (policyInfo && ackPolicy === "required" && !input.policyAck)
          throw validation("ACK_POLICY_REQUIRED", `Please read and accept ${policyInfo.title} before submitting.`);
        if (policyInfo && input.policyAck && (input.policyAck.policyVersionId !== policyInfo.versionId || input.policyAck.textSha256 !== policyInfo.textSha256))
          throw conflict("POLICY_TEXT_CHANGED", "The policy changed. Read it again before submitting.");
        if (policyInfo && input.policyAck && ackSettings.signatureMode === "typed_name" && !input.policyAck.typedName?.trim())
          throw validation("TYPED_NAME_REQUIRED", "Type your full name to accept the policy.");
      }
      const row = await progressRow(tx, view.id, view.workflowVersionId, stage);
      const now = deps.clock.now();
      const reviewNeeded = kind === "submit" && stage.adminTasks.includes("review_submission");
      let accepted: { acceptancePublicId: string; versionNumber: number } | null = null;
      if (policyInfo && input.policyAck) {
        // Evidence is written in this transaction: it commits only with the submit (D2.8). The provider re-reads
        // the version under FOR SHARE; if the policy became unavailable since the read above, the table applies.
        const result = await deps.gates
          .acceptPhaseInTx!({
          tx,
          orderId: view.id,
          orderPublicId: view.publicId,
          workflowVersionId: view.workflowVersionId,
          stageKey: stage.key,
          policyPublicId: ackSettings.policyPublicId!,
          signatureMode: ackSettings.signatureMode,
          actor: principal,
          policyVersionId: input.policyAck.policyVersionId,
          textSha256: input.policyAck.textSha256,
          ...(input.policyAck.typedName !== undefined ? { typedName: input.policyAck.typedName } : {}),
          })
          .catch((error: unknown) => {
            if (error instanceof DomainError && error.reasonCode === "POLICY_UNAVAILABLE") return null;
            throw error; // POLICY_TEXT_CHANGED, TYPED_NAME_REQUIRED, … are never swallowed
          });
        if (result) {
          accepted = { acceptancePublicId: result.acceptancePublicId, versionNumber: result.versionNumber };
        } else if (ackPolicy === "required") {
          throw new PhasePolicyUnavailable(view.workflowVersionId, stage.key, stage.staffLabel, bound.workflowId, view.publicId);
        }
      }
      const noteAcked = asksNote && Boolean(input.ack);
      if (kind === "submit") {
        const acked = noteAcked || accepted !== null;
        await tx
          .update(orderStageProgress)
          .set({
            state: reviewNeeded ? "submitted" : "accepted",
            submittedAt: now,
            submittedByUserId: principal.userId,
            ackPolicy,
            ackTextSha256: noteAcked ? expectedSha : null,
            ackAt: acked ? now : null,
            ackByUserId: acked ? principal.userId : null,
            ackSource: ackPolicy === "none" ? null : ackSettings.source,
            ackPolicyAcceptancePublicId: accepted?.acceptancePublicId ?? null,
            ackPolicyVersion: accepted?.versionNumber ?? null,
            reviewOutcome: null,
            ...(reviewNeeded ? {} : { completedAt: now, completedHow: "submit" as const }),
            version: row.version + 1,
            updatedAt: now,
          })
          .where(eq(orderStageProgress.id, row.id));
        // Submit and lock: the phase lock (keyed by the stage key) — administrator reopen only. Increment 21 (R9):
        // a "customer" phase submitted with plain Submit is not locked.
        const [lock] =
          stage.progression === "submit_lock"
            ? await tx.select().from(orderPhaseLocks).where(and(eq(orderPhaseLocks.orderId, view.id), eq(orderPhaseLocks.phaseKey, stage.key))).limit(1).for("update")
            : [];
        if (stage.progression !== "submit_lock") {
          // R9: plain Submit — nothing to lock.
        } else if (lock) {
          await tx
            .update(orderPhaseLocks)
            .set({ state: "locked", lockedAt: now, lockedFromStatus: view.statusKey, workflowVersionId: view.workflowVersionId, version: lock.version + 1, updatedAt: now })
            .where(eq(orderPhaseLocks.id, lock.id));
        } else {
          await tx.insert(orderPhaseLocks).values({ orderId: view.id, workflowVersionId: view.workflowVersionId, phaseKey: stage.key, state: "locked", lockedAt: now, lockedFromStatus: view.statusKey, createdAt: now, updatedAt: now });
        }
      } else {
        await runtime.markAccepted(tx, row, "next");
      }
      if (kind === "next" || !reviewNeeded) {
        await runtime.applyStageCompletionInTx(tx, {
          orderId: view.id,
          bound,
          stages: [stage],
          trigger: kind === "submit" ? "stage_submit" : "stage_next",
        });
      }
      // Move the status when an allowed customer transition exists; otherwise the status waits for staff.
      // Lead ruling (a): after an automatic-accept submit, only the customer's single forward choice moves the order;
      // with two or more choices (or one terminal choice) the phase stays accepted and the customer picks.
      const target = reviewNeeded
        ? pickTransition(bound, view.statusKey, "customer", stage.statusKeys.slice(stage.statusKeys.indexOf(view.statusKey) + 1))
        : kind === "submit"
          ? autoAdvanceTarget(customerChoicesFrom(bound.definition, projection.model, view.statusKey))
          : pickTransition(bound, view.statusKey, "customer", nextStageTargets(projection.model, index));
      let version: number;
      let moved: Awaited<ReturnType<StagesDeps["orders"]["applyStatusInTx"]>> | null = null;
      let moveRefused: string | null = null;
      // Increment 28.5 (R5): auto-lock all active head files of this phase in the SAME transaction as submission.
      await runtime.autoLockPhaseFilesInTx(tx, {
        orderId: view.id,
        orderPublicId: view.publicId,
        stageKey: stage.key,
        statusKeys: stage.statusKeys,
        trigger: kind === "submit" ? "stage_submit" : "stage_next",
      });
      if (target) {
        // Review L-S1: a refused move (gate, requirement) keeps the submit and its acceptance; the customer is then
        // offered the choice (waitingOn status_action) and meets the gate with its normal prompt.
        ({ moved, refusedReason: moveRefused } = await tryAutomaticMove(tx, view.publicId, {
          orderId: view.id,
          toStatus: target,
          principal,
          actor: "customer",
          mode: "transition",
          reasonCode: kind === "next" ? "STAGE_NEXT" : "STAGE_SUBMIT",
          expectedVersion: view.version,
        }));
      }
      if (moved) version = moved.version;
      else version = await bumpVersion(tx, view.id, view.version);
      const recalc = await runtime.recalcInTx(tx, view.id);
      await record(tx, principal, kind === "next" ? "order.stage.advanced" : "order.stage.submitted", view.publicId, {
        stage_key: stage.key,
        ack_policy: ackPolicy,
        acknowledged: noteAcked || accepted !== null,
        ...(kind === "submit"
          ? {
              ack_source: ackPolicy === "none" ? "none" : ackSettings.source,
              policy_public_id: ackSettings.policyPublicId ?? "none",
              policy_version: accepted?.versionNumber ?? "none",
              acceptance_public_id: accepted?.acceptancePublicId ?? "none",
            }
          : {}),
        review_needed: reviewNeeded,
        // Increment 21 (R16): how the phase completes and who accepts it.
        completes_on: stage.completesOn,
        acceptance: reviewNeeded ? "team" : "automatic",
        moved_to: moved ? target! : "none",
        move_refused: moveRefused ?? "none",
        progress_percent: recalc.progressPercent,
      });
      const [after] = await tx.select({ statusKey: orders.statusKey }).from(orders).where(eq(orders.id, view.id)).limit(1);
      const currentIndex = stageIndexOfStatus(projection.model, after?.statusKey ?? view.statusKey);
      return { version, moved, progressPercent: recalc.progressPercent, currentStageKey: currentIndex >= 0 ? projection.model.stages[currentIndex]!.key : null };
    });
    if (outcome.moved?.notify)
      await deps.orders.notifyStatusChanged({ view: outcome.moved.view, bound: outcome.moved.bound, toStatus: outcome.moved.toStatus, version: outcome.moved.version, actorUserId: principal.userId });
    return { version: outcome.version, currentStageKey: outcome.currentStageKey, progressPercent: outcome.progressPercent };
  }

  /* --------------------------------------------------------------------------------------- order lookup */

  async function trustedView(tx: DbOrTx, orderPublicId: string, forUpdate: boolean): Promise<OrderAccessView> {
    const row = await loadOrderRow(tx, orderPublicId, forUpdate);
    return {
      id: row.id,
      publicId: row.publicId,
      reference: row.reference,
      ownerUserId: row.ownerUserId,
      ownerPublicId: "",
      statusKey: row.statusKey,
      lockState: row.lockState,
      locked: row.lockState !== "none",
      readOnlyImported: row.lockState === "imported_read_only",
      accessRole: "staff",
      canWrite: row.lockState === "none",
      origin: row.origin,
      version: row.version,
      workflowVersionId: row.workflowVersionId,
    };
  }

  async function viewFor(actor: SessionPrincipal | null, orderPublicId: string, tx: DbOrTx | undefined, forUpdate: boolean): Promise<OrderAccessView> {
    if (actor === null) return trustedView(tx ?? deps.db, orderPublicId, forUpdate && Boolean(tx));
    return deps.policy.assertCanReadOrder(actor, orderPublicId, { ...(tx ? { tx: tx as Tx } : {}), forUpdate: forUpdate && Boolean(tx) });
  }

  const intentAction: Record<Exclude<StageUploadIntent, "legacy">, (stage: WorkflowStage, slotKey?: string) => boolean> = {
    document: (stage) => stage.actions.uploadDocuments,
    recording: (stage) => stage.actions.recordAudio,
    prerecorded_audio: (stage) => stage.actions.uploadAudio,
    document_edit: (stage, slotKey) => stage.actions.uploadDocuments || Boolean(slotKey),
  };

  /**
   * Acknowledgements of the current status the viewer can accept now. Only customer members who may write (owner,
   * contributor) are asked; the count reuses the requirements view, so it can never disagree with the accept path.
   */
  async function customerAcknowledgementsPending(principal: SessionPrincipal, view: OrderAccessView, orderId: string): Promise<number> {
    if (view.accessRole !== "owner" && view.accessRole !== "contributor") return 0;
    try {
      const needed = await deps.requirements.forOrder(principal, { orderId });
      if (needed.readOnly) return 0;
      return needed.acknowledgements.filter((ack) => !ack.met && ack.canAccept).length;
    } catch (error) {
      // Review L-S4: display only. A requirements, agreement or provider failure must not fail the whole workspace;
      // the accept path itself still enforces everything.
      const context = getRequestContext();
      deps.logger.warn("pending acknowledgements unavailable", {
        orderPublicId: orderId,
        correlationId: context?.correlationId ?? context?.requestId ?? null,
        reasonCode: error instanceof DomainError ? error.reasonCode : null,
        errorName: error instanceof Error ? error.name : "unknown",
      });
      return 0;
    }
  }

  /* ---------------------------------------------------------------------------------------------- API */

  return {
    /** `orders.stages.workspace` */
    async workspace(principal: SessionPrincipal, input: { orderId: string }): Promise<StageWorkspace> {
      const first = await deps.policy.assertCanReadOrder(principal, input.orderId);
      await runtime.fillForRead([first.id]);
      const { workspace, view } = await deps.db.transaction(async (tx) => {
        const view = await deps.policy.assertCanReadOrder(principal, input.orderId, { tx });
        const bound = await deps.workflows.byVersionId(tx, view.workflowVersionId);
        return { workspace: await buildWorkspace(tx, principal, view, bound), view };
      });
      return { ...workspace, customerAcknowledgementsPending: await customerAcknowledgementsPending(principal, view, input.orderId) };
    },

    /** `orders.stages.next` — finish a "Next" phase. */
    next(principal: SessionPrincipal, input: { orderId: string; stageKey: string; expectedVersion: number }) {
      return customerStep(principal, input, "next");
    },

    /** `orders.stages.submit` — finish a "Submit and lock" phase (acknowledgement evidence + phase lock). */
    submit(principal: SessionPrincipal, input: StageSubmitInput) {
      return customerStep(principal, input, "submit");
    },

    /** `orders.stages.review` — staff record the outcome of a submitted phase. `changes_requested` reopens a phase that is
     *  not locked (the customer changes and resubmits); it never releases a Submit-and-lock lock (administrator reopen). */
    async review(principal: SessionPrincipal, input: { orderId: string; stageKey: string; outcome: "accepted" | "changes_requested"; note?: string; expectedVersion: number }) {
      if (!roleHasCapability(principal.role, "orders.stage.review")) throw forbidden("CAPABILITY_NOT_GRANTED");
      if (input.outcome === "changes_requested" && !input.note?.trim())
        throw validation("NOTE_REQUIRED", "Tell the customer what needs to change.");
      const outcome = await deps.db.transaction(async (tx) => {
        const view = await deps.policy.assertCanReadOrder(principal, input.orderId, { tx, forUpdate: true });
        if (!isStaffSide(view)) throw ORDER_NOT_FOUND();
        await deps.actorCheck(principal, tx, "orders.stage.review");
        if (view.lockState === "legal_hold" || view.lockState === "imported_read_only") throw orderLocked(view.lockState);
        if (view.version !== input.expectedVersion) throw staleVersion();
        const bound = await deps.workflows.byVersionId(tx, view.workflowVersionId);
        const projection = await project(tx, view, bound, true);
        if (projection.model.derived) throw stageActionOff();
        const { stage, index } = findStage(projection, input.stageKey);
        const row = projection.rows.find((candidate) => candidate.stageKey === stage.key);
        if (!row || (row.state !== "submitted" && row.state !== "in_review")) throw conflict("STAGE_NOT_SUBMITTED", "This phase has not been submitted.");
        const now = deps.clock.now();
        const notePublicId = input.note ? await insertNote(tx, view.id, principal, "customer", input.note) : null;
        const accepted = input.outcome === "accepted";
        // QA item 9 (manual acceptance): "Request changes" on a phase that is NOT locked reopens it for the customer in
        // the same action (they see the team's note and can change and resubmit). A locked phase (Submit and lock)
        // stays locked: only an administrator's reopen releases a lock, and the customer is told the team will reopen it.
        const reopenForChanges = !accepted && index === projection.currentIndex && !projection.lockedKeys.has(stage.key);
        await tx
          .update(orderStageProgress)
          .set({
            reviewOutcome: input.outcome,
            reviewedAt: now,
            reviewedByUserId: principal.userId,
            reviewNotePublicId: notePublicId,
            ...(accepted ? { state: "accepted" as const, completedAt: now, completedHow: "review" as const } : { state: reopenForChanges ? ("reopened" as const) : ("in_review" as const) }),
            version: row.version + 1,
            updatedAt: now,
          })
          .where(eq(orderStageProgress.id, row.id));
        if (accepted) {
          await runtime.applyStageCompletionInTx(tx, {
            orderId: view.id,
            bound,
            stages: [stage],
            trigger: "stage_review",
          });
        }
        let moved: Awaited<ReturnType<StagesDeps["orders"]["applyStatusInTx"]>> | null = null;
        let version: number;
        // Lead ruling (b): one forward customer choice → a system move along it; the customer has choices → they decide;
        // no customer choice → the first staff transition into the next phase (else the status waits for staff).
        const plan = accepted && index === projection.currentIndex ? teamAcceptMove(customerChoicesFrom(bound.definition, projection.model, view.statusKey)) : null;
        const target =
          plan?.kind === "customer_choice" ? plan.to : plan?.kind === "staff" ? pickTransition(bound, view.statusKey, staffActor(principal), nextStageTargets(projection.model, index)) : null;
        const moveBy = plan?.kind === "customer_choice" ? ("system" as const) : ("staff" as const);
        let moveRefused: string | null = null;
        if (target) {
          // Review L-S1: the staff accept always stands; a refused move leaves the status and is reported.
          ({ moved, refusedReason: moveRefused } = await tryAutomaticMove(
            tx,
            view.publicId,
            moveBy === "system"
              ? // Recorded as a system move (no acting user) with its own reason; the review audit names the staff member.
                { orderId: view.id, toStatus: target, principal: null, actor: "customer", mode: "transition", reasonCode: "STAGE_REVIEW_ACCEPTED_CUSTOMER_STEP", expectedVersion: view.version }
              : { orderId: view.id, toStatus: target, principal, actor: staffActor(principal), mode: "transition", reasonCode: "STAGE_REVIEW_ACCEPTED", expectedVersion: view.version },
          ));
        }
        if (moved) version = moved.version;
        else {
          version = await bumpVersion(tx, view.id, view.version);
          if (reopenForChanges) {
            await runtime.liftAutoSubmissionLocksInTx(tx, {
              orderId: view.id,
              orderPublicId: view.publicId,
              stageKey: stage.key,
              statusKeys: stage.statusKeys,
              trigger: "stage_review_changes_requested",
            });
            await applyPhaseTemplatesInTx(
              tx,
              { crypto: deps.crypto, clock: deps.clock, audit: deps.audit },
              {
                orderId: view.id,
                orderPublicId: view.publicId,
                bound,
                statusKey: view.statusKey,
                lockState: view.lockState,
                trigger: "review",
                canceled: projection.canceled,
                stageKey: stage.key,
              },
            );
          }
        }
        const recalc = await runtime.recalcInTx(tx, view.id);
        await record(tx, principal, "order.stage.reviewed", view.publicId, { stage_key: stage.key, outcome: input.outcome, note: Boolean(notePublicId), moved_to: moved ? target! : "none", moved_by: moved ? moveBy : "none", move_refused: moveRefused ?? "none", reopened_for_changes: reopenForChanges, reopen_needed: !accepted && projection.lockedKeys.has(stage.key), customer_decides: plan?.kind === "customer_decides" || (moveRefused !== null && moveBy === "system"), progress_percent: recalc.progressPercent });
        return { version, moved, reopenedForChanges: reopenForChanges, reopenNeeded: !accepted && projection.lockedKeys.has(stage.key) };
      });
      if (outcome.moved?.notify)
        await deps.orders.notifyStatusChanged({ view: outcome.moved.view, bound: outcome.moved.bound, toStatus: outcome.moved.toStatus, version: outcome.moved.version, actorUserId: principal.userId });
      // Lead ruling (fd47cee6): the staff screen says at once whether the customer can now change the phase.
      return { version: outcome.version, reopenedForChanges: outcome.reopenedForChanges, reopenNeeded: outcome.reopenNeeded };
    },

    /**
     * `orders.stages.reopen` — administrator, fresh step-up, explicit confirm, reason 10–500 (internal note). Unlocks
     * the phase, moves the order back into it when needed (audited override), and may LOWER progress (audited).
     */
    async reopen(principal: SessionPrincipal, input: { orderId: string; stageKey: string; reason: string; confirm: boolean; expectedVersion: number }) {
      if (principal.role !== "admin" || !roleHasCapability(principal.role, "orders.stage.reopen")) throw forbidden("CAPABILITY_NOT_GRANTED");
      if (!hasFreshStepUp(principal, deps.clock.now())) throw new DomainError("STEP_UP_REQUIRED", "STEP_UP_REQUIRED", "Please confirm your password and authentication code to continue.");
      if (input.confirm !== true) throw validation("CONFIRM_REQUIRED", "Please confirm that you want to reopen this phase.");
      const reason = input.reason.trim();
      if (reason.length < 10 || reason.length > 500) throw validation("REASON_REQUIRED", "Please give a reason of 10 to 500 characters.");
      return deps.db.transaction(async (tx) => {
        const view = await deps.policy.assertCanReadOrder(principal, input.orderId, { tx, forUpdate: true });
        if (view.accessRole !== "admin") throw ORDER_NOT_FOUND();
        await deps.actorCheck(principal, tx, "orders.stage.reopen");
        if (view.lockState !== "none") throw orderLocked(view.lockState);
        if (view.version !== input.expectedVersion) throw staleVersion();
        const bound = await deps.workflows.byVersionId(tx, view.workflowVersionId);
        const projection = await project(tx, view, bound, true);
        if (projection.model.derived) throw stageActionOff();
        const { stage, index } = findStage(projection, input.stageKey);
        const state = stateAt(projection, index);
        const locked = projection.lockedKeys.has(stage.key);
        if (projection.canceled || !isViewable(projection, index) || !(locked || state === "submitted" || state === "in_review" || state === "accepted"))
          throw conflict("STAGE_NOT_REOPENABLE", "This phase cannot be reopened.");
        const now = deps.clock.now();
        const notePublicId = await insertNote(tx, view.id, principal, "internal", `Phase reopened (${stage.key}): ${reason}`);
        const row = await progressRow(tx, view.id, view.workflowVersionId, stage);
        await tx
          .update(orderStageProgress)
          .set({
            state: "reopened",
            completedAt: null,
            completedHow: null,
            reopenedAt: now,
            reopenedByUserId: principal.userId,
            reopenNotePublicId: notePublicId,
            reopenCount: row.reopenCount + 1,
            version: row.version + 1,
            updatedAt: now,
          })
          .where(eq(orderStageProgress.id, row.id));
        const [lock] = await tx.select().from(orderPhaseLocks).where(and(eq(orderPhaseLocks.orderId, view.id), eq(orderPhaseLocks.phaseKey, stage.key))).limit(1).for("update");
        if (lock && lock.state === "locked")
          await tx
            .update(orderPhaseLocks)
            .set({ state: "unlocked", unlockedAt: now, unlockedByUserId: principal.userId, unlockNotePublicId: notePublicId, version: lock.version + 1, updatedAt: now })
            .where(eq(orderPhaseLocks.id, lock.id));
        // Increment 28.5 (R5): lift auto_submission locks on this phase in the same transaction; manual locks stay.
        await runtime.liftAutoSubmissionLocksInTx(tx, {
          orderId: view.id,
          orderPublicId: view.publicId,
          stageKey: stage.key,
          statusKeys: stage.statusKeys,
          trigger: "stage_reopen",
        });
        let version: number;
        if (index !== projection.currentIndex) {
          const moved = await deps.orders.applyStatusInTx(tx, {
            orderId: view.id,
            toStatus: stage.statusKeys[0]!,
            principal,
            actor: "admin",
            mode: "override",
            reasonCode: "STAGE_REOPEN",
            overrideReason: reason,
            expectedVersion: view.version,
          });
          version = moved.version;
        } else {
          version = await bumpVersion(tx, view.id, view.version);
          await applyPhaseTemplatesInTx(
            tx,
            { crypto: deps.crypto, clock: deps.clock, audit: deps.audit },
            {
              orderId: view.id,
              orderPublicId: view.publicId,
              bound,
              statusKey: view.statusKey,
              lockState: view.lockState,
              trigger: "reopen",
              canceled: projection.canceled,
              stageKey: stage.key,
            },
          );
        }
        // A reopen fences pending completion runs and clears the explicit completion.
        const [order] = await tx.select({ completionRevision: orders.completionRevision }).from(orders).where(eq(orders.id, view.id)).limit(1);
        await tx.update(orders).set({ completionPercent: null, completionRevision: (order?.completionRevision ?? 0) + 1 }).where(eq(orders.id, view.id));
        const recalc = await runtime.recalcInTx(tx, view.id, { allowLower: true });
        await record(tx, principal, "order.stage.reopened", view.publicId, { stage_key: stage.key, note_public_id: notePublicId, moved_back: index !== projection.currentIndex }, "admin");
        if (recalc.previousPercent !== null && recalc.progressPercent < recalc.previousPercent)
          await record(tx, principal, "order.progress.lowered", view.publicId, { stage_key: stage.key, from_percent: recalc.previousPercent, to_percent: recalc.progressPercent }, "admin");
        return { version, progressPercent: recalc.progressPercent };
      });
    },

    /* ------------------------------------------------------------------------------------ ports */

    /** Files (D8): which stage an upload belongs to. Null = formats 1/2 without an explicit stage (legacy behaviour). */
    async resolveStageForUpload(
      input: { orderPublicId: string; stageKey?: string | null; intent: StageUploadIntent; actor: SessionPrincipal | null; slotKey?: string },
      tx: Tx,
    ): Promise<{ stageKey: string; statusKey: string; governance: StageGovernance | null } | null> {
      const view = await viewFor(input.actor, input.orderPublicId, tx, true);
      const bound = await deps.workflows.byVersionId(tx, view.workflowVersionId);
      const projection = await project(tx, view, bound);
      const staff = input.actor === null || isStaffSide(view);
      const current = projection.currentIndex >= 0 ? projection.model.stages[projection.currentIndex]! : null;
      const orderLockedNow = view.lockState !== "none";
      if (projection.model.derived) {
        if (!input.stageKey) return null;
        if (!current || current.key !== input.stageKey) throw stageNotOpen();
        if (!staff) {
          const denial = customerUploadDenial({
            derived: true,
            canWriteFile: view.accessRole === "owner" || view.accessRole === "contributor",
            orderLockedNow,
            canceled: projection.canceled,
            isCurrent: true,
            state: stateAt(projection, projection.currentIndex),
            phaseLocked: false,
            actionAllowed: true,
          });
          if (denial) throwCustomerUploadDenial(denial);
        }
        return { stageKey: current.key, statusKey: view.statusKey, governance: null };
      }
      let stageKey = input.stageKey ?? null;
      if (!stageKey) {
        // Format 3: only a task-based document edit may omit the phase; everything else names it (fail closed).
        if (input.intent !== "document_edit") throw validation("STAGE_REQUIRED", "Choose the phase this file belongs to.");
        if (!current) throw stageNotOpen();
        stageKey = current.key;
      }
      const { stage, index } = findStage(projection, stageKey);
      const state = stateAt(projection, index);
      if (staff) {
        if (!isViewable(projection, index)) throw stageNotOpen();
      } else {
        // A customer "legacy" upload into a format-3 phase needs the phase's document upload action.
        const allowed = input.intent === "legacy" ? stage.actions.uploadDocuments : intentAction[input.intent](stage, input.slotKey);
        const denial = customerUploadDenial({
          derived: false,
          canWriteFile: view.accessRole === "owner" || view.accessRole === "contributor",
          orderLockedNow,
          canceled: projection.canceled,
          isCurrent: index === projection.currentIndex,
          state,
          phaseLocked: projection.lockedKeys.has(stage.key),
          actionAllowed: allowed,
        });
        if (denial) throwCustomerUploadDenial(denial);
      }
      const statusKey = stage.statusKeys.includes(view.statusKey) ? view.statusKey : stage.statusKeys[0]!;
      return { stageKey: stage.key, statusKey, governance: stage.governance ?? {} };
    },

    /** Files / pickers: the stages of an order with folders and file sync (read; actor null = trusted). */
    async listForOrder(input: { orderPublicId: string; actor: SessionPrincipal | null; stageKey?: string }, tx?: DbOrTx) {
      const db = tx ?? deps.db;
      const view = await viewFor(input.actor, input.orderPublicId, tx, false);
      const bound = await deps.workflows.byVersionId(db, view.workflowVersionId);
      const projection = await project(db, view, bound);
      const staff = input.actor === null || isStaffSide(view);
      const statusToStage: Record<string, string> = Object.fromEntries(projection.model.statusToStage);
      const stages = projection.model.stages
        .map((stage, index) => ({
          key: stage.key,
          customerLabel: stage.customerLabel,
          staffLabel: stage.staffLabel,
          index,
          statusKeys: [...stage.statusKeys],
          viewable: staff || isViewable(projection, index),
          governance: projection.model.derived ? null : (stage.governance ?? {}),
          folders: stage.folders,
          fileSync: stage.fileSync,
        }))
        .filter((stage) => !input.stageKey || stage.key === input.stageKey);
      return { format: projection.model.format, stages, statusToStage };
    },

    /** Assurance (D4) guard: locks the order row; enforces the pin, the current stage and the role. */
    async assertStageAccess(input: { orderPublicId: string; actor: SessionPrincipal; stageKey: string; mode: "customer_write" | "staff_manage" | "read" }, tx: Tx) {
      const view =
        input.mode === "customer_write"
          ? await deps.policy.assertCanWriteOrder(input.actor, input.orderPublicId, { kind: "order", tx, forUpdate: true })
          : await deps.policy.assertCanReadOrder(input.actor, input.orderPublicId, { tx, forUpdate: true });
      const bound = await deps.workflows.byVersionId(tx, view.workflowVersionId);
      const projection = await project(tx, view, bound, true);
      const { stage, index } = findStage(projection, input.stageKey);
      const state = stateAt(projection, index);
      const locked = projection.lockedKeys.has(stage.key);
      if (input.mode === "customer_write") {
        if (projection.model.derived) throw stageActionOff();
        if (isStaffSide(view)) throw forbidden("CUSTOMER_ONLY");
        if (projection.canceled || index !== projection.currentIndex || !workingStates.has(state)) throw stageNotOpen();
        if (locked) throw stageLocked();
      } else if (input.mode === "staff_manage") {
        if (!isStaffSide(view)) throw ORDER_NOT_FOUND();
        if (projection.model.derived) throw stageActionOff();
      } else if (!isStaffSide(view) && !isViewable(projection, index)) {
        throw stageNotOpen();
      }
      return { orderId: view.id, orderPublicId: view.publicId, workflowVersionId: view.workflowVersionId, stage, state, locked };
    },

    /**
     * Increment 18 (R5b, R27, R28): the removal window for a customer's own uploads in `stageKey`. Same gate as a
     * customer upload into that phase (symmetry rule): order row FOR UPDATE through the write policy (viewer refused,
     * order lock / legal hold / trash refused), format 3 only (derived orders: STAGE_ACTION_OFF), current phase in a
     * working state, not locked, not canceled, and the phase offers the upload kind. `removableAfter` is the latest of
     * the phase's submittedAt / reviewedAt / completedAt (progress row read FOR UPDATE after the order lock): files
     * created at or before it belong to an earlier submission and stay staff-managed.
     */
    async customerRemovalWindow(input: { orderPublicId: string; actor: SessionPrincipal; stageKey: string }, tx: Tx): Promise<{
      orderId: number; orderPublicId: string; ownerUserId: number; statusKey: string; stageKey: string;
      removableAfter: Date | null; documents: boolean; audio: boolean;
    }> {
      const view = await deps.policy.assertCanWriteOrder(input.actor, input.orderPublicId, { kind: "file", tx, forUpdate: true });
      if (isStaffSide(view)) throw forbidden("CUSTOMER_ONLY");
      const bound = await deps.workflows.byVersionId(tx, view.workflowVersionId);
      const projection = await project(tx, view, bound, true);
      if (projection.model.derived) throw stageActionOff();
      const { stage, index } = findStage(projection, input.stageKey);
      if (projection.canceled || index !== projection.currentIndex || !workingStates.has(stateAt(projection, index))) throw stageNotOpen();
      if (projection.lockedKeys.has(stage.key)) throw stageLocked();
      const [row] = await tx.select({ submittedAt: orderStageProgress.submittedAt, reviewedAt: orderStageProgress.reviewedAt, completedAt: orderStageProgress.completedAt })
        .from(orderStageProgress)
        .where(and(eq(orderStageProgress.orderId, view.id), eq(orderStageProgress.workflowVersionId, view.workflowVersionId), eq(orderStageProgress.stageKey, stage.key)))
        .limit(1).for("update");
      const times = [row?.submittedAt, row?.reviewedAt, row?.completedAt].filter((value): value is Date => value instanceof Date);
      const removableAfter = times.length ? new Date(Math.max(...times.map((value) => value.getTime()))) : null;
      return {
        orderId: view.id, orderPublicId: view.publicId, ownerUserId: view.ownerUserId, statusKey: view.statusKey, stageKey: stage.key, removableAfter,
        documents: stage.actions.uploadDocuments, audio: stage.actions.recordAudio || stage.actions.uploadAudio,
      };
    },

    /** Assurance (D4) phaseWork adapter: the same projection, no new transaction. */
    async resolveQuestionStage(order: OrderAccessView, stageKey: string, db: DbOrTx): Promise<ResolvedQuestionStage | null> {
      const bound = await deps.workflows.byVersionId(db, order.workflowVersionId);
      const projection = await project(db, order, bound);
      const index = projection.model.stages.findIndex((stage) => stage.key === stageKey);
      if (index < 0 || projection.model.derived) return null;
      const stage = projection.model.stages[index]!;
      const state = stateAt(projection, index);
      const locked = projection.lockedKeys.has(stage.key);
      const current = index === projection.currentIndex;
      return {
        customerReadable: isViewable(projection, index) && state !== "future",
        customerWritable: current && workingStates.has(state) && !locked && !projection.canceled,
        staffQuestionsWritable: !projection.canceled && (state === "future" || workingStates.has(state)),
        answersEnabled: stage.actions.answerQuestions,
        adminTasks: stage.adminTasks,
      };
    },

    /** Portable ops (D12): folders + file sync of one stage of the pinned version. Null for formats 1/2 or unknown. */
    async getOrderStageFileSync(input: { orderPublicId: string; stageKey: string }, tx: DbOrTx): Promise<StageFileSyncPlan | null> {
      const row = await loadOrderRow(tx, input.orderPublicId, false).catch(() => null);
      if (!row) return null;
      const bound = await deps.workflows.byVersionId(tx, row.workflowVersionId);
      const model = stageModelOf(bound.definition);
      if (model.derived) return null;
      const stage = model.stages.find((candidate) => candidate.key === input.stageKey);
      return stage ? { key: stage.key, folders: stage.folders, fileSync: stage.fileSync } : null;
    },

    refreshAttentionInTx: (orderId: number, tx: Tx) => runtime.refreshAttentionInTx(orderId, tx),

    /** Engagement (D5): context for a stage action bundle run (trusted; caller authorised). */
    async contextForRun(orderPublicId: string, tx: DbOrTx) {
      const row = await loadOrderRow(tx, orderPublicId, false);
      const bound = await deps.workflows.byVersionId(tx, row.workflowVersionId);
      const model = stageModelOf(bound.definition);
      const index = stageIndexOfStatus(model, row.statusKey);
      return {
        orderId: row.id,
        workflowVersionId: row.workflowVersionId,
        statusKey: row.statusKey,
        paymentState: row.paymentState,
        currentStageKey: index >= 0 ? model.stages[index]!.key : null,
        stages: model.derived ? [] : model.stages,
        completionRevision: row.completionRevision,
        progressPercent: row.progressPercent ?? 0,
      };
    },

    /** Engagement (D5): status change of a human-confirmed bundle run — allowed transition, or audited admin override. */
    async applyStageStatus(input: { orderPublicId: string; toStatus: string; actor: SessionPrincipal; runPublicId: string; override?: { reason: string } }, tx: Tx) {
      if (!roleHasCapability(input.actor.role, "orders.stage.run")) throw forbidden("CAPABILITY_NOT_GRANTED");
      const row = await loadOrderRow(tx, input.orderPublicId, true);
      const result = await deps.orders.applyStatusInTx(tx, {
        orderId: row.id,
        toStatus: input.toStatus,
        principal: input.actor,
        actor: staffActor(input.actor),
        mode: input.override ? "override" : "transition",
        reasonCode: "STAGE_RUN",
        ...(input.override ? { overrideReason: input.override.reason } : {}),
      });
      return { fromStatus: result.fromStatus, toStatus: result.toStatus, version: result.version };
    },

    /** Engagement (D5): explicit completion percent, fenced by `completion_revision` (stale ⇒ applied: false). */
    async applyCompletionPercent(input: { orderPublicId: string; percent: number; expectedRevision: number; source: "stage_run" | "rule" | "job"; sourceRef: string }, tx: Tx) {
      if (!Number.isInteger(input.percent) || input.percent < 0 || input.percent > 100) throw validation("PERCENT_INVALID", "The percentage must be a whole number from 0 to 100.");
      const row = await loadOrderRow(tx, input.orderPublicId, true);
      if (row.completionRevision !== input.expectedRevision) return { applied: false, revision: row.completionRevision, progressPercent: row.progressPercent ?? 0 };
      const revision = row.completionRevision + 1;
      await tx.update(orders).set({ completionPercent: input.percent, completionRevision: revision }).where(eq(orders.id, row.id));
      const recalc = await runtime.recalcInTx(tx, row.id);
      await record(tx, null, "order.progress.completion_applied", row.publicId, { percent: input.percent, source: input.source, source_ref: input.sourceRef.slice(0, 128), shown: recalc.progressPercent });
      return { applied: true, revision, progressPercent: recalc.progressPercent };
    },
  };
}

export type StagesService = ReturnType<typeof createStagesService>;

/* ============================================================================================= payments (D9) */

export interface OrderPaymentsDeps {
  clock: Clock;
  audit: AuditEmitter;
  logger: Logger;
  workflows: Pick<WorkflowService, "byVersionId">;
  orders: Pick<OrderService, "applyStatusInTx">;
  runtime: StageRuntime;
}

export function createOrderPaymentsPort(deps: OrderPaymentsDeps) {
  async function lockOrder(tx: Tx, orderPublicId: string) {
    const [row] = await tx.select().from(orders).where(eq(orders.publicId, orderPublicId)).limit(1).for("update");
    if (!row) throw ORDER_NOT_FOUND();
    return row;
  }

  async function recordChange(tx: Tx, orderPublicId: string, from: OrderPaymentState, to: OrderPaymentState, ref: string) {
    await deps.audit.record(
      {
        category: "business",
        eventName: "order.payment_state.changed",
        action: "update",
        outcome: "completed",
        actor: { role: "system" },
        resource: { type: "order", publicId: orderPublicId },
        attributes: { from_state: from, to_state: to, ref: ref.slice(0, 128) },
      },
      tx,
    );
  }

  return {
    /** Compliance (M): in the invoice-paid tx. Idempotent; completes a `completesOn: payment` stage and advances. */
    async onInvoicePaidInTx(
      input: { orderPublicId: string; invoicePublicId: string; paidAt: Date; method: "stripe" | "manual"; amountMinor: number; currency: string },
      tx: Tx,
    ): Promise<{ paymentState: OrderPaymentState; stageCompleted: string | null; advancedTo: string | null }> {
      const row = await lockOrder(tx, input.orderPublicId);
      if (row.paymentState === "paid") return { paymentState: "paid", stageCompleted: null, advancedTo: null };
      await tx.update(orders).set({ paymentState: "paid", paidAt: input.paidAt }).where(eq(orders.id, row.id));
      await recordChange(tx, row.publicId, row.paymentState, "paid", input.invoicePublicId);
      const bound = await deps.workflows.byVersionId(tx, row.workflowVersionId);
      const model = stageModelOf(bound.definition);
      let stageCompleted: string | null = null;
      let advancedTo: string | null = null;
      const index = stageIndexOfStatus(model, row.statusKey);
      const stage = index >= 0 ? model.stages[index]! : null;
      if (!model.derived && stage?.completesOn === "payment" && row.lockState === "none") {
        const rows = await deps.runtime.progressRows(tx, row.id, row.workflowVersionId, true);
        await deps.runtime.openStage(tx, row.id, row.workflowVersionId, stage, rows);
        const [progress] = (await deps.runtime.progressRows(tx, row.id, row.workflowVersionId, true)).filter((candidate) => candidate.stageKey === stage.key);
        if (progress) await deps.runtime.markAccepted(tx, progress, "payment");
        await deps.runtime.applyStageCompletionInTx(tx, {
          orderId: row.id,
          bound,
          stages: [stage],
          trigger: "stage_payment",
        });
        stageCompleted = stage.key;
        const targets = model.stages[index + 1]?.statusKeys ?? [];
        for (const actor of ["api", "staff", "admin"] as const) {
          const allowed = new Set(transitionsFrom(bound.definition, row.statusKey, actor).map((transition) => transition.to));
          const target = targets.find((candidate) => allowed.has(candidate));
          if (!target) continue;
          try {
            await deps.orders.applyStatusInTx(tx, { orderId: row.id, toStatus: target, principal: null, actor, mode: "transition", reasonCode: "INVOICE_PAID" });
            advancedTo = target;
          } catch (error) {
            // Payment must never fail because the order cannot move (e.g. an acceptance gate): staff move it later.
            if (!(error instanceof DomainError)) throw error;
            deps.logger.warn("paid order could not advance", { orderPublicId: row.publicId, reasonCode: error.reasonCode });
          }
          break;
        }
      }
      if (!advancedTo) await deps.runtime.recalcInTx(tx, row.id);
      return { paymentState: "paid", stageCompleted, advancedTo };
    },

    /** Compliance / payments (M): async payment events. Never moves the status. */
    async onPaymentEventInTx(input: { orderPublicId: string; kind: "pending_async" | "failed" | "refunded" | "partially_refunded"; eventRef: string }, tx: Tx): Promise<{ paymentState: OrderPaymentState }> {
      const row = await lockOrder(tx, input.orderPublicId);
      const current = row.paymentState;
      let next: OrderPaymentState = current;
      if (input.kind === "refunded") next = "refunded";
      else if (input.kind === "partially_refunded") next = current === "refunded" ? current : "partially_refunded";
      else if (input.kind === "pending_async") next = current === "unpaid" || current === "not_required" ? "pending_async" : current;
      else if (input.kind === "failed") next = current === "pending_async" ? "unpaid" : current;
      if (next !== current) {
        await tx.update(orders).set({ paymentState: next }).where(eq(orders.id, row.id));
        await recordChange(tx, row.publicId, current, next, input.eventRef);
      }
      return { paymentState: next };
    },
  };
}

export type OrderPaymentsPort = ReturnType<typeof createOrderPaymentsPort>;

/** Used by findState-based callers that need the stage of a status (re-export for API consumers). */
export { findState };
