/**
 * Increment 07 (D1): pure helpers for format-3 workflows ("Phases" in the UI; `stage` in code).
 *
 * A format-3 definition stores `stages` and no `phases` / `state.phase`. At runtime (`workflows.byVersionId`) the
 * definition is COMPILED onto the format-2 machinery: `phases` = the stages and `state.phase` = the owning stage, so
 * requirement slots, `order_phase_locks` (keyed by stage key) and gates work unchanged. Formats 1 and 2 show derived
 * stages (`deriveStages`) that never lock and never run actions.
 */
import { deriveStages, stageCustomerSubmits, stageTeamAccepts, type WorkflowStage } from "../../../shared/workflowStages.js";
import { conflict } from "../../core/errors.js";
import { findState, isCancelState, transitionsFrom, type WorkflowDefinition, type WorkflowState } from "./workflowTypes.js";

export type WorkflowFormat = 1 | 2 | 3;

export interface StageModel {
  format: WorkflowFormat;
  derived: boolean;
  stages: WorkflowStage[];
  /** status key → stage key (statuses outside every stage, e.g. canceled, are absent). */
  statusToStage: Map<string, string>;
}

export function workflowFormatOf(definition: Pick<WorkflowDefinition, "stages" | "phases" | "states">): WorkflowFormat {
  if (definition.stages?.length) return 3;
  if (definition.phases?.length || definition.states.some((state) => state.requirements)) return 2;
  return 1;
}

/** Runtime copy of a stored definition: format 3 gains `phases` + `state.phase` from its enabled stages; others unchanged. */
export function compileRuntimeDefinition(definition: WorkflowDefinition): WorkflowDefinition {
  const stages = definition.stages;
  if (!stages?.length) return definition;
  // Increment 27 (H-27a.4, D4): disabled phases are absent from the published runtime.
  const activeStages = stages.filter((stage) => stage.disabled !== true);
  const owner = new Map<string, string>();
  for (const stage of activeStages) for (const key of stage.statusKeys) if (!owner.has(key)) owner.set(key, stage.key);
  return {
    ...definition,
    phases: activeStages.map((stage) => ({ key: stage.key, label: stage.customerLabel })),
    states: definition.states.map((state): WorkflowState => {
      const phase = owner.get(state.key);
      if (phase) return { ...state, phase };
      const { phase: _ignored, ...rest } = state;
      return rest;
    }),
  };
}

/**
 * Increment 27 (§6.1, H-27a.4, D4, N-27m, L-27p):
 * Returns the `disabled: true` stage owning `statusKey` on `definition`, if any.
 */
export function disabledStageOwningStatus(
  definition: Pick<WorkflowDefinition, "stages">,
  statusKey: string,
): WorkflowStage | undefined {
  const stages = definition.stages;
  if (!stages?.length) return undefined;
  return stages.find((stage) => stage.disabled === true && stage.statusKeys.includes(statusKey));
}

/**
 * Increment 27 (§6.1, §11.2, H-27a.4, D4, N-27m, L-27p):
 * Refuses any target status owned by a `disabled: true` phase on this order's bound workflow version.
 * Evaluated strictly against `bound.definition` (the order's bound `workflowVersionId`), never globally.
 */
export function assertStatusTargetOpen(
  bound: { definition: Pick<WorkflowDefinition, "stages"> },
  toStatus: string,
): void {
  const disabledOwner = disabledStageOwningStatus(bound.definition, toStatus);
  if (disabledOwner) {
    // L-27aq: error is surfaced on customer routes and public APIs — never expose staffLabel.
    throw conflict(
      "STAGE_DISABLED",
      "This workflow phase is disabled on this workflow version and cannot be entered.",
    );
  }
}

const modelCache = new WeakMap<WorkflowDefinition, StageModel>();

/** Stages of a (runtime or stored) definition: explicit enabled stages for format 3, derived otherwise. */
export function stageModelOf(definition: WorkflowDefinition): StageModel {
  const cached = modelCache.get(definition);
  if (cached) return cached;
  const format = workflowFormatOf(definition);
  const stages = format === 3 ? definition.stages!.filter((stage) => stage.disabled !== true) : deriveStages(definition);
  const statusToStage = new Map<string, string>();
  for (const stage of stages) for (const key of stage.statusKeys) if (!statusToStage.has(key)) statusToStage.set(key, stage.key);
  const model: StageModel = { format, derived: format !== 3, stages, statusToStage };
  modelCache.set(definition, model);
  return model;
}

export function stageIndexOfStatus(model: StageModel, statusKey: string): number {
  const key = model.statusToStage.get(statusKey);
  return key === undefined ? -1 : model.stages.findIndex((stage) => stage.key === key);
}

/** Any customer-facing action or a submit-and-lock step makes a stage "actionable" (D3). */
export function stageHasCustomerWork(stage: WorkflowStage): boolean {
  return stage.progression === "submit_lock" || stage.completesOn === "customer" || Object.values(stage.actions).some(Boolean);
}

/**
 * Lead ruling (QA e8fe1ec): the customer gets Next only on a "next" phase with at least one enabled customer action
 * that does not complete on payment. Payment phases complete from the payment state or a staff status change;
 * phases with nothing for the customer are completed by staff or by status.
 */
export function customerMayNext(stage: Pick<WorkflowStage, "progression" | "actions" | "completesOn">): boolean {
  return stage.progression === "next" && stage.completesOn !== "payment" && Object.values(stage.actions).some(Boolean);
}

/** The submit-and-lock phase that owns `statusKey` on a format-3 model (null otherwise). */
export function submitLockStageOf(model: StageModel, statusKey: string): WorkflowStage | null {
  if (model.derived) return null;
  const index = stageIndexOfStatus(model, statusKey);
  const stage = index >= 0 ? model.stages[index]! : null;
  return stage?.progression === "submit_lock" ? stage : null;
}

/**
 * Increment 21 (R12a): the format-3 phase owning `statusKey` that a customer may not leave by a status change in its
 * current run `state` (null = free to leave). A phase the customer must submit (Submit and lock, or completes on
 * customer submit) blocks until submitted, in review or accepted; a phase with team review blocks until accepted.
 * Returns the reason so the caller can say which.
 */
export function customerExitBlockReason(model: StageModel, statusKey: string, state: string | null): "submit_required" | "review_pending" | null {
  if (model.derived) return null;
  const index = stageIndexOfStatus(model, statusKey);
  const stage = index >= 0 ? model.stages[index]! : null;
  if (!stage) return null;
  return phaseExitBlock(stage, state, false);
}

/* ------------------------------------------------------------ increment 21: the customer's step (one predicate) */

/**
 * QA click-through 3d314197 (dead end): every caller that decides what the customer may do on a format-3 phase —
 * the workspace (`canSubmit` / `canNext` / `waitingOn`), the customer status choices on `orders.get`, the status
 * change guard (`customerExitBlocked`), the Next/Submit mutation and the moves after a submit or a team accept —
 * reads the functions below, so the stage model and the exit guard agree by construction.
 */
export type CustomerChoiceKind = "next_phase" | "same_phase" | "terminal" | "other";
export interface CustomerChoice {
  to: string;
  kind: CustomerChoiceKind;
}
export type CustomerWaitingOn = "payment" | "team" | "status_action" | null;
export type PhaseRunState = "future" | "open" | "submitted" | "in_review" | "accepted" | "reopened";

/** Why the customer may not leave `stage` in run `state` by a non-cancel status change (`samePhaseMove` = a move to a
 *  non-terminal status of the same phase, allowed while the team reviews: review L-B). */
export function phaseExitBlock(stage: Pick<WorkflowStage, "progression" | "completesOn" | "adminTasks">, state: string | null, samePhaseMove: boolean): "submit_required" | "review_pending" | null {
  if (!stageCustomerSubmits(stage)) return null;
  if (state !== "submitted" && state !== "in_review" && state !== "accepted") return "submit_required";
  if (stageTeamAccepts(stage) && state !== "accepted" && !samePhaseMove) return "review_pending";
  return null;
}

/** The customer's non-cancel status choices from `statusKey` (definition order), classified against the phase owning
 *  `statusKey`. Cancel is never a "choice": it is always offered separately. QA (3:18 PM, older formats): derived
 *  formats 1/2 too, so a customer-decision status there (e.g. Approve / Request changes) is offered, not a dead end;
 *  the format-3 automatic moves never run on derived orders (their stage actions are refused with STAGE_ACTION_OFF). */
export function customerChoicesFrom(definition: WorkflowDefinition, model: StageModel, statusKey: string): CustomerChoice[] {
  const index = stageIndexOfStatus(model, statusKey);
  const nextKeys = index >= 0 ? (model.stages[index + 1]?.statusKeys ?? []) : [];
  const choices: CustomerChoice[] = [];
  for (const transition of transitionsFrom(definition, statusKey, "customer")) {
    if (transition.to === statusKey || choices.some((choice) => choice.to === transition.to)) continue;
    const target = findState(definition, transition.to);
    if (!target || isCancelState(target)) continue;
    const kind: CustomerChoiceKind =
      target.kind === "terminal" ? "terminal" : nextKeys.includes(transition.to) ? "next_phase" : index >= 0 && stageIndexOfStatus(model, transition.to) === index ? "same_phase" : "other";
    choices.push({ to: transition.to, kind });
  }
  return choices;
}

/** The choices `customerChoicesFrom` returns that the exit guard lets the customer make in run `state`. */
export function offeredCustomerChoices(stage: Pick<WorkflowStage, "progression" | "completesOn" | "adminTasks">, state: string | null, choices: readonly CustomerChoice[]): CustomerChoice[] {
  return choices.filter((choice) => phaseExitBlock(stage, state, choice.kind === "same_phase") === null);
}

/**
 * Lead ruling (a): after an automatic-accept submit the order moves by itself only when the customer has exactly ONE
 * non-cancel choice that leaves the phase and it leads into the next phase. One terminal choice, or two or more choices: the customer
 * decides. No choice: the status waits for staff (the final phase always does).
 */
export function autoAdvanceTarget(choices: readonly CustomerChoice[]): string | null {
  const leaving = leavingChoices(choices);
  return leaving.length === 1 && leaving[0]!.kind === "next_phase" ? leaving[0]!.to : null;
}

/** Choices that leave the phase. A move between the phase's own statuses (e.g. into its review status) is not a
 *  decision about how the phase ends, so it never stops the automatic move. */
export function leavingChoices(choices: readonly CustomerChoice[]): CustomerChoice[] {
  return choices.filter((choice) => choice.kind !== "same_phase");
}

/**
 * Lead ruling (b): after a team accept. Exactly one forward customer choice → move along it (a system move);
 * the customer has two or more choices, or one that is not forward → the customer decides (no move);
 * no customer choice → today's behaviour (the caller's first staff transition into the next phase, else none).
 */
export function teamAcceptMove(choices: readonly CustomerChoice[]): { kind: "customer_choice"; to: string } | { kind: "customer_decides" } | { kind: "staff" } {
  const single = autoAdvanceTarget(choices);
  if (single) return { kind: "customer_choice", to: single };
  return leavingChoices(choices).length > 0 ? { kind: "customer_decides" } : { kind: "staff" };
}

export interface CustomerPhaseStepInput {
  stage: Pick<WorkflowStage, "progression" | "completesOn" | "adminTasks" | "actions">;
  state: PhaseRunState;
  /** The order's owner, the current phase, the order not locked, canceled or at a terminal status (any format). */
  active: boolean;
  /** The phase is locked by Submit and lock. */
  phaseLocked: boolean;
  /** `customerChoicesFrom` the order's current status. */
  choices: readonly CustomerChoice[];
}

export interface CustomerPhaseStep {
  canSubmit: boolean;
  canNext: boolean;
  /** Why there is no Next/Submit: "status_action" = the customer picks one of `offered`; "team" / "payment" = waiting. */
  waitingOn: CustomerWaitingOn;
  /** The non-cancel status choices the customer is offered (and the server accepts). */
  offered: CustomerChoice[];
}

/**
 * The customer's affordance on a phase. Invariant (tested over the whole matrix): when `active`, exactly one of
 * canSubmit, canNext or a non-null waitingOn holds, and waitingOn "status_action" implies `offered` is non-empty.
 */
export function customerPhaseStep(input: CustomerPhaseStepInput): CustomerPhaseStep {
  const { stage, state } = input;
  const offered = offeredCustomerChoices(stage, state, input.choices);
  const none: CustomerPhaseStep = { canSubmit: false, canNext: false, waitingOn: null, offered };
  if (!input.active) return none;
  const working = (state === "open" || state === "reopened") && !input.phaseLocked;
  if (working) {
    // R12a: a phase the customer submits offers Submit until it is submitted (its choices come after acceptance).
    if (stageCustomerSubmits(stage)) return { ...none, canSubmit: true };
    if (customerMayNext(stage)) {
      // QA (UI foundation maintainer #3): a customer choice into the next phase finishes it; Next would only duplicate it.
      return offered.some((choice) => choice.kind === "next_phase") ? { ...none, waitingOn: "status_action" } : { ...none, canNext: true };
    }
    if (stage.completesOn === "payment") return { ...none, waitingOn: "payment" };
    return { ...none, waitingOn: offered.length > 0 ? "status_action" : "team" };
  }
  // Submitted, in review, accepted (or locked): the customer picks among the offered choices, else waits for the team.
  return { ...none, waitingOn: offered.length > 0 ? "status_action" : "team" };
}

/** The mutation a working phase is finished with (R9/R10): Submit when the customer submits it, else Next. */
export function customerStepKind(stage: Pick<WorkflowStage, "progression" | "completesOn">): "submit" | "next" {
  return stageCustomerSubmits(stage) ? "submit" : "next";
}

/** The text a customer acknowledges when a submit-and-lock phase has no custom message. */
export const STANDARD_LOCK_WARNING =
  "When you submit this phase it is locked. You will not be able to add, change or remove anything in it unless our team reopens it.";

export function stageAckText(stage: Pick<WorkflowStage, "acknowledgement">): string {
  const message = stage.acknowledgement.message?.trim();
  return message ? message : STANDARD_LOCK_WARNING;
}

/* ------------------------------------------------------------------ seeded standard workflow (format 3) */

export const STANDARD_V3_WORKFLOW_KEY = "readypackets_standard";
export const STANDARD_V3_WORKFLOW_NAME = "ReadyPackets standard workflow";

const off = { uploadDocuments: false, answerQuestions: false, recordAudio: false, uploadAudio: false, teamFileReview: false };
const folders = { documents: "{phase_key}/Docs", audio: "{phase_key}/Audio" };
const fileSync = { originals: null, conversionStaging: null, intakeDelivery: null };

/**
 * Seeded on new installs as the published default, and prepared as a DRAFT on upgrade (never published for the
 * administrator). Status keys match recovery ops maintainer's built-in status catalogue (`BUILT_IN_STATUS_CATALOG`).
 */
export const STANDARD_V3_DEFINITION: WorkflowDefinition = {
  states: [
    { key: "awaiting_payment", label: "Awaiting payment", customerLabel: "Awaiting payment", kind: "initial", tone: "warning" },
    { key: "intake_open", label: "Intake open", customerLabel: "Upload your materials", kind: "active", tone: "warning" },
    { key: "in_review", label: "Intake review", customerLabel: "In review", kind: "active", tone: "info" },
    { key: "in_progress", label: "Synthesis", customerLabel: "In progress", kind: "active", tone: "info" },
    { key: "awaiting_customer", label: "Customer review", customerLabel: "Ready for your review", kind: "active", tone: "warning" },
    { key: "revisions", label: "Revisions", customerLabel: "Revisions in progress", kind: "active", tone: "info" },
    { key: "delivery_preparing", label: "Preparing delivery", customerLabel: "Preparing delivery", kind: "active", tone: "info" },
    { key: "delivered", label: "Delivered", customerLabel: "Delivered", kind: "active", tone: "success" },
    { key: "completed", label: "Closed", customerLabel: "Closed", kind: "terminal", tone: "success" },
    { key: "canceled", label: "Canceled", customerLabel: "Canceled", kind: "terminal", tone: "neutral" },
  ],
  transitions: [
    { from: "awaiting_payment", to: "intake_open", allowedBy: ["staff", "admin", "api"], notifyCustomer: true, requiresNote: false, actionLabel: "Confirm payment" },
    { from: "awaiting_payment", to: "canceled", allowedBy: ["customer", "staff", "admin"], notifyCustomer: true, requiresNote: false },
    { from: "intake_open", to: "in_review", allowedBy: ["customer", "staff", "admin"], notifyCustomer: false, requiresNote: false, actionLabel: "Submit intake" },
    { from: "intake_open", to: "canceled", allowedBy: ["staff", "admin"], notifyCustomer: true, requiresNote: true },
    { from: "in_review", to: "intake_open", allowedBy: ["staff", "admin"], notifyCustomer: true, requiresNote: true, actionLabel: "Ask for more information" },
    { from: "in_review", to: "in_progress", allowedBy: ["staff", "admin"], notifyCustomer: true, requiresNote: false, actionLabel: "Start synthesis" },
    { from: "in_review", to: "canceled", allowedBy: ["staff", "admin"], notifyCustomer: true, requiresNote: true },
    { from: "in_progress", to: "awaiting_customer", allowedBy: ["staff", "admin"], notifyCustomer: true, requiresNote: false, actionLabel: "Send for customer review" },
    { from: "in_progress", to: "canceled", allowedBy: ["admin"], notifyCustomer: true, requiresNote: true },
    { from: "awaiting_customer", to: "delivery_preparing", allowedBy: ["customer", "staff", "admin"], notifyCustomer: false, requiresNote: false, actionLabel: "Approve" },
    { from: "awaiting_customer", to: "revisions", allowedBy: ["customer", "staff", "admin"], notifyCustomer: false, requiresNote: true, actionLabel: "Request changes" },
    { from: "revisions", to: "awaiting_customer", allowedBy: ["staff", "admin"], notifyCustomer: true, requiresNote: false, actionLabel: "Send revised version" },
    { from: "delivery_preparing", to: "delivered", allowedBy: ["staff", "admin"], notifyCustomer: true, requiresNote: false, actionLabel: "Deliver" },
    { from: "delivered", to: "completed", allowedBy: ["customer", "staff", "admin"], notifyCustomer: true, requiresNote: false, actionLabel: "Close order" },
    { from: "delivered", to: "delivery_preparing", allowedBy: ["staff", "admin"], notifyCustomer: true, requiresNote: true, actionLabel: "Reopen delivery" },
  ],
  stages: [
    {
      key: "payment_confirmed",
      // Lead QA: "Payment" reads right while the step is current and unpaid (key unchanged; published versions keep theirs).
      customerLabel: "Payment",
      staffLabel: "Payment",
      statusKeys: ["awaiting_payment"],
      actions: { ...off },
      folders: { ...folders },
      fileSync: { ...fileSync },
      acknowledgement: { policy: "none" },
      progression: "next",
      adminTasks: [],
      completesOn: "payment",
      weight: 1,
    },
    {
      key: "phase_1_intake",
      customerLabel: "Phase 1 intake",
      staffLabel: "Phase 1 intake",
      statusKeys: ["intake_open", "in_review"],
      actions: { uploadDocuments: true, answerQuestions: true, recordAudio: true, uploadAudio: true, teamFileReview: false },
      folders: { ...folders },
      fileSync: { ...fileSync },
      acknowledgement: { policy: "required" },
      progression: "submit_lock",
      adminTasks: ["assign_questions", "review_submission"],
      completesOn: "manual",
      weight: 1,
    },
    {
      key: "phase_2_synthesis",
      customerLabel: "Phase 2 synthesis",
      staffLabel: "Phase 2 synthesis",
      statusKeys: ["in_progress"],
      actions: { ...off },
      folders: { ...folders },
      fileSync: { ...fileSync },
      acknowledgement: { policy: "none" },
      progression: "next",
      adminTasks: ["upload_team_document", "run_automation"],
      completesOn: "manual",
      weight: 1,
    },
    {
      key: "phase_3_review",
      customerLabel: "Phase 3 review",
      staffLabel: "Phase 3 review",
      statusKeys: ["awaiting_customer", "revisions"],
      actions: { uploadDocuments: true, answerQuestions: true, recordAudio: false, uploadAudio: false, teamFileReview: true },
      folders: { ...folders },
      fileSync: { ...fileSync },
      acknowledgement: { policy: "none" },
      progression: "next",
      adminTasks: ["upload_team_document", "assign_questions"],
      completesOn: "manual",
      weight: 1,
    },
    {
      key: "phase_4_delivery",
      customerLabel: "Phase 4 delivery",
      staffLabel: "Phase 4 delivery",
      statusKeys: ["delivery_preparing"],
      actions: { ...off },
      folders: { ...folders },
      fileSync: { ...fileSync },
      acknowledgement: { policy: "none" },
      progression: "next",
      adminTasks: ["upload_team_document"],
      completesOn: "manual",
      weight: 1,
    },
    {
      key: "delivered",
      customerLabel: "Delivered",
      staffLabel: "Delivered",
      statusKeys: ["delivered"],
      actions: { ...off },
      folders: { ...folders },
      fileSync: { ...fileSync },
      acknowledgement: { policy: "none" },
      progression: "next",
      adminTasks: [],
      completesOn: "manual",
      weight: 1,
    },
    {
      key: "closed",
      customerLabel: "Closed",
      staffLabel: "Closed",
      statusKeys: ["completed"],
      actions: { ...off },
      folders: { ...folders },
      fileSync: { ...fileSync },
      acknowledgement: { policy: "none" },
      progression: "next",
      adminTasks: [],
      completesOn: "manual",
      weight: 1,
    },
  ],
};
