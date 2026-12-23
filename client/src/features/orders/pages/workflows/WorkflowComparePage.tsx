/**
 * Increment 27 (C10, D6, L-27d — Version Compare View).
 * Pure, plain-text-only phase-by-phase workflow diff renderer.
 * Every label, `before`, and `after` string is rendered strictly as a React text node (never Markdown or HTML).
 * Shows explicit position changes (`Moved from #N to #M`) whenever `fromIndex !== toIndex`, even when `kind === "changed"`.
 */
import { ArrowRight, EyeOff } from "lucide-react";
import { STUDIO_SETTING_GROUP_LABELS } from "@shared/workflowStages";
import type { WorkflowStageDiff, WorkflowVersionDiff } from "@shared/workflowDiff";
import { Badge, Callout, Card, type Tone } from "@/ui";

export interface WorkflowCompareViewProps {
  workflowName: string;
  fromLabel: string;
  toLabel: string;
  diff: WorkflowVersionDiff;
  omittedDraftStages?: number;
}

const KIND_BADGE: Record<WorkflowStageDiff["kind"], { label: string; tone: Tone }> = {
  added: { label: "Added", tone: "success" },
  removed: { label: "Removed", tone: "danger" },
  changed: { label: "Changed", tone: "info" },
  reordered: { label: "Reordered", tone: "warning" },
  unchanged: { label: "Unchanged", tone: "neutral" },
};

export function WorkflowCompareView({
  workflowName,
  fromLabel,
  toLabel,
  diff,
  omittedDraftStages = 0,
}: WorkflowCompareViewProps) {
  return (
    <div className="grid min-w-0 gap-4">
      <div className="flex flex-wrap items-center gap-2 text-sm text-body">
        <span className="font-semibold text-ink">{workflowName}</span>
        <span aria-hidden="true">·</span>
        <span>{fromLabel}</span>
        <ArrowRight aria-hidden="true" className="size-4 text-muted" />
        <span className="font-medium text-ink">{toLabel}</span>
      </div>
      <p className="text-xs text-muted">
        This comparison covers workflow phases only; statuses, transitions, and acceptance gates are not shown.
      </p>

      <div className="flex flex-wrap items-center gap-2" role="region" aria-label="Comparison summary">
        <Badge tone="success">Added: {diff.summary.added}</Badge>
        <Badge tone="danger">Removed: {diff.summary.removed}</Badge>
        <Badge tone="info">Changed: {diff.summary.changed}</Badge>
        <Badge tone="warning">Reordered: {diff.summary.reordered}</Badge>
        {diff.summary.disabledChanged > 0 ? (
          <Badge tone="warning">Disabled changed: {diff.summary.disabledChanged}</Badge>
        ) : null}
        <Badge tone="neutral">Unchanged: {diff.summary.unchanged}</Badge>
      </div>

      {omittedDraftStages > 0 ? (
        <Callout tone="warning" title="Some draft phases omitted">
          {omittedDraftStages} draft phases could not be compared
        </Callout>
      ) : null}

      {diff.truncated ? (
        <Callout tone="warning" title="Comparison output was truncated">
          This diff exceeded the maximum response size and shows the first set of phase changes. Inspect individual phases in the Studio for complete details.
        </Callout>
      ) : null}

      <div className="grid min-w-0 gap-3">
        {diff.stages.map((stage) => {
          const badge = KIND_BADGE[stage.kind];
          const moved =
            stage.fromIndex !== null &&
            stage.toIndex !== null &&
            stage.fromIndex !== stage.toIndex;

          return (
            <Card key={stage.stageKey} className="grid min-w-0 gap-3 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2.5">
                <div className="min-w-0">
                  <h2 className="text-base font-semibold break-words text-ink">
                    {stage.label}
                  </h2>
                  <p className="font-mono text-xs text-muted">{stage.stageKey}</p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge tone={badge.tone}>{badge.label}</Badge>
                  {moved ? (
                    <Badge tone="warning">
                      Moved from #{stage.fromIndex! + 1} to #{stage.toIndex! + 1}
                    </Badge>
                  ) : null}
                  {stage.disabledChanged ? (
                    <Badge tone="warning">
                      <EyeOff aria-hidden="true" className="mr-1 inline size-3" />
                      {stage.toDisabled ? "Disabled in target" : "Re-enabled in target"}
                    </Badge>
                  ) : null}
                </div>
              </div>

              {stage.changes.length === 0 ? (
                <p className="text-xs text-muted">
                  {moved
                    ? `Phase position changed from #${stage.fromIndex! + 1} to #${stage.toIndex! + 1} with no field edits.`
                    : "No field changes in this phase."}
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[28rem] border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-line text-muted">
                        <th scope="col" className="py-2 pr-3 font-semibold">Group</th>
                        <th scope="col" className="py-2 pr-3 font-semibold">Field</th>
                        <th scope="col" className="py-2 pr-3 font-semibold">Before</th>
                        <th scope="col" className="py-2 font-semibold">After</th>
                      </tr>
                    </thead>
                    <tbody>
                      {stage.changes.map((change, idx) => (
                        <tr key={`${change.field}-${idx}`} className="border-b border-line/60 align-top">
                          <td className="py-2 pr-3 whitespace-nowrap text-muted">
                            {STUDIO_SETTING_GROUP_LABELS[change.group]}
                          </td>
                          <th scope="row" className="py-2 pr-3 font-medium text-ink">
                            {change.label}
                          </th>
                          <td className="py-2 pr-3 break-words whitespace-pre-wrap text-body">
                            {change.before ?? "—"}
                          </td>
                          <td className="py-2 break-words whitespace-pre-wrap text-ink">
                            {change.after ?? "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          );
        })}
      </div>
    </div>
  );
}
