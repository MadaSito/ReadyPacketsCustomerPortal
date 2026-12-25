/**
 * Increment 28 (§3.1 item 5, N-28b, O3): Horizontal journey stepper on `/orders/:orderId`.
 * Sourced exclusively from the lifted `orders.stages.workspace` query (`E5`); never reads
 * workflow definitions client-side so disabled and non-viewable phases remain hidden.
 */
import { ChevronDown, ChevronUp } from "lucide-react";
import { useState } from "react";
import { Button, Card, OrderProgress } from "@/ui";
import { currentStage, progressStages, type WizardWorkspace } from "../stages/wizardModel";

export function OrderPhaseStepper({
  workspace,
  onSelectPhase,
}: {
  workspace: WizardWorkspace | undefined;
  onSelectPhase?: (stageKey: string) => void;
}) {
  const [expandedMobile, setExpandedMobile] = useState(false);

  if (!workspace || workspace.stages.length === 0) return null;

  const stages = progressStages(workspace);
  const current = currentStage(workspace);
  // C2: derive completed, total, and percent from one source (`workspace.stages`) so visible counts and % never disagree.
  const totalCount = workspace.stages.length;
  const completedCount = workspace.stages.filter((s) => s.completed).length;
  const percent =
    totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : workspace.progress.percent;
  const expandLabel = totalCount === 1 ? "Show 1 phase" : `Show all ${totalCount} phases`;
  const collapseLabel = totalCount === 1 ? "Hide phase" : "Hide all phases";

  return (
    <Card className="mb-6">
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="text-xs font-medium uppercase tracking-wide text-muted">Order progress</p>
            <p className="mt-0.5 break-words text-sm font-semibold text-ink">
              {current ? current.customerLabel : percent === 100 ? "All phases complete" : "In progress"}
            </p>
          </div>
          <p className="shrink-0 text-xs font-medium tabular-nums text-body">
            {completedCount} of {totalCount} complete ({percent}%)
          </p>
        </div>

        {/* Desktop / tablet horizontal journey stepper */}
        <div className="hidden md:block">
          <OrderProgress
            variant="steps"
            stages={stages}
            percent={percent}
            currentIndex={workspace.progress.currentIndex}
            canceled={workspace.progress.canceled}
            onStageSelect={onSelectPhase}
          />
        </div>

        {/* Narrow-screen compact progress bar + expandable full phase list (N-28b, 320px zero-overflow) */}
        <div className="flex flex-col gap-2 md:hidden">
          <OrderProgress
            variant="compact"
            stages={stages}
            percent={percent}
            currentIndex={workspace.progress.currentIndex}
            canceled={workspace.progress.canceled}
          />
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="min-h-11 w-full justify-between"
            aria-expanded={expandedMobile}
            onClick={() => setExpandedMobile((v) => !v)}
          >
            <span>{expandedMobile ? collapseLabel : expandLabel}</span>
            {expandedMobile ? (
              <ChevronUp className="size-4 shrink-0" aria-hidden="true" />
            ) : (
              <ChevronDown className="size-4 shrink-0" aria-hidden="true" />
            )}
          </Button>
          {expandedMobile ? (
            <div className="pt-1">
              <OrderProgress
                variant="steps"
                stages={stages}
                percent={percent}
                currentIndex={workspace.progress.currentIndex}
                canceled={workspace.progress.canceled}
                onStageSelect={onSelectPhase}
              />
            </div>
          ) : null}
        </div>
      </div>
    </Card>
  );
}
