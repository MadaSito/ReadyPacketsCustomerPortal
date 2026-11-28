/**
 * Increment 10 (D2): read ports for `compliance` — which workflow phases use a policy-centre document,
 * and staff labels of phases on pinned workflow versions. Read-only, no audit, no personal data.
 */
import { eq, inArray } from "drizzle-orm";
import type { DbOrTx } from "../../core/types.js";
import { stageAckHasPolicy, type StageAckPolicy } from "../../../shared/workflowStages.js";
import type { WorkflowDefinition } from "./workflowTypes.js";
import { stageModelOf } from "./stageModel.js";
import { orderWorkflowDrafts, orderWorkflows, orderWorkflowVersions } from "./schema.js";

export interface WorkflowPhasePolicyUsage {
  /** For a draft of a not-yet-published workflow this is the draft's public id (no workflow row exists yet). */
  workflowPublicId: string;
  workflowKey: string;
  workflowName: string;
  stageKey: string;
  stageName: string;
  status: "published" | "draft";
  versionNumber: number | null;
  draftPublicId: string | null;
  policyMode: StageAckPolicy;
}

interface LooseStage {
  key?: unknown;
  staffLabel?: unknown;
  acknowledgement?: { policy?: unknown; source?: unknown; policyPublicId?: unknown } | null;
}

/** Stages that reference the policy (drafts may be invalid, so read loosely). */
function matchingStages(rawStages: unknown, policyPublicId: string): { stageKey: string; stageName: string; policyMode: StageAckPolicy }[] {
  if (!Array.isArray(rawStages)) return [];
  const out: { stageKey: string; stageName: string; policyMode: StageAckPolicy }[] = [];
  for (const raw of rawStages as LooseStage[]) {
    const ack = raw?.acknowledgement;
    if (!ack || ack.policyPublicId !== policyPublicId || typeof raw.key !== "string") continue;
    const policy = ack.policy === "optional" || ack.policy === "required" ? (ack.policy as StageAckPolicy) : null;
    const source = ack.source === "policy" || ack.source === "both" ? ack.source : undefined;
    if (!policy || !stageAckHasPolicy({ policy, source })) continue;
    out.push({ stageKey: raw.key, stageName: typeof raw.staffLabel === "string" ? raw.staffLabel : raw.key, policyMode: policy });
  }
  return out;
}

/** Current published versions and open drafts whose phases use `policyPublicId`. Sorted by workflow name, then draft last. */
export async function listWorkflowPhasePolicyUsages(db: DbOrTx, policyPublicId: string): Promise<WorkflowPhasePolicyUsage[]> {
  const usages: WorkflowPhasePolicyUsage[] = [];
  const published = await db
    .select({
      workflowPublicId: orderWorkflows.publicId,
      workflowKey: orderWorkflows.workflowKey,
      workflowName: orderWorkflows.name,
      versionNumber: orderWorkflowVersions.versionNumber,
      definition: orderWorkflowVersions.definition,
    })
    .from(orderWorkflows)
    .innerJoin(orderWorkflowVersions, eq(orderWorkflowVersions.id, orderWorkflows.currentVersionId));
  for (const row of published) {
    const stages = (row.definition as { stages?: unknown } | null)?.stages;
    for (const m of matchingStages(stages, policyPublicId)) {
      usages.push({ workflowPublicId: row.workflowPublicId, workflowKey: row.workflowKey, workflowName: row.workflowName, ...m, status: "published", versionNumber: row.versionNumber, draftPublicId: null });
    }
  }
  const drafts = await db
    .select({ draftPublicId: orderWorkflowDrafts.publicId, workflowId: orderWorkflowDrafts.workflowId, workflowKey: orderWorkflowDrafts.workflowKey, name: orderWorkflowDrafts.name, definition: orderWorkflowDrafts.definition })
    .from(orderWorkflowDrafts);
  const workflowIds = [...new Set(drafts.map((d) => d.workflowId).filter((id): id is number => id !== null))];
  const workflowPublicIds = new Map<number, string>(
    workflowIds.length > 0
      ? (await db.select({ id: orderWorkflows.id, publicId: orderWorkflows.publicId }).from(orderWorkflows).where(inArray(orderWorkflows.id, workflowIds))).map((w) => [w.id, w.publicId] as const)
      : [],
  );
  for (const row of drafts) {
    const stages = (row.definition as { stages?: unknown } | null)?.stages;
    for (const m of matchingStages(stages, policyPublicId)) {
      usages.push({
        workflowPublicId: row.workflowId !== null ? (workflowPublicIds.get(row.workflowId) ?? row.draftPublicId) : row.draftPublicId,
        workflowKey: row.workflowKey,
        workflowName: row.name,
        ...m,
        status: "draft",
        versionNumber: null,
        draftPublicId: row.draftPublicId,
      });
    }
  }
  return usages.sort((a, b) => a.workflowName.localeCompare(b.workflowName) || (a.status === b.status ? 0 : a.status === "published" ? -1 : 1) || a.stageKey.localeCompare(b.stageKey));
}

/** Staff phase labels per pinned workflow version id (unknown ids are omitted). */
export async function resolveWorkflowStageLabels(db: DbOrTx, workflowVersionIds: readonly number[]): Promise<Map<number, Map<string, string>>> {
  const ids = [...new Set(workflowVersionIds)];
  const out = new Map<number, Map<string, string>>();
  if (ids.length === 0) return out;
  const rows = await db.select({ id: orderWorkflowVersions.id, definition: orderWorkflowVersions.definition }).from(orderWorkflowVersions).where(inArray(orderWorkflowVersions.id, ids));
  for (const row of rows) {
    const labels = new Map<string, string>();
    try {
      for (const stage of stageModelOf(row.definition as WorkflowDefinition).stages) labels.set(stage.key, stage.staffLabel);
    } catch {
      // A version that cannot be modelled yields no labels; callers fall back to the stage key.
    }
    out.set(row.id, labels);
  }
  return out;
}
