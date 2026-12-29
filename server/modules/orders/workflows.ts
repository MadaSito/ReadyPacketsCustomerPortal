/**
 * Versioned workflow definitions. Orders are bound to the version they started on; publishing a new version
 * affects new orders only (an explicit migration of existing orders is a recorded target, not implemented).
 */
import { and, asc, count, desc, eq, inArray, or } from "drizzle-orm";
import { conflict, DomainError, notFound, validation } from "../../core/errors.js";
import { STEP_UP_MAX_AGE_MS } from "../../trpc/trpc.js";
import { ulid, ULID_PATTERN } from "../../core/ids.js";
import { getRequestContext } from "../../core/requestContext.js";
import { ATTRIBUTE_STRING_RE } from "../audit/envelope.js";
import { scanValue } from "../../observability/redact.js";
import type { ActorCheck } from "./actor.js";
import type { AuditEmitter, Clock, Db, DbOrTx, SessionPrincipal, Tx } from "../../core/types.js";
import {
  orderAcknowledgements,
  orderPhaseLocks,
  orders,
  orderStageProgress,
  orderStatusCatalog,
  orderTaskNotes,
  orderTaskWaivers,
  orderWorkflowDrafts,
  orderWorkflows,
  orderWorkflowVersionLayouts,
  orderWorkflowVersions,
  type WorkflowDraftSource,
} from "./schema.js";
import { orderAdminTasks, orderQuestions } from "./questionsSchema.js";
import { automations, orderCompletionJobs, orderStageRuns } from "../automations/schema.js";
import { orderPolicyAcceptances } from "../compliance/acceptanceSchema.js";
import type { OrderStatusCategory } from "../../../shared/orderStatusCatalog.js";
import { liveOrderPredicate } from "./trashGate.js";
import { compileRuntimeDefinition, STANDARD_V3_DEFINITION, STANDARD_V3_WORKFLOW_KEY, STANDARD_V3_WORKFLOW_NAME } from "./stageModel.js";
import { MAX_STAGE_STATUSES, phaseIssueText, stageAckHasPolicy, stageKeySchema, stripStageDefaults, workflowStageSchema, type WorkflowStage } from "../../../shared/workflowStages.js";
import { diffWorkflowDefinitions, type DiffableWorkflowDefinition, type WorkflowVersionDiff } from "../../../shared/workflowDiff.js";
import { z } from "zod";
import { DEFAULT_WORKFLOW, usesWorkflowRules, workflowDefinitionSchema, type WorkflowDefinition } from "./workflowTypes.js";
import {
  BLANK_DRAFT,
  disabledGatedStageKeysForPublish,
  draftDefinitionSchema,
  hasErrors,
  layoutSchema,
  pruneLayout,
  retiredStageKeysFromLineage,
  toDraft,
  toPhasesDraft,
  toPublishable,
  validateDraft,
  type StageKeyLineageContext,
  type WorkflowDraftDefinition,
  type WorkflowIssue,
  type WorkflowLayout,
} from "./workflowDesign.js";

/** S27-24: workflow issue codes are UPPER_SNAKE; anything else is left out of the audit attribute. */
const ISSUE_CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
/** N-27dq (LD-27-30): `issue_codes` for WORKFLOW_DRAFT_INVALID when no valid issue code was listed. */
export const UNSPECIFIED_ISSUE_CODES = "UNSPECIFIED";

/**
 * S27-24 (LD-27-29): the closed set of publishDraft refusals audited as `workflow.publish.denied`. Anything else
 * (STALE_VERSION, WORKFLOW_DRAFT_NOT_FOUND, WORKFLOW_NOT_FOUND, session/infrastructure errors) is rethrown unchanged
 * without this event.
 */
export const PUBLISH_DENIED_REASON_CODES: ReadonlySet<string> = new Set([
  "WORKFLOW_DRAFT_INVALID",
  "ACTOR_NOT_AUTHORIZED",
  "ACTOR_UNVERIFIABLE",
  "ACCOUNT_STEP_PENDING",
  "STEP_UP_REQUIRED",
  "WORKFLOW_RULES_DISABLED",
  "STAGE_DISABLED_GATE_UNACKNOWLEDGED",
  "STAGE_TARGETS_UNCHECKED",
  "WORKFLOW_KEY_TAKEN",
  "WORKFLOW_CHANGED_SINCE_DRAFT",
  "WORKFLOW_ARCHIVED",
]);

/**
 * Increment 28.7 (C3): closed set of workflow lifecycle refusals audited as
 * `workflow.archive_refused`, `workflow.restore_refused`, or `workflow.delete_refused`.
 * Everything else (`STEP_UP_REQUIRED`, `STALE_VERSION`, `WORKFLOW_NOT_FOUND`, actor/capability
 * errors, and session/infrastructure errors) is rethrown unchanged without emitting these events.
 */
export const WORKFLOW_LIFECYCLE_REFUSAL_REASON_CODES: ReadonlySet<string> = new Set([
  "WORKFLOW_IS_DEFAULT",
  "WORKFLOW_NOT_PUBLISHED",
  "WORKFLOW_DRAFT_EXISTS",
  "WORKFLOW_ALREADY_ARCHIVED",
  "WORKFLOW_NOT_ARCHIVED",
  "WORKFLOW_DELETE_CONFIRMATION_MISMATCH",
  "WORKFLOW_IN_USE",
  "WORKFLOW_IN_USE_BY_RULES",
]);

export interface WorkflowDeps {
  db: Db;
  clock: Clock;
  audit: AuditEmitter;
  /** In-tx actor re-validation (first statement of every admin write; these writes lock no order row). */
  actorCheck: ActorCheck;
  /** Increment 04: reads `orders.workflow_rules.enabled`. Absent = disabled (fail closed). */
  rulesEnabled?: (tx?: Tx) => Promise<boolean>;
  /** L-P1: reads `feature.integrations.production`. Absent = disabled. */
  productionEnabled?: (db?: DbOrTx) => Promise<boolean>;
  /** Increment 07 (D6/D7) + Increment 27 (N-27au): integrations / storage checks of phase webhook and file-sync targets (throws on enabled-phase refusal, returns warnings for disabled phases). */
  checkStageTargets?: (stages: readonly WorkflowStage[], tx: Tx) => Promise<WorkflowIssue[] | void>;
  /**
   * Increment 10 (D2.1): is a phase policy an active customer-facing document with a published portal version?
   * null = the acceptance provider (or its port) is missing. Absent dep ⇒ publish of a policy phase fails closed.
   */
  phasePolicyAvailable?: (policyPublicId: string, db: DbOrTx) => Promise<boolean | null>;
  /**
   * Increment 27 (C8 / N-27g, LD-27-1): the last editor's display name from identity (ports.ts editorDisplayNameInTx).
   * Absent ⇒ `updatedByDisplayName` is always null.
   */
  editorDisplayName?: (db: DbOrTx, userId: number) => Promise<string | null>;
  /**
   * Increment 28.7 (A4): removes any `integrations.production.workflow_auto_queue` map entries for a
   * permanently deleted workflow inside the same transaction. Returns the number of entries removed.
   */
  cleanupAutoQueueInTx?: (workflowPublicId: string, workflowKey: string, tx: Tx) => Promise<number>;
}

/**
 * Increment 27 (C8 / N-27g): the last editor's name for drafts.get / drafts.save. Identity owns the name, its
 * encryption context and the trash / erasure rules (LD-27-1); this only maps "no editor" or "no lookup" to null.
 */
export async function lastEditorDisplayName(
  lookup: WorkflowDeps["editorDisplayName"], db: DbOrTx, userId: number | null,
): Promise<string | null> {
  if (!lookup || userId === null) return null;
  return lookup(db, userId);
}

/**
 * D2.1 + Increment 27 (N-27au): STAGE_ACK_POLICY_UNAVAILABLE issues for phases whose chosen policy cannot be accepted
 * now. Enabled phases emit a blocking error; disabled phases emit a non-blocking warning ("Fix before enabling this
 * phase.") so a broken policy reference on a disabled phase does not block publishing.
 */
async function stagePolicyIssues(deps: Pick<WorkflowDeps, "phasePolicyAvailable">, stages: readonly WorkflowStage[], db: DbOrTx): Promise<WorkflowIssue[]> {
  const issues: WorkflowIssue[] = [];
  for (const [index, stage] of stages.entries()) {
    const ack = stage.acknowledgement;
    if (!stageAckHasPolicy(ack) || !ack.policyPublicId) continue;
    const available = deps.phasePolicyAvailable ? await deps.phasePolicyAvailable(ack.policyPublicId, db) : null;
    if (available === true) continue;
    if (stage.disabled) {
      issues.push({
        severity: "warning",
        code: "STAGE_ACK_POLICY_DISABLED_WARNING",
        path: `stages.${index}.acknowledgement.policyPublicId`,
        message:
          available === null
            ? phaseIssueText(index, stage, "the policy centre could not be checked. Fix before enabling this phase.")
            : phaseIssueText(index, stage, "the chosen policy is not available. Fix before enabling this phase."),
      });
      continue;
    }
    issues.push({
      severity: "error",
      code: "STAGE_ACK_POLICY_UNAVAILABLE",
      path: `stages.${index}.acknowledgement.policyPublicId`,
      message:
        available === null
          ? phaseIssueText(index, stage, "the policy centre could not be checked. Try again later.")
          : phaseIssueText(index, stage, "the chosen policy is not available. Choose an active policy for customers with a published version."),
    });
  }
  return issues;
}

/** Only phases that already parse are checked on draft save (an unfinished phase is reported by the designer). */
/**
 * Increment 27 (§6.6): drafts may hold an unfinished phase (a fresh clone has no statuses yet). For comparison only,
 * a phase may have no statuses; anything else that does not parse is left out and counted, never echoed back.
 */
const comparableStageSchema = workflowStageSchema.extend({ statusKeys: z.array(stageKeySchema).max(MAX_STAGE_STATUSES) });
function comparableStages(stages: readonly unknown[] | undefined): { stages: WorkflowStage[]; omitted: number } {
  let omitted = 0;
  const parsed = (stages ?? []).flatMap((stage) => {
    const result = comparableStageSchema.safeParse(stage);
    if (!result.success) omitted += 1;
    return result.success ? [result.data as WorkflowStage] : [];
  });
  return { stages: parsed, omitted };
}

export interface WorkflowCompareResult extends WorkflowVersionDiff {
  workflowId: string;
  fromVersionId: string;
  fromVersionNumber: number;
  toVersionId: string | null;
  toVersionNumber: number | null;
  toDraftId: string | null;
  /** Draft phases that could not be read for comparison (unfinished beyond missing statuses). */
  omittedDraftStages: number;
}

function parsedStages(stages: readonly unknown[] | undefined): WorkflowStage[] {
  return (stages ?? []).flatMap((stage) => {
    const parsed = workflowStageSchema.safeParse(stage);
    return parsed.success ? [parsed.data] : [];
  });
}

export interface BoundWorkflow {
  workflowId: number;
  workflowKey: string;
  versionId: number;
  versionNumber: number;
  definition: WorkflowDefinition;
}

const DEFAULT_KEY = "standard";

export type ConvertDefaultResult = { draftId: string; created: boolean; draftName: string; outcome: "created" | "opened" | "needs_confirm" | "converted" };

/**
 * Increment 27 (§6.1 / §6.2, STAGE_KEY_RETIRED_REUSE):
 * Loads the stage-key lineage context for an existing workflow (`workflowId`).
 * - `historicalKeys`: every stage key across every published version of `workflowId`.
 * - `allowedLineageKeys`: stage keys present in any of `allowedVersionIds` (e.g. `baseVersionId` and `restoredFromVersionId`).
 * For a brand-new workflow (`workflowId === null`), returns `undefined` (fresh lineage).
 */
function buildStageKeyLineageFromVersionRows(
  rows: ReadonlyArray<{ id: number; definition: unknown }>,
  allowedVersionIds: readonly (number | null | undefined)[],
): StageKeyLineageContext | undefined {
  if (rows.length === 0) return undefined;
  const allowedIds = new Set(allowedVersionIds.filter((id): id is number => typeof id === "number"));
  const historicalKeys = new Set<string>();
  const allowedLineageKeys = new Set<string>();
  for (const row of rows) {
    const stages = (row.definition as WorkflowDefinition | null)?.stages;
    if (!Array.isArray(stages)) continue;
    const isAllowed = allowedIds.has(row.id);
    for (const stage of stages) {
      if (typeof stage?.key === "string" && stage.key.trim()) {
        const key = stage.key.trim();
        historicalKeys.add(key);
        if (isAllowed) allowedLineageKeys.add(key);
      }
    }
  }
  return { historicalKeys, allowedLineageKeys };
}

export async function loadStageKeyLineage(
  tx: DbOrTx,
  workflowId: number | null,
  allowedVersionIds: readonly (number | null | undefined)[],
): Promise<StageKeyLineageContext | undefined> {
  if (workflowId === null) return undefined;
  const rows = await tx
    .select({ id: orderWorkflowVersions.id, definition: orderWorkflowVersions.definition })
    .from(orderWorkflowVersions)
    .where(eq(orderWorkflowVersions.workflowId, workflowId));
  return buildStageKeyLineageFromVersionRows(rows, allowedVersionIds);
}

export function createWorkflowService(deps: WorkflowDeps) {
  /** Versions are immutable, so caching by id is safe. */
  const versionCache = new Map<number, BoundWorkflow>();

  async function byVersionId(db: DbOrTx, versionId: number): Promise<BoundWorkflow> {
    const cached = versionCache.get(versionId);
    if (cached) return cached;
    const [row] = await db
      .select({ version: orderWorkflowVersions, workflowKey: orderWorkflows.workflowKey })
      .from(orderWorkflowVersions)
      .innerJoin(orderWorkflows, eq(orderWorkflows.id, orderWorkflowVersions.workflowId))
      .where(eq(orderWorkflowVersions.id, versionId))
      .limit(1);
    if (!row) throw notFound("WORKFLOW_NOT_FOUND");
    const bound: BoundWorkflow = {
      workflowId: row.version.workflowId,
      workflowKey: row.workflowKey,
      versionId: row.version.id,
      versionNumber: row.version.versionNumber,
      // Increment 07 (D1): format 3 compiles onto phases / phase locks (stored definition is unchanged).
      definition: compileRuntimeDefinition(workflowDefinitionSchema.parse(row.version.definition)),
    };
    versionCache.set(versionId, bound);
    return bound;
  }

  /**
   * Increment 28.7 (C2b): current-read counterpart of `byVersionId` for the `forShare` path only.
   * On a cache miss, reads the version row by primary key `FOR SHARE` so a version published
   * after this transaction's REPEATABLE READ snapshot is still visible.
   */
  async function byVersionIdCurrentRead(db: DbOrTx, versionId: number): Promise<BoundWorkflow> {
    const cached = versionCache.get(versionId);
    if (cached) return cached;
    const [row] = await db
      .select({ version: orderWorkflowVersions, workflowKey: orderWorkflows.workflowKey })
      .from(orderWorkflowVersions)
      .innerJoin(orderWorkflows, eq(orderWorkflows.id, orderWorkflowVersions.workflowId))
      .where(eq(orderWorkflowVersions.id, versionId))
      .limit(1)
      .for("share");
    if (!row) throw notFound("WORKFLOW_NOT_FOUND");
    const bound: BoundWorkflow = {
      workflowId: row.version.workflowId,
      workflowKey: row.workflowKey,
      versionId: row.version.id,
      versionNumber: row.version.versionNumber,
      definition: compileRuntimeDefinition(workflowDefinitionSchema.parse(row.version.definition)),
    };
    versionCache.set(versionId, bound);
    return bound;
  }

  async function insertVersion(tx: Tx, workflowId: number, versionNumber: number, definition: WorkflowDefinition, actorUserId: number | null) {
    const publicId = ulid(deps.clock.now().getTime());
    await tx.insert(orderWorkflowVersions).values({
      publicId,
      workflowId,
      versionNumber,
      definition,
      createdByUserId: actorUserId,
      createdAt: deps.clock.now(),
    });
    const [row] = await tx.select({ id: orderWorkflowVersions.id }).from(orderWorkflowVersions).where(eq(orderWorkflowVersions.publicId, publicId));
    return row!.id;
  }

  async function currentDefault(db: DbOrTx, options?: { forShare?: boolean }): Promise<BoundWorkflow | null> {
    if (!options?.forShare) {
      const [row] = await db
        .select({ currentVersionId: orderWorkflows.currentVersionId })
        .from(orderWorkflows)
        .where(eq(orderWorkflows.isDefault, true))
        .orderBy(asc(orderWorkflows.id))
        .limit(1);
      return row?.currentVersionId ? byVersionId(db, row.currentVersionId) : null;
    }
    // Increment 28.7 (C2 / C2b): on the common path, read the default id as a plain hint and
    // S-lock only that primary-key row so order creation does not scan-lock unrelated workflows.
    // Under REPEATABLE READ a plain SELECT always reads the transaction's snapshot, so retrying
    // the hint query cannot observe a setDefault committed after the snapshot. When there is no
    // hint or the hinted row is no longer default, fall back once to a current locking read on
    // is_default = true; return null only if that current read finds no default.
    let locked: { isDefault: boolean; currentVersionId: number | null } | undefined;
    const [hint] = await db
      .select({ id: orderWorkflows.id })
      .from(orderWorkflows)
      .where(eq(orderWorkflows.isDefault, true))
      .orderBy(asc(orderWorkflows.id))
      .limit(1);
    if (hint) {
      const [byId] = await db
        .select({ isDefault: orderWorkflows.isDefault, currentVersionId: orderWorkflows.currentVersionId })
        .from(orderWorkflows)
        .where(eq(orderWorkflows.id, hint.id))
        .limit(1)
        .for("share");
      if (byId?.isDefault) locked = byId;
    }
    if (!locked) {
      const [current] = await db
        .select({ isDefault: orderWorkflows.isDefault, currentVersionId: orderWorkflows.currentVersionId })
        .from(orderWorkflows)
        .where(eq(orderWorkflows.isDefault, true))
        .orderBy(asc(orderWorkflows.id))
        .limit(1)
        .for("share");
      if (current?.isDefault) locked = current;
    }
    if (!locked?.currentVersionId) return null;
    return byVersionIdCurrentRead(db, locked.currentVersionId);
  }

  /** Inserts the standard workflow as the default (caller verified none exists). `principal` null = system. */
  async function installStandardTx(tx: Tx, principal: SessionPrincipal | null): Promise<BoundWorkflow> {
    const [taken] = await tx.select({ id: orderWorkflows.id }).from(orderWorkflows).where(eq(orderWorkflows.workflowKey, DEFAULT_KEY)).limit(1);
    if (taken) throw conflict("WORKFLOW_KEY_TAKEN", "A workflow with the key “standard” already exists. Make it the default instead.");
    const publicId = ulid(deps.clock.now().getTime());
    await tx.insert(orderWorkflows).values({ publicId, workflowKey: DEFAULT_KEY, name: "Standard", isDefault: true });
    const [workflow] = await tx.select({ id: orderWorkflows.id }).from(orderWorkflows).where(eq(orderWorkflows.publicId, publicId));
    const versionId = await insertVersion(tx, workflow!.id, 1, DEFAULT_WORKFLOW, principal?.userId ?? null);
    await tx.update(orderWorkflows).set({ currentVersionId: versionId }).where(eq(orderWorkflows.id, workflow!.id));
    await deps.audit.record(
      {
        category: principal ? "admin" : "system",
        eventName: "workflow.changed",
        action: "create",
        outcome: "completed",
        actor: principal ? { userId: principal.userId, role: principal.role } : { role: "system" },
        resource: { type: "order_workflow", publicId },
        reasonCode: principal ? "STANDARD_INSTALLED" : "DEFAULT_INSTALLED",
        safeCounts: { states: DEFAULT_WORKFLOW.states.length, transitions: DEFAULT_WORKFLOW.transitions.length },
      },
      tx,
    );
    return byVersionId(tx, versionId);
  }

  /** Increment 28.7 (A4): recursively checks parsed automation rule JSON for a reference to `workflowKey`. */
  function ruleReferencesWorkflowKey(node: unknown, workflowKey: string): boolean {
    if (node === null || node === undefined) return false;
    if (Array.isArray(node)) return node.some((item) => ruleReferencesWorkflowKey(item, workflowKey));
    if (typeof node !== "object") return false;
    const obj = node as Record<string, unknown>;
    const field = obj.field;
    if (field === "workflow_key" || field === "workflowKey" || field === "order.workflow_key") {
      const val = obj.value;
      if (typeof val === "string" && val.trim() === workflowKey) return true;
      if (Array.isArray(val) && val.some((entry) => typeof entry === "string" && entry.trim() === workflowKey)) return true;
    }
    if (typeof obj.workflowKey === "string" && obj.workflowKey.trim() === workflowKey) return true;
    if (typeof obj.workflow_key === "string" && obj.workflow_key.trim() === workflowKey) return true;
    return Object.values(obj).some((child) => ruleReferencesWorkflowKey(child, workflowKey));
  }

  /** Increment 28.7 (A4): counts automation rules whose conditions or actions reference `workflowKey`. */
  async function countAutomationRulesReferencingWorkflowInTx(tx: Tx, workflowKey: string): Promise<number> {
    const rows = await tx
      .select({ id: automations.id, conditionsJson: automations.conditionsJson, actionsJson: automations.actionsJson })
      .from(automations);
    let matches = 0;
    for (const row of rows) {
      let hit = false;
      for (const raw of [row.conditionsJson, row.actionsJson]) {
        if (!raw || !raw.includes(workflowKey)) continue;
        try {
          if (ruleReferencesWorkflowKey(JSON.parse(raw), workflowKey)) {
            hit = true;
            break;
          }
        } catch {
          // Fail closed: raw JSON contains workflowKey and could not be parsed.
          hit = true;
          break;
        }
      }
      if (hit) matches += 1;
    }
    return matches;
  }

  /** Increment 28.7 (A3): counts rows across `orders` and all 10 per-order child tables referencing any version of a workflow. */
  async function countWorkflowVersionUsageInTx(
    tx: Tx,
    versionIds: readonly number[],
  ): Promise<{ orderCount: number; relatedCount: number }> {
    if (versionIds.length === 0) return { orderCount: 0, relatedCount: 0 };
    const [
      [ordRow],
      [lockRow],
      [ackRow],
      [noteRow],
      [waiverRow],
      [progressRow],
      [questionRow],
      [adminTaskRow],
      [stageRunRow],
      [completionJobRow],
      [policyAccRow],
    ] = await Promise.all([
      tx.select({ n: count() }).from(orders).where(inArray(orders.workflowVersionId, versionIds)),
      tx.select({ n: count() }).from(orderPhaseLocks).where(inArray(orderPhaseLocks.workflowVersionId, versionIds)),
      tx.select({ n: count() }).from(orderAcknowledgements).where(inArray(orderAcknowledgements.workflowVersionId, versionIds)),
      tx.select({ n: count() }).from(orderTaskNotes).where(inArray(orderTaskNotes.workflowVersionId, versionIds)),
      tx.select({ n: count() }).from(orderTaskWaivers).where(inArray(orderTaskWaivers.workflowVersionId, versionIds)),
      tx.select({ n: count() }).from(orderStageProgress).where(inArray(orderStageProgress.workflowVersionId, versionIds)),
      tx.select({ n: count() }).from(orderQuestions).where(inArray(orderQuestions.workflowVersionId, versionIds)),
      tx.select({ n: count() }).from(orderAdminTasks).where(inArray(orderAdminTasks.workflowVersionId, versionIds)),
      tx.select({ n: count() }).from(orderStageRuns).where(inArray(orderStageRuns.workflowVersionId, versionIds)),
      tx.select({ n: count() }).from(orderCompletionJobs).where(inArray(orderCompletionJobs.workflowVersionId, versionIds)),
      tx.select({ n: count() }).from(orderPolicyAcceptances).where(inArray(orderPolicyAcceptances.workflowVersionId, versionIds)),
    ]);
    const orderCount = Number(ordRow?.n ?? 0);
    const relatedCount =
      Number(lockRow?.n ?? 0) +
      Number(ackRow?.n ?? 0) +
      Number(noteRow?.n ?? 0) +
      Number(waiverRow?.n ?? 0) +
      Number(progressRow?.n ?? 0) +
      Number(questionRow?.n ?? 0) +
      Number(adminTaskRow?.n ?? 0) +
      Number(stageRunRow?.n ?? 0) +
      Number(completionJobRow?.n ?? 0) +
      Number(policyAccRow?.n ?? 0);
    return { orderCount, relatedCount };
  }

  /** Increment 28.7 (R7 / A8 / C3): writes lifecycle refusal audit events outside any rolled-back transaction. */
  async function auditLifecycleRefusal(
    principal: SessionPrincipal,
    eventName: "workflow.archive_refused" | "workflow.restore_refused" | "workflow.delete_refused",
    action: "update" | "delete",
    workflowPublicId: string,
    workflowKey: string | null,
    error: DomainError,
    safeCounts?: Record<string, number>,
  ): Promise<void> {
    if (!WORKFLOW_LIFECYCLE_REFUSAL_REASON_CODES.has(error.reasonCode)) return;
    const sessionActor = getRequestContext()?.actor;
    if (!sessionActor || sessionActor.userId !== principal.userId || sessionActor.sessionId !== principal.sessionId) return;
    const attributes: Record<string, string | number | boolean> = {
      reason_code: error.reasonCode,
    };
    if (workflowKey && workflowKey.length <= 128 && ATTRIBUTE_STRING_RE.test(workflowKey)) {
      attributes.workflow_key = workflowKey;
    }
    const resourcePublicId = ULID_PATTERN.test(workflowPublicId) ? workflowPublicId : null;
    try {
      await deps.audit.record({
        category: "admin",
        eventName,
        action,
        outcome: "denied",
        severity: "WARN",
        actor: { userId: principal.userId, role: principal.role },
        resource: { type: "order_workflow", publicId: resourcePublicId },
        reasonCode: error.reasonCode,
        attributes,
        ...(safeCounts && Object.keys(safeCounts).length > 0 ? { safeCounts } : {}),
      });
    } catch {
      // The refusal stands regardless; nothing was written that needs audit atomicity.
    }
  }

  /** Re-validates the actor in-tx and, for publish-class writes, requires a fresh PERSISTED step-up. */
  async function assertDesigner(principal: SessionPrincipal, tx: Tx, needsStepUp: boolean) {
    const current = await deps.actorCheck(principal, tx, "workflows.manage");
    if (current.role !== "admin") throw new DomainError("FORBIDDEN", "ACTOR_NOT_AUTHORIZED", "You do not have permission to perform this action.");
    if (needsStepUp) {
      const at = current.stepUpAt?.getTime();
      if (at === undefined || deps.clock.now().getTime() - at > STEP_UP_MAX_AGE_MS)
        throw new DomainError("STEP_UP_REQUIRED", "STEP_UP_REQUIRED", "Please confirm your password and authentication code to continue.");
    }
  }

  /** Semantic validation shared by every publish-class path (drafts and the legacy direct create/publish). */
  /** Increment 04: phases and requirements may only be published while the feature setting is on. */
  async function assertRulesAllowed(definition: WorkflowDefinition, tx?: Tx): Promise<void> {
    if (!usesWorkflowRules(definition)) return;
    if (deps.rulesEnabled && (await deps.rulesEnabled(tx))) return;
    throw validation("WORKFLOW_RULES_DISABLED", "Phases and status requirements are switched off. Turn on “Workflow phases and requirements” in Settings first, or remove them from this workflow.");
  }

  async function loadStatusCategories(db: DbOrTx): Promise<ReadonlyMap<string, OrderStatusCategory>> {
    const rows = await db
      .select({ key: orderStatusCatalog.key, category: orderStatusCatalog.category })
      .from(orderStatusCatalog);
    return new Map(rows.map((r) => [r.key, r.category]));
  }

  async function loadProductionEnabled(db: DbOrTx): Promise<boolean> {
    if (!deps.productionEnabled) return false;
    return deps.productionEnabled(db);
  }

  async function assertPublishable(
    draft: WorkflowDraftDefinition,
    db: DbOrTx,
    stageKeyLineage?: StageKeyLineageContext,
  ): Promise<WorkflowIssue[]> {
    const [statusCategories, productionEnabled] = await Promise.all([
      loadStatusCategories(db),
      loadProductionEnabled(db),
    ]);
    const issues = validateDraft(draft, { statusCategories, stageKeyLineage, productionEnabled });
    if (!hasErrors(issues)) return issues;
    const errors = issues.filter((issue) => issue.severity === "error").slice(0, 50);
    throw validation("WORKFLOW_DRAFT_INVALID", "Fix the problems listed before publishing.", {
      issues: errors.map((issue) => issue.message),
      issuePaths: errors.map((issue) => issue.path),
      issueCodes: errors.map((issue) => issue.code),
    });
  }

  async function layoutOf(db: DbOrTx, versionId: number): Promise<{ layout: WorkflowLayout | null; changeNote: string | null }> {
    const [row] = await db
      .select({ layout: orderWorkflowVersionLayouts.layout, changeNote: orderWorkflowVersionLayouts.changeNote })
      .from(orderWorkflowVersionLayouts)
      .where(eq(orderWorkflowVersionLayouts.versionId, versionId))
      .limit(1);
    const parsed = row?.layout ? layoutSchema.safeParse(row.layout) : null;
    return { layout: parsed?.success ? parsed.data : null, changeNote: row?.changeNote ?? null };
  }

  function draftView(
    row: typeof orderWorkflowDrafts.$inferSelect,
    workflowPublicId: string | null,
    baseVersionNumber: number | null,
    statusCategories?: ReadonlyMap<string, OrderStatusCategory>,
    stageKeyLineage?: StageKeyLineageContext,
    productionEnabled = false,
  ) {
    const definition = draftDefinitionSchema.parse(row.definition);
    const issues = validateDraft(definition, { ...(statusCategories ? { statusCategories } : {}), stageKeyLineage, productionEnabled });
    return {
      publicId: row.publicId,
      workflowPublicId,
      workflowKey: row.workflowKey,
      name: row.name,
      source: row.source,
      baseVersionNumber,
      definition,
      layout: pruneLayout(row.layout ? layoutSchema.parse(row.layout) : null, definition),
      rowVersion: row.version,
      updatedAt: row.updatedAt,
      issues,
      publishable: !hasErrors(issues),
      retiredStageKeys: retiredStageKeysFromLineage(stageKeyLineage),
    };
  }

  async function loadDraftRow(db: DbOrTx, draftPublicId: string, forUpdate: boolean) {
    const query = db.select().from(orderWorkflowDrafts).where(eq(orderWorkflowDrafts.publicId, draftPublicId)).limit(1);
    const [row] = forUpdate ? await query.for("update") : await query;
    if (!row) throw notFound("WORKFLOW_DRAFT_NOT_FOUND");
    return row;
  }

  async function draftContext(db: DbOrTx, row: typeof orderWorkflowDrafts.$inferSelect) {
    let workflowPublicId: string | null = null;
    let baseVersionNumber: number | null = null;
    if (row.workflowId !== null) {
      const [workflow] = await db.select({ publicId: orderWorkflows.publicId }).from(orderWorkflows).where(eq(orderWorkflows.id, row.workflowId)).limit(1);
      workflowPublicId = workflow?.publicId ?? null;
    }
    if (row.baseVersionId !== null) {
      const [base] = await db.select({ n: orderWorkflowVersions.versionNumber }).from(orderWorkflowVersions).where(eq(orderWorkflowVersions.id, row.baseVersionId)).limit(1);
      baseVersionNumber = base?.n ?? null;
    }
    // Increment 21 (R15): the version a restored draft came from (the editor prefills "Restored from version N").
    let restoredFromVersionNumber: number | null = null;
    if (row.restoredFromVersionId !== null) {
      const [source] = await db.select({ n: orderWorkflowVersions.versionNumber }).from(orderWorkflowVersions).where(eq(orderWorkflowVersions.id, row.restoredFromVersionId)).limit(1);
      restoredFromVersionNumber = source?.n ?? null;
    }
    return { workflowPublicId, baseVersionNumber, restoredFromVersionNumber };
  }

  /**
   * S27-24 (LD-27-29): `workflow.publish.denied` for a publish refused with a reason in PUBLISH_DENIED_REASON_CODES.
   * Written outside the (rolled-back) publish transaction, like the other refusals in this module; the refusal stands
   * even if the write fails. Recorded only when the request context carries the authenticated session of the same
   * principal, so the event can never be written without a session. The draft id is the resource only when the draft
   * was already loaded for that principal (`loadedDraftPublicId`), otherwise none: actor refusals happen before the
   * lookup and must not reveal whether a draft exists. Codes only: for WORKFLOW_DRAFT_INVALID the distinct issue codes
   * (sorted, joined while they fit one attribute) and their count, never messages, paths, labels or draft content.
   * The request's correlation comes from the audit emitter's context.
   */
  async function auditPublishDenied(principal: SessionPrincipal, loadedDraftPublicId: string | null, error: DomainError): Promise<void> {
    if (!PUBLISH_DENIED_REASON_CODES.has(error.reasonCode)) return;
    const sessionActor = getRequestContext()?.actor;
    if (!sessionActor || sessionActor.userId !== principal.userId || sessionActor.sessionId !== principal.sessionId) return;
    const draftPublicId = loadedDraftPublicId !== null && ULID_PATTERN.test(loadedDraftPublicId) ? loadedDraftPublicId : null;
    const isInvalid = error.reasonCode === "WORKFLOW_DRAFT_INVALID";
    const listed = isInvalid && Array.isArray(error.details?.issueCodes) ? (error.details.issueCodes as readonly unknown[]) : [];
    const codes = [...new Set(listed.filter((code): code is string => typeof code === "string" && ISSUE_CODE_RE.test(code)))].sort();
    const kept: string[] = [];
    for (const code of codes) {
      const joined = [...kept, code].join(",");
      if (joined.length > 128 || !ATTRIBUTE_STRING_RE.test(joined) || scanValue(joined).hits.length > 0) break;
      kept.push(code);
    }
    try {
      let workflowPublicId = "none";
      if (draftPublicId !== null) {
        const [draft] = await deps.db
          .select({ workflowPublicId: orderWorkflows.publicId })
          .from(orderWorkflowDrafts)
          .innerJoin(orderWorkflows, eq(orderWorkflows.id, orderWorkflowDrafts.workflowId))
          .where(eq(orderWorkflowDrafts.publicId, draftPublicId))
          .limit(1);
        workflowPublicId = draft?.workflowPublicId ?? "none";
      }
      await deps.audit.record({
        category: "admin",
        eventName: "workflow.publish.denied",
        action: "publish",
        outcome: "denied",
        severity: "WARN",
        reasonCode: error.reasonCode,
        actor: { userId: principal.userId, role: principal.role },
        resource: { type: "order_workflow_draft", publicId: draftPublicId },
        attributes: {
          workflow_public_id: workflowPublicId,
          ...(kept.length > 0 ? { issue_codes: kept.join(",") } : {}),
          // N-27dq (LD-27-30): an invalid draft with no usable issue code (the phases could not be parsed, which
          // throws without details) records the sentinel instead of an empty list; no truncated flag.
          ...(isInvalid && codes.length === 0 ? { issue_codes: UNSPECIFIED_ISSUE_CODES } : {}),
          ...(isInvalid && codes.length > 0 && (kept.length < codes.length || codes.length < new Set(listed).size) ? { issue_codes_truncated: true } : {}),
        },
        ...(isInvalid ? { safeCounts: { issues: listed.length } } : {}),
      });
    } catch {
      // The publish is refused regardless; nothing was written that needs audit atomicity.
    }
  }

  const staleDraft = () => conflict("STALE_VERSION", "This draft was changed by someone else. Reload and try again.");

  /**
   * Increment 26 (L-26a, N-26g, L-26g, L-26h): single parse + strip path shared by `saveDraft` and `createDraft`
   * (`copyDraftId`). Strips default `true` values for `createDocuments` / `createAudio` and removes empty
   * `questions: []` arrays so stored definitions never carry redundant defaults or produce a v5 file that fails import.
   */
  function normalizeDraftDefinition(raw: unknown): WorkflowDraftDefinition {
    const parsed = draftDefinitionSchema.safeParse(raw);
    if (!parsed.success) {
      throw validation("INVALID_WORKFLOW_DRAFT", "The draft could not be saved: it is too large or has unsupported values.");
    }
    if (!parsed.data.stages) return parsed.data;
    return {
      ...parsed.data,
      stages: parsed.data.stages.map(stripStageDefaults),
    };
  }

  /** Increment 26 (N-26l): counts acceptance gates present in `prev` and absent from `next`, by gate `key`. */
  function countRemovedAcceptanceGates(prev: unknown, next: unknown): number {
    const keySet = (def: unknown): Set<string> => {
      const out = new Set<string>();
      const list = (def as { acceptanceGates?: unknown } | null)?.acceptanceGates;
      if (!Array.isArray(list)) return out;
      for (const item of list) {
        if (item && typeof item === "object" && !Array.isArray(item) && typeof (item as { key?: unknown }).key === "string") {
          out.add((item as { key: string }).key);
        }
      }
      return out;
    };
    const prevKeys = keySet(prev);
    const nextKeys = keySet(next);
    let removed = 0;
    for (const key of prevKeys) {
      if (!nextKeys.has(key)) removed += 1;
    }
    return removed;
  }

  return {
    byVersionId,
    currentDefault,

    /* ------------------------------------------------------- designer (increment 03) */

    /** Explicit admin action: install the standard workflow now. Idempotent: `installed: false` when a default exists. */
    async installStandard(principal: SessionPrincipal): Promise<{ installed: boolean; workflowPublicId: string; versionNumber: number }> {
      return deps.db.transaction(async (tx) => {
        await assertDesigner(principal, tx, true);
        const existing = await currentDefault(tx);
        const bound = existing ?? (await installStandardTx(tx, principal));
        const [workflow] = await tx.select({ publicId: orderWorkflows.publicId }).from(orderWorkflows).where(eq(orderWorkflows.id, bound.workflowId)).limit(1);
        return { installed: !existing, workflowPublicId: workflow!.publicId, versionNumber: bound.versionNumber };
      });
    },

    async listDrafts() {
      const rows = await deps.db
        .select({ draft: orderWorkflowDrafts, workflowPublicId: orderWorkflows.publicId })
        .from(orderWorkflowDrafts)
        .leftJoin(orderWorkflows, eq(orderWorkflows.id, orderWorkflowDrafts.workflowId))
        .orderBy(desc(orderWorkflowDrafts.updatedAt), desc(orderWorkflowDrafts.id))
        .limit(50);
      const [statusCategories, productionEnabled] = await Promise.all([
        loadStatusCategories(deps.db),
        loadProductionEnabled(deps.db),
      ]);
      // Increment 27 (N-27ao): load version rows once per distinct workflowId, sequentially, and reuse.
      const distinctWorkflowIds = new Set<number>();
      for (const { draft } of rows) {
        if (draft.workflowId !== null) distinctWorkflowIds.add(draft.workflowId);
      }
      const versionsByWorkflow = new Map<number, Array<{ id: number; definition: unknown }>>();
      for (const wfId of distinctWorkflowIds) {
        const versionRows = await deps.db
          .select({ id: orderWorkflowVersions.id, definition: orderWorkflowVersions.definition })
          .from(orderWorkflowVersions)
          .where(eq(orderWorkflowVersions.workflowId, wfId));
        versionsByWorkflow.set(wfId, versionRows);
      }
      return rows.map(({ draft, workflowPublicId }) => {
        const definition = draftDefinitionSchema.parse(draft.definition);
        const versionRows = draft.workflowId !== null ? versionsByWorkflow.get(draft.workflowId) : undefined;
        const stageKeyLineage = versionRows
          ? buildStageKeyLineageFromVersionRows(versionRows, [draft.baseVersionId, draft.restoredFromVersionId])
          : undefined;
        const issues = validateDraft(definition, { statusCategories, stageKeyLineage, productionEnabled });
        return {
          publicId: draft.publicId,
          workflowPublicId,
          workflowKey: draft.workflowKey,
          name: draft.name,
          source: draft.source,
          rowVersion: draft.version,
          updatedAt: draft.updatedAt,
          errorCount: issues.filter((issue) => issue.severity === "error").length,
          warningCount: issues.filter((issue) => issue.severity === "warning").length,
        };
      });
    },

    async getDraft(draftPublicId: string) {
      const row = await loadDraftRow(deps.db, draftPublicId, false);
      const context = await draftContext(deps.db, row);
      const [statusCategories, productionEnabled] = await Promise.all([
        loadStatusCategories(deps.db),
        loadProductionEnabled(deps.db),
      ]);
      const stageKeyLineage = await loadStageKeyLineage(deps.db, row.workflowId, [row.baseVersionId, row.restoredFromVersionId]);
      const view = {
        ...draftView(row, context.workflowPublicId, context.baseVersionNumber, statusCategories, stageKeyLineage, productionEnabled),
        restoredFromVersionNumber: context.restoredFromVersionNumber,
        updatedByDisplayName: await lastEditorDisplayName(deps.editorDisplayName, deps.db, row.updatedByUserId),
      };
      const policyIssues = await stagePolicyIssues(deps, parsedStages(view.definition.stages), deps.db);
      if (policyIssues.length === 0) return view;
      const combined = [...view.issues, ...policyIssues];
      return { ...view, issues: combined, publishable: !hasErrors(combined) };
    },

    /**
     * Starts a draft. `workflowId` set ⇒ edits that workflow (one draft per workflow); otherwise a new workflow
     * with `workflowKey` + `name`. `from`: the standard definition, a copy of a published version, or blank.
     */
    async createDraft(
      principal: SessionPrincipal,
      input: { from: WorkflowDraftSource | "phases"; copyVersionId?: string; copyDraftId?: string; workflowId?: string; workflowKey?: string; name?: string },
    ) {
      return deps.db.transaction(async (tx) => {
        await assertDesigner(principal, tx, false);
        let definition: WorkflowDraftDefinition;
        let layout: WorkflowLayout | null = null;
        let sourceVersionPublicId: string | undefined;
        let sourceDraftPublicId: string | undefined;
        if (input.from === "copy") {
          if (input.copyVersionId && input.copyDraftId) {
            throw validation("COPY_SOURCE_CONFLICT", "Choose either a published version or an open draft to copy, not both.");
          }
          if (!input.copyVersionId && !input.copyDraftId) {
            throw validation("COPY_VERSION_REQUIRED", "Choose the published version or open draft to copy.");
          }
          if (input.copyDraftId) {
            if (input.workflowId) {
              throw validation("COPY_DRAFT_WITH_WORKFLOW", "Cloning an open draft always creates a new workflow.");
            }
            const [sourceDraft] = await tx
              .select({ publicId: orderWorkflowDrafts.publicId, definition: orderWorkflowDrafts.definition, layout: orderWorkflowDrafts.layout })
              .from(orderWorkflowDrafts)
              .where(eq(orderWorkflowDrafts.publicId, input.copyDraftId))
              .limit(1);
            if (!sourceDraft) throw notFound("WORKFLOW_DRAFT_NOT_FOUND");
            definition = normalizeDraftDefinition(sourceDraft.definition);
            layout = sourceDraft.layout ? structuredClone(sourceDraft.layout) : null;
            sourceDraftPublicId = sourceDraft.publicId;
          } else {
            const [version] = await tx.select().from(orderWorkflowVersions).where(eq(orderWorkflowVersions.publicId, input.copyVersionId!)).limit(1);
            if (!version) throw notFound("WORKFLOW_VERSION_NOT_FOUND");
            // Increment 21 (R17): a draft of an existing workflow copies only that workflow's own versions.
            if (input.workflowId) {
              const [owner] = await tx.select({ publicId: orderWorkflows.publicId }).from(orderWorkflows).where(eq(orderWorkflows.id, version.workflowId)).limit(1);
              if (owner?.publicId !== input.workflowId) throw notFound("WORKFLOW_VERSION_NOT_FOUND");
            }
            definition = toDraft(workflowDefinitionSchema.parse(version.definition));
            layout = (await layoutOf(tx, version.id)).layout;
            sourceVersionPublicId = version.publicId;
          }
        } else {
          if (input.copyVersionId || input.copyDraftId) {
            throw validation("COPY_SOURCE_CONFLICT", "Only copy drafts may specify a source version or draft.");
          }
          if (input.from === "phases") definition = toDraft(STANDARD_V3_DEFINITION);
          else definition = input.from === "standard" ? toDraft(DEFAULT_WORKFLOW) : structuredClone(BLANK_DRAFT);
        }

        let workflowId: number | null = null;
        let baseVersionId: number | null = null;
        let workflowKey: string;
        let name: string;
        if (input.workflowId) {
          const [workflow] = await tx.select().from(orderWorkflows).where(eq(orderWorkflows.publicId, input.workflowId)).limit(1);
          if (!workflow) throw notFound("WORKFLOW_NOT_FOUND");
          if (workflow.archivedAt !== null) {
            throw conflict("WORKFLOW_ARCHIVED", "This workflow is archived. Restore it before creating a new draft, or clone it as a separate workflow.");
          }
          const [open] = await tx.select({ publicId: orderWorkflowDrafts.publicId }).from(orderWorkflowDrafts).where(eq(orderWorkflowDrafts.workflowId, workflow.id)).limit(1);
          if (open) throw new DomainError("CONFLICT", "WORKFLOW_DRAFT_EXISTS", "This workflow already has a draft. Open it, or discard it first.", { draftId: open.publicId });
          workflowId = workflow.id;
          baseVersionId = workflow.currentVersionId;
          workflowKey = workflow.workflowKey;
          name = input.name ?? workflow.name;
        } else {
          if (!input.workflowKey || !input.name) throw validation("WORKFLOW_NAME_REQUIRED", "Enter a name and a key for the new workflow.");
          const [taken] = await tx.select({ id: orderWorkflows.id }).from(orderWorkflows).where(eq(orderWorkflows.workflowKey, input.workflowKey)).limit(1);
          const [drafted] = await tx.select({ id: orderWorkflowDrafts.id }).from(orderWorkflowDrafts).where(eq(orderWorkflowDrafts.workflowKey, input.workflowKey)).limit(1);
          if (taken || drafted) throw conflict("WORKFLOW_KEY_TAKEN", "A workflow or draft with that key already exists.");
          workflowKey = input.workflowKey;
          name = input.name;
        }
        const publicId = ulid(deps.clock.now().getTime());
        const now = deps.clock.now();
        await tx.insert(orderWorkflowDrafts).values({
          publicId,
          workflowId,
          workflowKey,
          name,
          // The stored source enum is frozen (0007): a phases draft is stored as "standard"; the audit says "phases".
          source: input.from === "phases" ? "standard" : input.from,
          baseVersionId,
          definition,
          layout,
          createdByUserId: principal.userId,
          updatedByUserId: principal.userId,
          createdAt: now,
          updatedAt: now,
        });
        await deps.audit.record(
          {
            category: "admin",
            eventName: "workflow.draft.changed",
            action: "create",
            outcome: "completed",
            actor: { userId: principal.userId, role: principal.role },
            resource: { type: "order_workflow_draft", publicId },
            attributes: {
              source: input.from,
              existing_workflow: workflowId !== null,
              ...(sourceVersionPublicId ? { source_version_public_id: sourceVersionPublicId } : {}),
              ...(sourceDraftPublicId ? { source_draft_public_id: sourceDraftPublicId } : {}),
            },
            safeCounts: { states: definition.states.length, transitions: definition.transitions.length, stages: definition.stages?.length ?? 0 },
          },
          tx,
        );
        return { publicId, rowVersion: 1 };
      });
    },

    /**
     * Increment 21 (R15): starts a draft of `workflowId` from one of its OLDER published versions. Publishing it goes
     * through `publishDraft` (step-up, full current validation, new version number). Never edits a version and never
     * moves orders.
     */
    async restoreVersion(principal: SessionPrincipal, input: { workflowId: string; versionId: string }) {
      return deps.db.transaction(async (tx) => {
        await assertDesigner(principal, tx, false);
        const [workflow] = await tx.select().from(orderWorkflows).where(eq(orderWorkflows.publicId, input.workflowId)).limit(1).for("update");
        if (!workflow) throw notFound("WORKFLOW_NOT_FOUND");
        if (workflow.archivedAt !== null) {
          throw conflict("WORKFLOW_ARCHIVED", "This workflow is archived. Restore it before restoring an earlier version.");
        }
        const [version] = await tx
          .select()
          .from(orderWorkflowVersions)
          .where(and(eq(orderWorkflowVersions.publicId, input.versionId), eq(orderWorkflowVersions.workflowId, workflow.id)))
          .limit(1);
        if (!version) throw notFound("WORKFLOW_VERSION_NOT_FOUND");
        if (version.id === workflow.currentVersionId) throw conflict("WORKFLOW_VERSION_IS_CURRENT", "This is already the current version.");
        const [open] = await tx.select({ publicId: orderWorkflowDrafts.publicId }).from(orderWorkflowDrafts).where(eq(orderWorkflowDrafts.workflowId, workflow.id)).limit(1);
        if (open) throw new DomainError("CONFLICT", "WORKFLOW_DRAFT_EXISTS", "This workflow already has a draft. Open it, or discard it first.", { draftId: open.publicId });
        // R16: read leniently — a version that fails TODAY's rules still opens as a draft, with its issues listed by
        // the editor; publishDraft runs the full current validation.
        let definition: WorkflowDraftDefinition;
        try {
          definition = toDraft(version.definition as WorkflowDefinition);
        } catch {
          // Review L-C: a stored version the draft shape cannot hold is refused cleanly, never as a raw parse error.
          throw validation("WORKFLOW_DRAFT_INVALID", "This version cannot be opened as a draft.");
        }
        const layout = (await layoutOf(tx, version.id)).layout;
        const now = deps.clock.now();
        const publicId = ulid(now.getTime());
        await tx.insert(orderWorkflowDrafts).values({
          publicId,
          workflowId: workflow.id,
          workflowKey: workflow.workflowKey,
          name: workflow.name,
          source: "copy",
          baseVersionId: workflow.currentVersionId,
          restoredFromVersionId: version.id,
          definition,
          layout,
          createdByUserId: principal.userId,
          updatedByUserId: principal.userId,
          createdAt: now,
          updatedAt: now,
        });
        await deps.audit.record(
          {
            category: "admin",
            eventName: "workflow.draft.changed",
            action: "restore",
            outcome: "completed",
            actor: { userId: principal.userId, role: principal.role },
            resource: { type: "order_workflow_draft", publicId },
            attributes: { source: "copy", existing_workflow: true, restored_from_version_number: version.versionNumber },
            safeCounts: { states: definition.states.length, transitions: definition.transitions.length, stages: definition.stages?.length ?? 0 },
          },
          tx,
        );
        return { draftId: publicId, rowVersion: 1, restoredFromVersionNumber: version.versionNumber };
      });
    },

    /**
     * Increment 07 QA: "Add the ReadyPackets phases workflow" from the phases notice. Starts a NEW workflow draft from
     * the standard phases definition under a free key; existing workflows and drafts are never touched. An open
     * phases draft started this way is reopened instead of adding another.
     */
    async addPhasesWorkflow(principal: SessionPrincipal): Promise<{ draftId: string; created: boolean }> {
      return deps.db.transaction(async (tx) => {
        await assertDesigner(principal, tx, false);
        const family = [STANDARD_V3_WORKFLOW_KEY, ...Array.from({ length: 8 }, (_, i) => `${STANDARD_V3_WORKFLOW_KEY}_${i + 2}`)];
        const workflowKeys = new Set((await tx.select({ key: orderWorkflows.workflowKey }).from(orderWorkflows).where(inArray(orderWorkflows.workflowKey, family))).map((row) => row.key));
        const drafts = await tx
          .select({ publicId: orderWorkflowDrafts.publicId, key: orderWorkflowDrafts.workflowKey, workflowId: orderWorkflowDrafts.workflowId })
          .from(orderWorkflowDrafts)
          .where(inArray(orderWorkflowDrafts.workflowKey, family));
        const open = drafts.find((draft) => draft.workflowId === null);
        if (open) return { draftId: open.publicId, created: false };
        const draftKeys = new Set(drafts.map((draft) => draft.key));
        const workflowKey = family.find((key) => !workflowKeys.has(key) && !draftKeys.has(key));
        if (!workflowKey) throw conflict("WORKFLOW_KEY_TAKEN", "Every ReadyPackets phases key is in use. Start one with New workflow instead.");
        const definition = toDraft(STANDARD_V3_DEFINITION);
        const now = deps.clock.now();
        const publicId = ulid(now.getTime());
        await tx.insert(orderWorkflowDrafts).values({
          publicId,
          workflowId: null,
          workflowKey,
          name: STANDARD_V3_WORKFLOW_NAME,
          source: "standard",
          baseVersionId: null,
          definition,
          layout: null,
          createdByUserId: principal.userId,
          updatedByUserId: principal.userId,
          createdAt: now,
          updatedAt: now,
        });
        await deps.audit.record(
          {
            category: "admin",
            eventName: "workflow.draft.changed",
            action: "create",
            outcome: "completed",
            actor: { userId: principal.userId, role: principal.role },
            resource: { type: "order_workflow_draft", publicId },
            reasonCode: "PHASES_WORKFLOW_DRAFT",
            attributes: { source: "phases", existing_workflow: false },
            safeCounts: { states: definition.states.length, transitions: definition.transitions.length, stages: definition.stages?.length ?? 0 },
          },
          tx,
        );
        return { draftId: publicId, created: true };
      });
    },

    /**
     * Increment 07 QA: "Convert <default> to phases". A draft of the default workflow with phases derived from its
     * statuses (classic groups removed). Nothing is published. When the workflow already has an open draft:
     * - the draft has phases → `outcome: "opened"` (unchanged);
     * - the draft has no phases → `outcome: "needs_confirm"` (unchanged) naming the draft; calling again with
     *   `convertDraftId` set to that draft converts it in place (same toPhasesDraft) → `outcome: "converted"`.
     */
    async convertDefaultToPhases(principal: SessionPrincipal, input: { convertDraftId?: string } = {}): Promise<ConvertDefaultResult> {
      return deps.db.transaction(async (tx) => {
        await assertDesigner(principal, tx, false);
        const [workflow] = await tx.select().from(orderWorkflows).where(eq(orderWorkflows.isDefault, true)).orderBy(asc(orderWorkflows.id)).limit(1).for("update");
        if (!workflow?.currentVersionId) throw notFound("WORKFLOW_NOT_FOUND");
        const [open] = await tx
          .select()
          .from(orderWorkflowDrafts)
          .where(eq(orderWorkflowDrafts.workflowId, workflow.id))
          .orderBy(desc(orderWorkflowDrafts.updatedAt), desc(orderWorkflowDrafts.id))
          .limit(1)
          .for("update");
        if (open) {
          const base = { draftId: open.publicId, created: false, draftName: open.name };
          if (open.definition.stages?.length) return { ...base, outcome: "opened" as const };
          if (input.convertDraftId !== open.publicId) return { ...base, outcome: "needs_confirm" as const };
          const parsed = workflowDefinitionSchema.safeParse(open.definition);
          if (!parsed.success)
            throw conflict("DRAFT_NOT_CONVERTIBLE", "This draft has problems to fix first. Open it, fix them, then add phases on the Phases tab.");
          const definition = toPhasesDraft(parsed.data);
          const now = deps.clock.now();
          await tx
            .update(orderWorkflowDrafts)
            .set({ definition, updatedByUserId: principal.userId, updatedAt: now, version: open.version + 1 })
            .where(eq(orderWorkflowDrafts.id, open.id));
          await deps.audit.record(
            {
              category: "admin",
              eventName: "workflow.draft.changed",
              action: "update",
              outcome: "completed",
              actor: { userId: principal.userId, role: principal.role },
              resource: { type: "order_workflow_draft", publicId: open.publicId },
              reasonCode: "PHASES_CONVERT_DRAFT",
              attributes: { source: "draft", existing_workflow: true, in_place: true },
              safeCounts: { states: definition.states.length, transitions: definition.transitions.length, stages: definition.stages?.length ?? 0 },
            },
            tx,
          );
          return { ...base, outcome: "converted" as const };
        }
        const [version] = await tx.select().from(orderWorkflowVersions).where(eq(orderWorkflowVersions.id, workflow.currentVersionId)).limit(1);
        if (!version) throw notFound("WORKFLOW_VERSION_NOT_FOUND");
        const current = workflowDefinitionSchema.parse(version.definition);
        if (current.stages?.length) throw conflict("WORKFLOW_HAS_PHASES", "This workflow already uses phases.");
        const definition = toPhasesDraft(current);
        const layout = (await layoutOf(tx, version.id)).layout;
        const now = deps.clock.now();
        const publicId = ulid(now.getTime());
        await tx.insert(orderWorkflowDrafts).values({
          publicId,
          workflowId: workflow.id,
          workflowKey: workflow.workflowKey,
          name: workflow.name,
          source: "copy",
          baseVersionId: workflow.currentVersionId,
          definition,
          layout,
          createdByUserId: principal.userId,
          updatedByUserId: principal.userId,
          createdAt: now,
          updatedAt: now,
        });
        await deps.audit.record(
          {
            category: "admin",
            eventName: "workflow.draft.changed",
            action: "create",
            outcome: "completed",
            actor: { userId: principal.userId, role: principal.role },
            resource: { type: "order_workflow_draft", publicId },
            reasonCode: "PHASES_CONVERT_DRAFT",
            attributes: { source: "copy", existing_workflow: true },
            safeCounts: { states: definition.states.length, transitions: definition.transitions.length, stages: definition.stages?.length ?? 0 },
          },
          tx,
        );
        return { draftId: publicId, created: true, draftName: workflow.name, outcome: "created" as const };
      });
    },

    /** Saves work in progress (may be invalid); returns the current issues so the client can show them. */
    async saveDraft(principal: SessionPrincipal, input: { draftId: string; expectedVersion: number; name: string; definition: unknown; layout?: unknown }) {
      const definition = normalizeDraftDefinition(input.definition);
      let layout: WorkflowLayout | null | undefined;
      if (input.layout !== undefined) {
        const parsedLayout = layoutSchema.nullable().safeParse(input.layout);
        if (!parsedLayout.success) throw validation("INVALID_WORKFLOW_LAYOUT", "The canvas positions could not be saved.");
        layout = pruneLayout(parsedLayout.data, definition);
      }
      return deps.db.transaction(async (tx) => {
        await assertDesigner(principal, tx, false);
        const row = await loadDraftRow(tx, input.draftId, true);
        if (row.version !== input.expectedVersion) throw staleDraft();
        const targetWarnings = (definition.stages?.length ? await deps.checkStageTargets?.(parsedStages(definition.stages), tx) : undefined) ?? [];
        const acceptanceGatesRemoved = countRemovedAcceptanceGates(row.definition, definition);
        await tx
          .update(orderWorkflowDrafts)
          .set({
            name: input.name,
            definition,
            ...(layout !== undefined ? { layout } : {}),
            updatedByUserId: principal.userId,
            version: row.version + 1,
            updatedAt: deps.clock.now(),
          })
          .where(and(eq(orderWorkflowDrafts.id, row.id), eq(orderWorkflowDrafts.version, row.version)));
        await deps.audit.record(
          {
            category: "admin",
            eventName: "workflow.draft.changed",
            action: "update",
            outcome: "completed",
            actor: { userId: principal.userId, role: principal.role },
            resource: { type: "order_workflow_draft", publicId: row.publicId },
            safeCounts: {
              states: definition.states.length,
              transitions: definition.transitions.length,
              ...(acceptanceGatesRemoved > 0 ? { acceptance_gates_removed: acceptanceGatesRemoved } : {}),
            },
          },
          tx,
        );
        const [statusCategories, productionEnabled] = await Promise.all([
          loadStatusCategories(tx),
          loadProductionEnabled(tx),
        ]);
        const stageKeyLineage = await loadStageKeyLineage(tx, row.workflowId, [row.baseVersionId, row.restoredFromVersionId]);
        const policyIssues = definition.stages?.length ? await stagePolicyIssues(deps, parsedStages(definition.stages), tx) : [];
        const issues = [...validateDraft(definition, { statusCategories, stageKeyLineage, productionEnabled }), ...targetWarnings, ...policyIssues];
        const updatedByDisplayName = await lastEditorDisplayName(deps.editorDisplayName, tx, principal.userId);
        return {
          rowVersion: row.version + 1,
          issues,
          publishable: !hasErrors(issues),
          retiredStageKeys: retiredStageKeysFromLineage(stageKeyLineage),
          updatedByDisplayName,
        };
      });
    },

    async discardDraft(principal: SessionPrincipal, input: { draftId: string; expectedVersion: number }) {
      return deps.db.transaction(async (tx) => {
        await assertDesigner(principal, tx, false);
        const row = await loadDraftRow(tx, input.draftId, true);
        if (row.version !== input.expectedVersion) throw staleDraft();
        await tx.delete(orderWorkflowDrafts).where(eq(orderWorkflowDrafts.id, row.id));
        await deps.audit.record(
          {
            category: "admin",
            eventName: "workflow.draft.changed",
            action: "delete",
            outcome: "completed",
            actor: { userId: principal.userId, role: principal.role },
            resource: { type: "order_workflow_draft", publicId: row.publicId },
          },
          tx,
        );
        return { discarded: true };
      });
    },

    /**
     * Publishes a draft as a NEW immutable version (or a new workflow). Existing orders keep the version they
     * started on. Lock order: draft row, then workflow row. Refuses when the workflow was published again after
     * the draft started (WORKFLOW_CHANGED_SINCE_DRAFT). Requires fresh step-up. The draft is removed on success.
     */
    async publishDraft(
      principal: SessionPrincipal,
      input: {
        draftId: string;
        expectedVersion: number;
        makeDefault: boolean;
        changeNote?: string;
        acknowledgedDisabledGates?: string[];
      },
    ) {
      // S27-24: set only once the draft row was loaded for this (re-validated) principal.
      let loadedDraftPublicId: string | null = null;
      try {
        return await deps.db.transaction(async (tx) => {
          await assertDesigner(principal, tx, true);
          const row = await loadDraftRow(tx, input.draftId, true);
          loadedDraftPublicId = row.publicId;
          if (row.version !== input.expectedVersion) throw staleDraft();
          const draft = draftDefinitionSchema.parse(row.definition);
          const stageKeyLineage = await loadStageKeyLineage(tx, row.workflowId, [row.baseVersionId, row.restoredFromVersionId]);
          const issues = await assertPublishable(draft, tx, stageKeyLineage);
          const definition = toPublishable(draft);
          await assertRulesAllowed(definition, tx);
          // Increment 27 (H-27a.3, N-27r, L-27ap): disabling a phase with a payment trigger, policy acknowledgement,
          // staff review gate, or definition-level acceptanceGate requires explicit admin acknowledgement.
          // Fail closed on stage parse failure so malformed stages can never bypass acknowledgement.
          const disabledGated = disabledGatedStageKeysForPublish(definition);
          if (disabledGated.length > 0) {
            const acked = new Set(input.acknowledgedDisabledGates ?? []);
            const missing = disabledGated.filter((key) => !acked.has(key));
            if (missing.length > 0) {
              throw validation(
                "STAGE_DISABLED_GATE_UNACKNOWLEDGED",
                `Confirm disabling gated phase${missing.length === 1 ? "" : "s"} (${missing.join(", ")}) before publishing.`,
                {
                  disabledGatedStages: disabledGated,
                  unacknowledgedDisabledGates: missing,
                },
              );
            }
          }
          let extraWarningsCount = 0;
          if (definition.stages?.length) {
            // Fail closed: a format-3 publish needs the target checks wired.
            if (!deps.checkStageTargets) throw validation("STAGE_TARGETS_UNCHECKED", "Phase targets could not be checked. Try again later.");
            const targetWarnings = (await deps.checkStageTargets(definition.stages, tx)) ?? [];
            const policyIssues = await stagePolicyIssues(deps, definition.stages, tx);
            const blockingPolicyIssues = policyIssues.filter((issue) => issue.severity === "error");
            if (blockingPolicyIssues.length)
              throw validation("WORKFLOW_DRAFT_INVALID", "Fix the problems listed before publishing.", {
                issues: blockingPolicyIssues.map((issue) => issue.message),
                issuePaths: blockingPolicyIssues.map((issue) => issue.path),
                issueCodes: blockingPolicyIssues.map((issue) => issue.code),
              });
            extraWarningsCount = targetWarnings.length + policyIssues.length;
          }
          const layout = pruneLayout(row.layout ? layoutSchema.parse(row.layout) : null, draft);
          const [hasDefault] = await tx.select({ id: orderWorkflows.id }).from(orderWorkflows).where(eq(orderWorkflows.isDefault, true)).limit(1);
          let workflowRow: typeof orderWorkflows.$inferSelect;
          let versionNumber: number;
          if (row.workflowId !== null) {
            const [workflow] = await tx.select().from(orderWorkflows).where(eq(orderWorkflows.id, row.workflowId)).limit(1).for("update");
            if (!workflow) throw notFound("WORKFLOW_NOT_FOUND");
            if (workflow.archivedAt !== null) {
              throw conflict("WORKFLOW_ARCHIVED", "This workflow is archived and cannot be published. Restore it first.");
            }
            if (workflow.currentVersionId !== row.baseVersionId)
              throw conflict("WORKFLOW_CHANGED_SINCE_DRAFT", "A newer version of this workflow was published after this draft was started. Discard the draft and start again from the current version.");
            workflowRow = workflow;
            const [latest] = await tx
              .select({ n: orderWorkflowVersions.versionNumber })
              .from(orderWorkflowVersions)
              .where(eq(orderWorkflowVersions.workflowId, workflow.id))
              .orderBy(desc(orderWorkflowVersions.versionNumber))
              .limit(1);
            versionNumber = (latest?.n ?? 0) + 1;
          } else {
            const [taken] = await tx.select({ id: orderWorkflows.id }).from(orderWorkflows).where(eq(orderWorkflows.workflowKey, row.workflowKey)).limit(1);
            if (taken) throw conflict("WORKFLOW_KEY_TAKEN", "A workflow with that key already exists.");
            const publicId = ulid(deps.clock.now().getTime());
            await tx.insert(orderWorkflows).values({ publicId, workflowKey: row.workflowKey, name: row.name, isDefault: false });
            const [created] = await tx.select().from(orderWorkflows).where(eq(orderWorkflows.publicId, publicId)).limit(1);
            workflowRow = created!;
            versionNumber = 1;
          }
          // The first published workflow becomes the default so new orders never fall back to the standard silently.
          const makeDefault = input.makeDefault || !hasDefault;
          const versionId = await insertVersion(tx, workflowRow.id, versionNumber, definition, principal.userId);
          await tx.insert(orderWorkflowVersionLayouts).values({ versionId, layout, changeNote: input.changeNote ?? null, createdAt: deps.clock.now() });
          if (makeDefault) await tx.update(orderWorkflows).set({ isDefault: false }).where(eq(orderWorkflows.isDefault, true));
          await tx
            .update(orderWorkflows)
            .set({ name: row.name, currentVersionId: versionId, isDefault: makeDefault || workflowRow.isDefault, version: workflowRow.version + 1 })
            .where(and(eq(orderWorkflows.id, workflowRow.id), eq(orderWorkflows.version, workflowRow.version)));
          let restoredFromVersionNumber: number | null = null;
          if (row.restoredFromVersionId !== null) {
            const [source] = await tx.select({ n: orderWorkflowVersions.versionNumber }).from(orderWorkflowVersions).where(eq(orderWorkflowVersions.id, row.restoredFromVersionId)).limit(1);
            restoredFromVersionNumber = source?.n ?? null;
          }
          await tx.delete(orderWorkflowDrafts).where(eq(orderWorkflowDrafts.id, row.id));
          // L-27ax: always record acknowledged disabled-gate count in safeCounts; emit the comma-joined key list only
          // when it fits ATTRIBUTE_STRING_RE (<= 128 chars) and passes scanValue, otherwise flag truncation explicitly.
          const ackJoined = disabledGated.join(",");
          const ackListSafe =
            disabledGated.length > 0 &&
            ackJoined.length <= 128 &&
            ATTRIBUTE_STRING_RE.test(ackJoined) &&
            scanValue(ackJoined).hits.length === 0;
          await deps.audit.record(
            {
              category: "admin",
              eventName: "workflow.changed",
              action: "publish",
              outcome: "completed",
              actor: { userId: principal.userId, role: principal.role },
              resource: { type: "order_workflow", publicId: workflowRow.publicId },
              attributes: {
                version_number: versionNumber,
                make_default: makeDefault,
                source: row.source,
                draft_id: row.publicId,
                warnings: issues.length + extraWarningsCount,
                ...(restoredFromVersionNumber !== null ? { restored_from_version_number: restoredFromVersionNumber } : {}),
                ...(disabledGated.length > 0
                  ? ackListSafe
                    ? { acknowledged_disabled_gates: ackJoined }
                    : { acknowledged_disabled_gates_truncated: true }
                  : {}),
              },
              safeCounts: {
                states: definition.states.length,
                transitions: definition.transitions.length,
                ...(disabledGated.length > 0 ? { acknowledged_disabled_gates: disabledGated.length } : {}),
              },
            },
            tx,
          );
          return { workflowPublicId: workflowRow.publicId, versionNumber, isDefault: makeDefault || workflowRow.isDefault };
        });
      } catch (error) {
        // S27-24 (LD-27-29): a refusal in the closed set is audited after the transaction rolled back (never through it).
        if (error instanceof DomainError) await auditPublishDenied(principal, loadedDraftPublicId, error);
        throw error;
      }
    },

    /**
     * Increment 07.2: makes a PUBLISHED workflow the default for new orders. Every order-creating path (customer
     * wizard, cart checkout, staff "New order for a customer", API v1) binds to the default's current version at the
     * moment the order is created (ensureDefault); existing orders keep their bound version. Same gates as publishing
     * (admin + workflows.manage, fresh persisted step-up). Single-default switch in one transaction: the target and
     * every current default are locked FOR UPDATE in id order (so two concurrent switches serialize instead of
     * deadlocking or leaving two defaults). Idempotent: already default → `changed: false`, nothing written.
     */
    async setDefault(principal: SessionPrincipal, input: { workflowId: string }) {
      return deps.db.transaction(async (tx) => {
        await assertDesigner(principal, tx, true);
        const locked = await tx
          .select()
          .from(orderWorkflows)
          .where(or(eq(orderWorkflows.publicId, input.workflowId), eq(orderWorkflows.isDefault, true)))
          .orderBy(asc(orderWorkflows.id))
          .for("update");
        const target = locked.find((row) => row.publicId === input.workflowId);
        if (!target) throw notFound("WORKFLOW_NOT_FOUND");
        if (target.archivedAt !== null) {
          throw conflict("WORKFLOW_ARCHIVED", "An archived workflow cannot be set as the default. Restore it first.");
        }
        if (target.currentVersionId === null)
          throw validation("WORKFLOW_NOT_PUBLISHED", "This workflow has no published version yet. Publish it first, then make it the default.");
        const [current] = await tx
          .select({ versionNumber: orderWorkflowVersions.versionNumber })
          .from(orderWorkflowVersions)
          .where(eq(orderWorkflowVersions.id, target.currentVersionId))
          .limit(1);
        if (!current) throw validation("WORKFLOW_NOT_PUBLISHED", "This workflow has no published version yet. Publish it first, then make it the default.");
        const previous = locked.filter((row) => row.isDefault && row.id !== target.id);
        const result = { workflowPublicId: target.publicId, name: target.name, versionNumber: current.versionNumber };
        if (target.isDefault && previous.length === 0) return { ...result, changed: false as const, previousWorkflowPublicId: null };
        if (previous.length) await tx.update(orderWorkflows).set({ isDefault: false }).where(inArray(orderWorkflows.id, previous.map((row) => row.id)));
        if (!target.isDefault) await tx.update(orderWorkflows).set({ isDefault: true }).where(eq(orderWorkflows.id, target.id));
        const before = previous[0] ?? null;
        await deps.audit.record(
          {
            category: "admin",
            eventName: "workflow.default.changed",
            action: "update",
            outcome: "completed",
            actor: { userId: principal.userId, role: principal.role },
            resource: { type: "order_workflow", publicId: target.publicId },
            reasonCode: "DEFAULT_WORKFLOW_SET",
            attributes: {
              workflow_key: target.workflowKey,
              version_number: current.versionNumber,
              previous_workflow_id: before?.publicId ?? "none",
              previous_workflow_key: before?.workflowKey ?? "none",
            },
            safeCounts: { previous_defaults: previous.length },
          },
          tx,
        );
        return { ...result, changed: true as const, previousWorkflowPublicId: before?.publicId ?? null };
      });
    },

    /**
     * Increment 28.7 (R2, R6, R7, A7, A8): archives a published non-default workflow with no open draft.
     * Existing orders bound to any of its versions keep working unchanged; no new order or draft can bind to it.
     */
    async archive(principal: SessionPrincipal, input: { workflowId: string; expectedVersion: number }) {
      let workflowKey: string | null = null;
      let refusalCounts: Record<string, number> | undefined;
      try {
        return await deps.db.transaction(async (tx) => {
          await assertDesigner(principal, tx, true);
          const [workflow] = await tx
            .select()
            .from(orderWorkflows)
            .where(eq(orderWorkflows.publicId, input.workflowId))
            .limit(1)
            .for("update");
          if (!workflow) throw notFound("WORKFLOW_NOT_FOUND");
          workflowKey = workflow.workflowKey;
          if (workflow.version !== input.expectedVersion) {
            throw conflict("STALE_VERSION", "This workflow was changed by someone else. Reload and try again.");
          }
          if (workflow.archivedAt !== null) {
            throw conflict("WORKFLOW_ALREADY_ARCHIVED", "This workflow is already archived.");
          }
          if (workflow.isDefault) {
            throw conflict("WORKFLOW_IS_DEFAULT", "Set another workflow as the default first.");
          }
          if (workflow.currentVersionId === null) {
            throw validation("WORKFLOW_NOT_PUBLISHED", "Only published workflows can be archived. Discard the draft instead.");
          }
          const [openDraft] = await tx
            .select({ publicId: orderWorkflowDrafts.publicId, name: orderWorkflowDrafts.name })
            .from(orderWorkflowDrafts)
            .where(eq(orderWorkflowDrafts.workflowId, workflow.id))
            .limit(1);
          if (openDraft) {
            refusalCounts = { open_drafts: 1 };
            throw new DomainError(
              "CONFLICT",
              "WORKFLOW_DRAFT_EXISTS",
              `Publish or discard the open draft “${openDraft.name}” before archiving this workflow.`,
              { draftId: openDraft.publicId, draftName: openDraft.name },
            );
          }
          const versionRows = await tx
            .select({ id: orderWorkflowVersions.id })
            .from(orderWorkflowVersions)
            .where(eq(orderWorkflowVersions.workflowId, workflow.id));
          const versionIds = versionRows.map((v) => v.id);
          const { orderCount } = await countWorkflowVersionUsageInTx(tx, versionIds);
          const now = deps.clock.now();
          const nextVersion = workflow.version + 1;
          await tx
            .update(orderWorkflows)
            .set({ archivedAt: now, version: nextVersion, updatedAt: now })
            .where(and(eq(orderWorkflows.id, workflow.id), eq(orderWorkflows.version, workflow.version)));
          const correlationId = getRequestContext()?.correlationId;
          await deps.audit.record(
            {
              category: "admin",
              eventName: "workflow.archived",
              action: "update",
              outcome: "completed",
              actor: { userId: principal.userId, role: principal.role },
              resource: { type: "order_workflow", publicId: workflow.publicId },
              reasonCode: "WORKFLOW_ARCHIVED",
              ...(correlationId ? { correlationId } : {}),
              attributes: {
                workflow_key: workflow.workflowKey,
              },
              safeCounts: {
                order_count: orderCount,
                version_count: versionIds.length,
              },
            },
            tx,
          );
          return {
            workflowPublicId: workflow.publicId,
            workflowKey: workflow.workflowKey,
            name: workflow.name,
            archivedAt: now,
            rowVersion: nextVersion,
          };
        });
      } catch (error) {
        if (error instanceof DomainError) {
          await auditLifecycleRefusal(principal, "workflow.archive_refused", "update", input.workflowId, workflowKey, error, refusalCounts);
        }
        throw error;
      }
    },

    /**
     * Increment 28.7 (R4, R7, A7, A8): restores an archived workflow to active status (never default).
     */
    async restore(principal: SessionPrincipal, input: { workflowId: string; expectedVersion: number }) {
      let workflowKey: string | null = null;
      try {
        return await deps.db.transaction(async (tx) => {
          await assertDesigner(principal, tx, true);
          const [workflow] = await tx
            .select()
            .from(orderWorkflows)
            .where(eq(orderWorkflows.publicId, input.workflowId))
            .limit(1)
            .for("update");
          if (!workflow) throw notFound("WORKFLOW_NOT_FOUND");
          workflowKey = workflow.workflowKey;
          if (workflow.version !== input.expectedVersion) {
            throw conflict("STALE_VERSION", "This workflow was changed by someone else. Reload and try again.");
          }
          if (workflow.archivedAt === null) {
            throw conflict("WORKFLOW_NOT_ARCHIVED", "This workflow is not archived.");
          }
          const versionRows = await tx
            .select({ id: orderWorkflowVersions.id })
            .from(orderWorkflowVersions)
            .where(eq(orderWorkflowVersions.workflowId, workflow.id));
          const { orderCount } = await countWorkflowVersionUsageInTx(tx, versionRows.map((v) => v.id));
          const now = deps.clock.now();
          const nextVersion = workflow.version + 1;
          await tx
            .update(orderWorkflows)
            .set({ archivedAt: null, isDefault: false, version: nextVersion, updatedAt: now })
            .where(and(eq(orderWorkflows.id, workflow.id), eq(orderWorkflows.version, workflow.version)));
          const correlationId = getRequestContext()?.correlationId;
          await deps.audit.record(
            {
              category: "admin",
              eventName: "workflow.restored",
              action: "update",
              outcome: "completed",
              actor: { userId: principal.userId, role: principal.role },
              resource: { type: "order_workflow", publicId: workflow.publicId },
              reasonCode: "WORKFLOW_RESTORED",
              ...(correlationId ? { correlationId } : {}),
              attributes: {
                workflow_key: workflow.workflowKey,
              },
              safeCounts: {
                order_count: orderCount,
              },
            },
            tx,
          );
          return {
            workflowPublicId: workflow.publicId,
            workflowKey: workflow.workflowKey,
            name: workflow.name,
            rowVersion: nextVersion,
          };
        });
      } catch (error) {
        if (error instanceof DomainError) {
          await auditLifecycleRefusal(principal, "workflow.restore_refused", "update", input.workflowId, workflowKey, error);
        }
        throw error;
      }
    },

    /**
     * Increment 28.7 (R5, R6, R7, A2, A3, A4, A7, A8, A9): permanently deletes an archived workflow
     * when zero orders, zero related order records across all 10 child tables, and zero automation rules reference it.
     */
    async deletePermanently(
      principal: SessionPrincipal,
      input: { workflowId: string; expectedVersion: number; confirmation: string },
    ) {
      let workflowKey: string | null = null;
      let refusalCounts: Record<string, number> | undefined;
      let deletedVersionIds: number[] = [];
      try {
        const result = await deps.db.transaction(async (tx) => {
          await assertDesigner(principal, tx, true);
          const [workflow] = await tx
            .select()
            .from(orderWorkflows)
            .where(eq(orderWorkflows.publicId, input.workflowId))
            .limit(1)
            .for("update");
          if (!workflow) throw notFound("WORKFLOW_NOT_FOUND");
          workflowKey = workflow.workflowKey;
          if (workflow.version !== input.expectedVersion) {
            throw conflict("STALE_VERSION", "This workflow was changed by someone else. Reload and try again.");
          }
          if (workflow.isDefault) {
            throw conflict("WORKFLOW_IS_DEFAULT", "Set another workflow as the default first.");
          }
          if (workflow.archivedAt === null) {
            throw conflict("WORKFLOW_NOT_ARCHIVED", "Archive this workflow before deleting it permanently.");
          }
          if (input.confirmation.trim() !== workflow.name.trim()) {
            throw validation("WORKFLOW_DELETE_CONFIRMATION_MISMATCH", "Type the workflow name exactly to confirm permanent deletion.");
          }
          const versionRows = await tx
            .select({ id: orderWorkflowVersions.id })
            .from(orderWorkflowVersions)
            .where(eq(orderWorkflowVersions.workflowId, workflow.id));
          const versionIds = versionRows.map((v) => v.id);
          const { orderCount, relatedCount } = await countWorkflowVersionUsageInTx(tx, versionIds);
          if (orderCount > 0 || relatedCount > 0) {
            refusalCounts = { order_count: orderCount, related_records: relatedCount };
            const parts: string[] = [];
            if (orderCount > 0) parts.push(`${orderCount} ${orderCount === 1 ? "order" : "orders"}`);
            if (relatedCount > 0) parts.push(`${relatedCount} related ${relatedCount === 1 ? "record" : "records"}`);
            throw new DomainError(
              "CONFLICT",
              "WORKFLOW_IN_USE",
              `This workflow cannot be deleted permanently because it is still referenced by ${parts.join(" and ")}.`,
              { orderCount, relatedCount },
            );
          }
          const ruleCount = await countAutomationRulesReferencingWorkflowInTx(tx, workflow.workflowKey);
          if (ruleCount > 0) {
            refusalCounts = { rule_count: ruleCount };
            throw new DomainError(
              "CONFLICT",
              "WORKFLOW_IN_USE_BY_RULES",
              `This workflow cannot be deleted permanently because ${ruleCount} automation ${ruleCount === 1 ? "rule references" : "rules reference"} it. Remove or update those rules first.`,
              { ruleCount },
            );
          }
          let layoutsDeleted = 0;
          if (versionIds.length > 0) {
            const existingLayouts = await tx
              .select({ id: orderWorkflowVersionLayouts.id })
              .from(orderWorkflowVersionLayouts)
              .where(inArray(orderWorkflowVersionLayouts.versionId, versionIds));
            layoutsDeleted = existingLayouts.length;
            if (layoutsDeleted > 0) {
              await tx.delete(orderWorkflowVersionLayouts).where(inArray(orderWorkflowVersionLayouts.versionId, versionIds));
            }
            await tx.delete(orderWorkflowVersions).where(eq(orderWorkflowVersions.workflowId, workflow.id));
          }
          const existingDrafts = await tx
            .select({ id: orderWorkflowDrafts.id })
            .from(orderWorkflowDrafts)
            .where(eq(orderWorkflowDrafts.workflowId, workflow.id));
          const draftsDeleted = existingDrafts.length;
          if (draftsDeleted > 0) {
            await tx.delete(orderWorkflowDrafts).where(eq(orderWorkflowDrafts.workflowId, workflow.id));
          }
          await tx.delete(orderWorkflows).where(eq(orderWorkflows.id, workflow.id));
          const autoQueueEntriesRemoved = deps.cleanupAutoQueueInTx
            ? await deps.cleanupAutoQueueInTx(workflow.publicId, workflow.workflowKey, tx)
            : 0;
          const correlationId = getRequestContext()?.correlationId;
          await deps.audit.record(
            {
              category: "admin",
              eventName: "workflow.deleted",
              action: "delete",
              outcome: "completed",
              actor: { userId: principal.userId, role: principal.role },
              resource: { type: "order_workflow", publicId: workflow.publicId },
              reasonCode: "WORKFLOW_DELETED",
              ...(correlationId ? { correlationId } : {}),
              attributes: {
                workflow_key: workflow.workflowKey,
                auto_queue_cleaned: autoQueueEntriesRemoved > 0,
              },
              safeCounts: {
                versions_deleted: versionIds.length,
                layouts_deleted: layoutsDeleted,
                drafts_deleted: draftsDeleted,
                auto_queue_entries_removed: autoQueueEntriesRemoved,
              },
            },
            tx,
          );
          deletedVersionIds = versionIds;
          return {
            workflowPublicId: workflow.publicId,
            workflowKey: workflow.workflowKey,
            name: workflow.name,
            versionsDeleted: versionIds.length,
            autoQueueEntriesRemoved,
          };
        });
        for (const vid of deletedVersionIds) versionCache.delete(vid);
        return result;
      } catch (error) {
        if (error instanceof DomainError) {
          await auditLifecycleRefusal(principal, "workflow.delete_refused", "delete", input.workflowId, workflowKey, error, refusalCounts);
        }
        throw error;
      }
    },

    /** Published versions of one workflow, newest first, with how many orders are bound to each. */
    async listVersions(workflowPublicId: string) {
      const [workflow] = await deps.db.select().from(orderWorkflows).where(eq(orderWorkflows.publicId, workflowPublicId)).limit(1);
      if (!workflow) throw notFound("WORKFLOW_NOT_FOUND");
      const versions = await deps.db
        .select({ id: orderWorkflowVersions.id, publicId: orderWorkflowVersions.publicId, versionNumber: orderWorkflowVersions.versionNumber, definition: orderWorkflowVersions.definition, createdAt: orderWorkflowVersions.createdAt, changeNote: orderWorkflowVersionLayouts.changeNote })
        .from(orderWorkflowVersions)
        .leftJoin(orderWorkflowVersionLayouts, eq(orderWorkflowVersionLayouts.versionId, orderWorkflowVersions.id))
        .where(eq(orderWorkflowVersions.workflowId, workflow.id))
        .orderBy(desc(orderWorkflowVersions.versionNumber))
        .limit(100);
      const ids = versions.map((version) => version.id);
      const counts = ids.length
        ? await deps.db.select({ versionId: orders.workflowVersionId, n: count() }).from(orders).where(and(inArray(orders.workflowVersionId, ids), liveOrderPredicate())).groupBy(orders.workflowVersionId)
        : [];
      const byId = new Map(counts.map((entry) => [entry.versionId, Number(entry.n)]));
      return {
        workflow: { publicId: workflow.publicId, workflowKey: workflow.workflowKey, name: workflow.name, isDefault: workflow.isDefault },
        versions: versions.map((version) => {
          const definition = workflowDefinitionSchema.parse(version.definition);
          return {
            publicId: version.publicId,
            versionNumber: version.versionNumber,
            isCurrent: version.id === workflow.currentVersionId,
            createdAt: version.createdAt,
            changeNote: version.changeNote ?? null,
            stateCount: definition.states.length,
            stageCount: definition.stages?.length ?? 0,
            transitionCount: definition.transitions.length,
            orderCount: byId.get(version.id) ?? 0,
          };
        }),
      };
    },

    /** Read-only view of one published version (definition + canvas layout). */
    async getVersion(versionPublicId: string) {
      const [version] = await deps.db
        .select({ version: orderWorkflowVersions, workflow: orderWorkflows })
        .from(orderWorkflowVersions)
        .innerJoin(orderWorkflows, eq(orderWorkflows.id, orderWorkflowVersions.workflowId))
        .where(eq(orderWorkflowVersions.publicId, versionPublicId))
        .limit(1);
      if (!version) throw notFound("WORKFLOW_VERSION_NOT_FOUND");
      const extra = await layoutOf(deps.db, version.version.id);
      return {
        publicId: version.version.publicId,
        workflowPublicId: version.workflow.publicId,
        workflowName: version.workflow.name,
        versionNumber: version.version.versionNumber,
        isCurrent: version.workflow.currentVersionId === version.version.id,
        createdAt: version.version.createdAt,
        definition: workflowDefinitionSchema.parse(version.version.definition),
        layout: extra.layout,
        changeNote: extra.changeNote,
      };
    },

    /**
     * Increment 27 (§6.6, C10, L-27d): phase-by-phase comparison of a published version with another version or the
     * workflow's open draft. Check order: the router has checked workflows.manage; then the workflow exists; then
     * every target belongs to it (NOT_FOUND otherwise, the same for "missing" and "another workflow's"); only then
     * are definitions read. Public IDs only; the shared diff caps every value at 500 characters and the response at
     * 128 KiB. Read-only, no audit (Increment 34 adds audit.read, N-27j).
     */
    async compareVersions(input: { workflowId: string; fromVersionId: string; toVersionId?: string; toDraftId?: string }): Promise<WorkflowCompareResult> {
      if ((input.toVersionId === undefined) === (input.toDraftId === undefined)) {
        throw validation("COMPARE_TARGET_REQUIRED", "Choose exactly one version or draft to compare with.");
      }
      const [workflow] = await deps.db.select({ id: orderWorkflows.id, publicId: orderWorkflows.publicId })
        .from(orderWorkflows).where(eq(orderWorkflows.publicId, input.workflowId)).limit(1);
      if (!workflow) throw notFound("WORKFLOW_NOT_FOUND");
      const versionIds = [input.fromVersionId, ...(input.toVersionId !== undefined ? [input.toVersionId] : [])];
      const owned = await deps.db.select({ id: orderWorkflowVersions.id, publicId: orderWorkflowVersions.publicId, versionNumber: orderWorkflowVersions.versionNumber })
        .from(orderWorkflowVersions)
        .where(and(inArray(orderWorkflowVersions.publicId, versionIds), eq(orderWorkflowVersions.workflowId, workflow.id)));
      const from = owned.find((v) => v.publicId === input.fromVersionId);
      const toVersion = input.toVersionId !== undefined ? owned.find((v) => v.publicId === input.toVersionId) : undefined;
      if (!from || (input.toVersionId !== undefined && !toVersion)) throw notFound("WORKFLOW_VERSION_NOT_FOUND");
      let toDraftRowId: number | undefined;
      if (input.toDraftId !== undefined) {
        const [draft] = await deps.db.select({ id: orderWorkflowDrafts.id }).from(orderWorkflowDrafts)
          .where(and(eq(orderWorkflowDrafts.publicId, input.toDraftId), eq(orderWorkflowDrafts.workflowId, workflow.id))).limit(1);
        if (!draft) throw notFound("WORKFLOW_DRAFT_NOT_FOUND");
        toDraftRowId = draft.id;
      }
      // Only now: the payloads.
      const definitionOf = async (versionRowId: number): Promise<WorkflowDefinition> => {
        const [row] = await deps.db.select({ definition: orderWorkflowVersions.definition }).from(orderWorkflowVersions)
          .where(eq(orderWorkflowVersions.id, versionRowId)).limit(1);
        if (!row) throw notFound("WORKFLOW_VERSION_NOT_FOUND");
        return workflowDefinitionSchema.parse(row.definition);
      };
      const fromDef = await definitionOf(from.id);
      let toDef: DiffableWorkflowDefinition;
      let omittedDraftStages = 0;
      if (toVersion) {
        toDef = await definitionOf(toVersion.id);
      } else {
        const [row] = await deps.db.select({ definition: orderWorkflowDrafts.definition }).from(orderWorkflowDrafts)
          .where(eq(orderWorkflowDrafts.id, toDraftRowId!)).limit(1);
        if (!row) throw notFound("WORKFLOW_DRAFT_NOT_FOUND");
        const draft = draftDefinitionSchema.safeParse(row.definition);
        if (!draft.success) throw validation("WORKFLOW_DRAFT_INVALID", "The draft could not be read for comparison.");
        const { stages, omitted } = comparableStages(draft.data.stages);
        omittedDraftStages = omitted;
        toDef = { states: draft.data.states, ...(draft.data.phases ? { phases: draft.data.phases } : {}), ...(draft.data.stages?.length ? { stages, stagesExplicit: true as const } : {}) };
        // N-27az: a draft that HAS phases is compared on its parseable phases only, even when none parses (no derived
        // list from states/phases); a draft without a stages array keeps the legacy derivation.
      }
      const diff = diffWorkflowDefinitions(fromDef as DiffableWorkflowDefinition, toDef);
      return {
        workflowId: workflow.publicId,
        fromVersionId: from.publicId,
        fromVersionNumber: from.versionNumber,
        toVersionId: toVersion?.publicId ?? null,
        toVersionNumber: toVersion?.versionNumber ?? null,
        toDraftId: input.toDraftId ?? null,
        omittedDraftStages,
        ...diff,
      };
    },

    /** Validation for a draft body that has not been saved yet (wizard "Check" button). */
    async validate(
      definition: unknown,
      options?: { draftId?: string; workflowId?: string },
    ): Promise<{ issues: WorkflowIssue[]; publishable: boolean }> {
      const parsed = draftDefinitionSchema.safeParse(definition);
      if (!parsed.success) return { issues: [{ severity: "error", code: "DRAFT_SHAPE", path: "", message: "The workflow is too large or has unsupported values." }], publishable: false };
      const [statusCategories, productionEnabled] = await Promise.all([
        loadStatusCategories(deps.db),
        loadProductionEnabled(deps.db),
      ]);
      let stageKeyLineage: StageKeyLineageContext | undefined;
      if (options?.draftId) {
        const [draftRow] = await deps.db
          .select({
            workflowId: orderWorkflowDrafts.workflowId,
            baseVersionId: orderWorkflowDrafts.baseVersionId,
            restoredFromVersionId: orderWorkflowDrafts.restoredFromVersionId,
          })
          .from(orderWorkflowDrafts)
          .where(eq(orderWorkflowDrafts.publicId, options.draftId))
          .limit(1);
        if (draftRow) {
          stageKeyLineage = await loadStageKeyLineage(deps.db, draftRow.workflowId, [draftRow.baseVersionId, draftRow.restoredFromVersionId]);
        }
      } else if (options?.workflowId) {
        const [wfRow] = await deps.db
          .select({ id: orderWorkflows.id, currentVersionId: orderWorkflows.currentVersionId })
          .from(orderWorkflows)
          .where(eq(orderWorkflows.publicId, options.workflowId))
          .limit(1);
        if (wfRow) {
          stageKeyLineage = await loadStageKeyLineage(deps.db, wfRow.id, [wfRow.currentVersionId]);
        }
      }
      const issues = validateDraft(parsed.data, { statusCategories, stageKeyLineage, productionEnabled });
      return { issues, publishable: !hasErrors(issues) };
    },

    /** Returns the default workflow, installing the neutral starter definition once if none exists. */
    async ensureDefault(tx: Tx): Promise<BoundWorkflow> {
      // Increment 28.7 (A2): shared row lock on the default workflow row serialises against setDefault's FOR UPDATE
      // so an in-flight order cannot bind to a version whose workflow is un-defaulted, archived and deleted concurrently.
      const existing = await currentDefault(tx, { forShare: true });
      if (existing) return existing;
      return installStandardTx(tx, null);
    },

    async list() {
      const rows = await deps.db
        .select({ workflow: orderWorkflows, version: orderWorkflowVersions, draftPublicId: orderWorkflowDrafts.publicId })
        .from(orderWorkflows)
        .leftJoin(orderWorkflowVersions, eq(orderWorkflowVersions.id, orderWorkflows.currentVersionId))
        .leftJoin(orderWorkflowDrafts, eq(orderWorkflowDrafts.workflowId, orderWorkflows.id))
        .orderBy(desc(orderWorkflows.isDefault), asc(orderWorkflows.id))
        .limit(50);
      const workflowIds = rows.map(({ workflow }) => workflow.id);
      const orderCountByWorkflowId = new Map<number, number>();
      if (workflowIds.length > 0) {
        const countRows = await deps.db
          .select({ workflowId: orderWorkflowVersions.workflowId, n: count() })
          .from(orders)
          .innerJoin(orderWorkflowVersions, eq(orderWorkflowVersions.id, orders.workflowVersionId))
          .where(inArray(orderWorkflowVersions.workflowId, workflowIds))
          .groupBy(orderWorkflowVersions.workflowId);
        for (const r of countRows) orderCountByWorkflowId.set(r.workflowId, Number(r.n));
      }
      return rows.map(({ workflow, version, draftPublicId }) => ({
        publicId: workflow.publicId,
        workflowKey: workflow.workflowKey,
        name: workflow.name,
        isDefault: workflow.isDefault,
        archivedAt: workflow.archivedAt ?? null,
        orderCount: orderCountByWorkflowId.get(workflow.id) ?? 0,
        rowVersion: workflow.version,
        versionNumber: version?.versionNumber ?? 0,
        /** Increment 03: for "copy" drafts and the read-only view. */
        currentVersionPublicId: version?.publicId ?? null,
        /** Increment 03: the open draft editing this workflow, if any. */
        draftPublicId: draftPublicId ?? null,
        definition: version ? workflowDefinitionSchema.parse(version.definition) : null,
      }));
    },

    async create(principal: SessionPrincipal, input: { workflowKey: string; name: string; definition: unknown }) {
      // Not mounted on the API since increment 03 (the designer replaced it); kept for internal callers with the
      // same gates as publishDraft: admin + workflows.manage, fresh persisted step-up, and designer validation.
      const definition = parseDefinition(input.definition);
      await assertPublishable(toDraft(definition), deps.db);
      await assertRulesAllowed(definition);
      // Increment 27 (N-27aw): internal create has no acknowledgement prompt; refuse disabled gated phases.
      const disabledGated = disabledGatedStageKeysForPublish(definition);
      if (disabledGated.length > 0) {
        throw validation(
          "STAGE_DISABLED_GATE_UNACKNOWLEDGED",
          `Cannot publish disabled gated phase${disabledGated.length === 1 ? "" : "s"} (${disabledGated.join(", ")}) without explicit acknowledgement.`,
          { disabledGatedStages: disabledGated, unacknowledgedDisabledGates: disabledGated },
        );
      }
      return deps.db.transaction(async (tx) => {
        await assertDesigner(principal, tx, true);
        const [taken] = await tx.select({ id: orderWorkflows.id }).from(orderWorkflows).where(eq(orderWorkflows.workflowKey, input.workflowKey)).limit(1);
        if (taken) throw conflict("WORKFLOW_KEY_TAKEN", "A workflow with that key already exists.");
        const publicId = ulid(deps.clock.now().getTime());
        await tx.insert(orderWorkflows).values({ publicId, workflowKey: input.workflowKey, name: input.name, isDefault: false });
        const [workflow] = await tx.select({ id: orderWorkflows.id }).from(orderWorkflows).where(eq(orderWorkflows.publicId, publicId));
        const versionId = await insertVersion(tx, workflow!.id, 1, definition, principal.userId);
        await tx.update(orderWorkflows).set({ currentVersionId: versionId }).where(eq(orderWorkflows.id, workflow!.id));
        await deps.audit.record(
          {
            category: "admin",
            eventName: "workflow.changed",
            action: "create",
            outcome: "completed",
            actor: { userId: principal.userId, role: principal.role },
            resource: { type: "order_workflow", publicId },
            safeCounts: { states: definition.states.length, transitions: definition.transitions.length },
          },
          tx,
        );
        return { publicId, versionNumber: 1 };
      });
    },

    /** Publishes a new immutable version (and optionally makes this workflow the default for new orders). */
    async publish(
      principal: SessionPrincipal,
      input: { workflowId: string; expectedVersion: number; name: string; definition: unknown; makeDefault: boolean },
    ) {
      // Not mounted on the API since increment 03 (the designer replaced it); kept for internal callers with the
      // same gates as publishDraft: admin + workflows.manage, fresh persisted step-up, and designer validation.
      const definition = parseDefinition(input.definition);
      await assertPublishable(toDraft(definition), deps.db);
      await assertRulesAllowed(definition);
      // Increment 27 (N-27aw): internal publish has no acknowledgement prompt; refuse disabled gated phases.
      const disabledGated = disabledGatedStageKeysForPublish(definition);
      if (disabledGated.length > 0) {
        throw validation(
          "STAGE_DISABLED_GATE_UNACKNOWLEDGED",
          `Cannot publish disabled gated phase${disabledGated.length === 1 ? "" : "s"} (${disabledGated.join(", ")}) without explicit acknowledgement.`,
          { disabledGatedStages: disabledGated, unacknowledgedDisabledGates: disabledGated },
        );
      }
      return deps.db.transaction(async (tx) => {
        await assertDesigner(principal, tx, true);
        const [workflow] = await tx.select().from(orderWorkflows).where(eq(orderWorkflows.publicId, input.workflowId)).limit(1).for("update");
        if (!workflow) throw notFound("WORKFLOW_NOT_FOUND");
        if (workflow.archivedAt !== null) {
          throw conflict("WORKFLOW_ARCHIVED", "This workflow is archived and cannot be published. Restore it first.");
        }
        if (workflow.version !== input.expectedVersion)
          throw conflict("STALE_VERSION", "This workflow was changed by someone else. Reload and try again.");
        const [latest] = await tx
          .select({ n: orderWorkflowVersions.versionNumber })
          .from(orderWorkflowVersions)
          .where(eq(orderWorkflowVersions.workflowId, workflow.id))
          .orderBy(desc(orderWorkflowVersions.versionNumber))
          .limit(1);
        const versionNumber = (latest?.n ?? 0) + 1;
        const versionId = await insertVersion(tx, workflow.id, versionNumber, definition, principal.userId);
        if (input.makeDefault) await tx.update(orderWorkflows).set({ isDefault: false }).where(eq(orderWorkflows.isDefault, true));
        await tx
          .update(orderWorkflows)
          .set({
            name: input.name,
            currentVersionId: versionId,
            isDefault: input.makeDefault || workflow.isDefault,
            version: workflow.version + 1,
          })
          .where(and(eq(orderWorkflows.id, workflow.id), eq(orderWorkflows.version, workflow.version)));
        await deps.audit.record(
          {
            category: "admin",
            eventName: "workflow.changed",
            action: "publish",
            outcome: "completed",
            actor: { userId: principal.userId, role: principal.role },
            resource: { type: "order_workflow", publicId: workflow.publicId },
            attributes: { version_number: versionNumber, make_default: input.makeDefault },
            safeCounts: { states: definition.states.length, transitions: definition.transitions.length },
          },
          tx,
        );
        return { publicId: workflow.publicId, versionNumber, rowVersion: workflow.version + 1 };
      });
    },
  };
}

function parseDefinition(raw: unknown): WorkflowDefinition {
  const parsed = workflowDefinitionSchema.safeParse(raw);
  if (!parsed.success) {
    throw validation("INVALID_WORKFLOW", "The workflow definition is not valid.", {
      issues: parsed.error.issues.slice(0, 10).map((issue) => issue.message),
    });
  }
  return parsed.data;
}

export type WorkflowService = ReturnType<typeof createWorkflowService>;
