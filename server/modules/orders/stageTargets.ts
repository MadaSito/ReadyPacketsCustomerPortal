import { DomainError, validation } from "../../core/errors.js";
import type { Tx } from "../../core/types.js";
import type { Services } from "../../container.js";
import { phaseIssueText, type WorkflowStage } from "../../../shared/workflowStages.js";
import type { WorkflowIssue } from "./workflowDesign.js";

type WebhookValidator = {
  validateTargetKey?: (targetKey: string | null | undefined, tx?: Tx) => Promise<{ valid: boolean; reasonCode?: string | null; message?: string | null }>;
};
type FileSyncValidator = { validateStageFileSyncTargets?: (stages: readonly WorkflowStage[], tx: Tx) => Promise<void> };

/**
 * Increment 07 (D6/D7) + Increment 27 (N-27au): phase webhook targets (integrations) and file-sync targets (storage)
 * are checked at draft save and publish. Enabled phases fail closed with blocking validation errors. Disabled phases
 * surface non-blocking warnings ("Fix before enabling this phase.") so an admin can publish a workflow after disabling
 * a phase whose target is broken; re-enabling the phase requires a new publish where it is checked as an error again.
 */
export async function checkStageTargets(services: Services, stages: readonly WorkflowStage[], tx: Tx): Promise<WorkflowIssue[]> {
  const warnings: WorkflowIssue[] = [];
  const optional = services as unknown as {
    integrations?: { workflowWebhooks?: WebhookValidator };
    storageConnections?: FileSyncValidator;
  };
  const webhooks = optional.integrations?.workflowWebhooks;
  for (const [index, stage] of stages.entries()) {
    const targetKey = stage.stageActions?.webhookTargetKey;
    if (!targetKey) continue;
    const path = `stages.${index}.stageActions.webhookTargetKey`;
    if (!webhooks?.validateTargetKey) {
      if (stage.disabled) {
        warnings.push({
          severity: "warning",
          code: "STAGE_WEBHOOK_TARGET_DISABLED_WARNING",
          path,
          message: phaseIssueText(index, stage, "webhook targets cannot be checked right now. Fix before enabling this phase."),
        });
        continue;
      }
      throw validation("STAGE_WEBHOOK_TARGET_UNAVAILABLE", phaseIssueText(index, stage, "webhook targets cannot be checked right now."), { path });
    }
    const result = await webhooks.validateTargetKey(targetKey, tx);
    if (!result.valid) {
      if (stage.disabled) {
        warnings.push({
          severity: "warning",
          code: "STAGE_WEBHOOK_TARGET_DISABLED_WARNING",
          path,
          message: phaseIssueText(index, stage, `${result.message ?? "Choose an existing webhook target."} Fix before enabling this phase.`),
        });
        continue;
      }
      throw validation(result.reasonCode ?? "STAGE_WEBHOOK_TARGET_INVALID", phaseIssueText(index, stage, result.message ?? "Choose an existing webhook target."), { path });
    }
  }
  const enabledFileSyncStages = stages.filter((stage) => !stage.disabled && Object.values(stage.fileSync ?? {}).some(Boolean));
  const disabledFileSyncEntries = stages
    .map((stage, index) => ({ stage, index }))
    .filter(({ stage }) => stage.disabled === true && Object.values(stage.fileSync ?? {}).some(Boolean));

  const storage = optional.storageConnections;
  if (enabledFileSyncStages.length > 0) {
    if (!storage?.validateStageFileSyncTargets) throw validation("STAGE_FILE_SYNC_UNAVAILABLE", "File sync targets cannot be checked right now.");
    await storage.validateStageFileSyncTargets(enabledFileSyncStages, tx);
  }
  for (const { stage, index } of disabledFileSyncEntries) {
    const path = `stages.${index}.fileSync`;
    if (!storage?.validateStageFileSyncTargets) {
      warnings.push({
        severity: "warning",
        code: "STAGE_FILE_SYNC_DISABLED_WARNING",
        path,
        message: phaseIssueText(index, stage, "file sync targets cannot be checked right now. Fix before enabling this phase."),
      });
      continue;
    }
    try {
      await storage.validateStageFileSyncTargets([stage], tx);
    } catch (err) {
      if (!(err instanceof DomainError) || err.code !== "VALIDATION") throw err;
      const detail = err.safeMessage || "File sync target is unavailable.";
      warnings.push({
        severity: "warning",
        code: "STAGE_FILE_SYNC_DISABLED_WARNING",
        path,
        message: phaseIssueText(index, stage, `${detail} Fix before enabling this phase.`),
      });
    }
  }
  return warnings;
}
