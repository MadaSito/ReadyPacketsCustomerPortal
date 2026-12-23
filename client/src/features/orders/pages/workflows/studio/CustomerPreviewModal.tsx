/**
 * Increment 27 (C1, D5, R13 — Customer Preview Modal).
 * Renders the production `PhaseWizard` component against a strictly isolated, zero-network
 * stub workspace built directly from the in-memory draft stages.
 * Zero tRPC calls, zero fetch requests, zero browser storage writes.
 */
import { EyeOff, FileAudio, FileText, MessageSquareText, Mic } from "lucide-react";
import { useMemo, useState } from "react";
import {
  computeProgress,
  type StageActionKey,
  type WorkflowStage,
} from "@shared/workflowStages";
import { Badge, Button, Callout, Card, Dialog, Input } from "@/ui";
import { PhaseWizard } from "../../../stages/PhaseWizard";
import type { WizardStage, WizardWorkspace } from "../../../stages/wizardModel";

export interface CustomerPreviewModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workflowName: string;
  stages: readonly WorkflowStage[];
  returnFocusRef?: React.RefObject<HTMLElement | null>;
}

/** Pure zero-network builder: turns draft stages into a `WizardWorkspace` for `PhaseWizard`. */
export function buildPreviewWorkspace(
  stages: readonly WorkflowStage[],
  activeIndex: number,
  completedKeys: ReadonlySet<string>,
): WizardWorkspace {
  const enabledStages = stages.filter((s) => s.disabled !== true);
  const clampedIdx = enabledStages.length > 0 ? Math.min(Math.max(0, activeIndex), enabledStages.length - 1) : 0;

  const wizardStages: WizardStage[] = enabledStages.map((stage, idx) => {
    const isCompleted = completedKeys.has(stage.key);
    const isCurrent = idx === clampedIdx && !isCompleted;
    const state: WizardStage["state"] = isCompleted ? "accepted" : isCurrent ? "open" : "future";
    return {
      key: stage.key,
      customerLabel: stage.customerLabel.trim() || stage.key,
      staffLabel: stage.staffLabel.trim() || stage.key,
      statusKeys: [...stage.statusKeys],
      actions: { ...stage.actions },
      governance: stage.governance ?? null,
      acknowledgement: {
        policy: stage.acknowledgement.policy,
        message: stage.acknowledgement.message ?? null,
        source: stage.acknowledgement.source ?? "message",
        textSha256: "preview-local-hash",
        policyDocument: null,
        evidence: null,
      },
      content: stage.content ? { markdown: stage.content.markdown } : null,
      decisionMessage: stage.decisionMessage ?? null,
      progression: stage.progression,
      adminTasks: [...stage.adminTasks],
      completesOn: stage.completesOn,
      weight: stage.weight,
      state,
      futureReason: state === "future" ? "PREVIOUS_PHASE_OPEN" : null,
      submittedAt: isCompleted ? new Date("2026-01-15T12:00:00.000Z") : null,
      acceptedAt: isCompleted ? new Date("2026-01-15T12:00:00.000Z") : null,
      reopenedAt: null,
      reopenReason: null,
      canNext: isCurrent && stage.progression === "next",
      canSubmit: isCurrent && stage.progression === "submit_lock",
      canReview: false,
      canReopen: false,
      canRunActions: false,
      waitingOn: null,
      waitingDetail: null,
    } as unknown as WizardStage;
  });

  const progress = computeProgress({
    stages: enabledStages.map((s) => ({ key: s.key, weight: s.weight, disabled: s.disabled })),
    completedStageKeys: completedKeys,
    statusCategory: completedKeys.size >= enabledStages.length && enabledStages.length > 0 ? "done" : "working",
    explicitPercent: null,
  });

  const currentLabel = enabledStages[clampedIdx]?.customerLabel.trim() || "In progress";
  const nextStage = enabledStages[clampedIdx + 1];

  return {
    orderId: "preview-order-sample",
    orderReference: "RP-SAMPLE-0001",
    derived: false,
    status: {
      key: enabledStages[clampedIdx]?.statusKeys[0] ?? "preview_open",
      label: currentLabel,
      category: completedKeys.size >= enabledStages.length && enabledStages.length > 0 ? "done" : "working",
      tone: "info",
    },
    progress: {
      percent: progress.shown,
      currentIndex: clampedIdx,
      canceled: false,
      total: enabledStages.length,
      currentLabel,
    },
    currentStageKey: enabledStages[clampedIdx]?.key ?? null,
    stages: wizardStages,
    next: nextStage ? { key: nextStage.key, label: nextStage.customerLabel.trim() || nextStage.key } : null,
    paymentRequired: enabledStages[clampedIdx]?.completesOn === "payment",
    paymentStatus: null,
  } as unknown as WizardWorkspace;
}

export function CustomerPreviewModal({
  open,
  onOpenChange,
  workflowName,
  stages,
  returnFocusRef,
}: CustomerPreviewModalProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const [completedKeys, setCompletedKeys] = useState<Set<string>>(() => new Set());
  const [sampleAnswers, setSampleAnswers] = useState<Record<string, string>>({});
  const [sampleUploads, setSampleUploads] = useState<Record<string, { docs: number; audio: number }>>({});
  const [previewNote, setPreviewNote] = useState<string | null>(null);

  const enabledStages = useMemo(() => stages.filter((s) => s.disabled !== true), [stages]);
  const disabledCount = stages.length - enabledStages.length;

  const workspace = useMemo(
    () => buildPreviewWorkspace(stages, activeIndex, completedKeys),
    [stages, activeIndex, completedKeys],
  );

  const stageByKey = useMemo(() => new Map(stages.map((s) => [s.key, s])), [stages]);

  const resetPreview = () => {
    setActiveIndex(0);
    setCompletedKeys(new Set());
    setSampleAnswers({});
    setSampleUploads({});
    setPreviewNote(null);
  };

  const advanceLocal = async (stage: WizardStage) => {
    setCompletedKeys((prev) => {
      const next = new Set(prev);
      next.add(stage.key);
      return next;
    });
    const idx = enabledStages.findIndex((s) => s.key === stage.key);
    if (idx >= 0 && idx + 1 < enabledStages.length) {
      setActiveIndex(idx + 1);
      setPreviewNote(`Simulated advancing from "${stage.customerLabel}" to "${enabledStages[idx + 1]!.customerLabel}".`);
    } else {
      setPreviewNote(`Simulated completing the final enabled phase "${stage.customerLabel}".`);
    }
  };

  const renderAction = (action: StageActionKey, stage: WizardStage, readOnly: boolean) => {
    const rawStage = stageByKey.get(stage.key);
    const counts = sampleUploads[stage.key] ?? { docs: 0, audio: 0 };

    if (action === "answerQuestions") {
      const questions = rawStage?.questions ?? [];
      return (
        <Card className="grid gap-3 p-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-ink">
            <MessageSquareText aria-hidden="true" className="size-4 text-action" />
            <span>Questions (preview)</span>
          </div>
          {questions.length === 0 ? (
            <p className="text-xs text-muted">No phase questions configured yet.</p>
          ) : (
            <div className="grid gap-2.5">
              {questions.map((q) => {
                const fieldKey = `${stage.key}:${q.key}`;
                return (
                  <label key={q.key} className="grid gap-1 text-xs font-medium text-ink">
                    <span>
                      {q.prompt}
                      {q.required ? " (required)" : ""}
                    </span>
                    <Input
                      value={sampleAnswers[fieldKey] ?? ""}
                      disabled={readOnly}
                      placeholder="Type a sample customer answer"
                      onChange={(e) =>
                        setSampleAnswers((prev) => ({ ...prev, [fieldKey]: e.currentTarget.value }))
                      }
                    />
                  </label>
                );
              })}
            </div>
          )}
        </Card>
      );
    }

    if (action === "uploadDocuments") {
      return (
        <Card className="flex flex-wrap items-center justify-between gap-2 p-3">
          <div className="flex items-center gap-2 text-sm text-ink">
            <FileText aria-hidden="true" className="size-4 text-action" />
            <span>Document uploads ({counts.docs} sample {counts.docs === 1 ? "file" : "files"})</span>
          </div>
          <Button
            type="button"
            variant="secondary"
            disabled={readOnly}
            className="min-h-11 text-xs"
            onClick={() =>
              setSampleUploads((prev) => ({
                ...prev,
                [stage.key]: { docs: counts.docs + 1, audio: counts.audio },
              }))
            }
          >
            Simulate document upload
          </Button>
        </Card>
      );
    }

    if (action === "recordAudio" || action === "uploadAudio") {
      const Icon = action === "recordAudio" ? Mic : FileAudio;
      return (
        <Card className="flex flex-wrap items-center justify-between gap-2 p-3">
          <div className="flex items-center gap-2 text-sm text-ink">
            <Icon aria-hidden="true" className="size-4 text-action" />
            <span>
              {action === "recordAudio" ? "Audio recording" : "Audio upload"} ({counts.audio} sample{" "}
              {counts.audio === 1 ? "clip" : "clips"})
            </span>
          </div>
          <Button
            type="button"
            variant="secondary"
            disabled={readOnly}
            className="min-h-11 text-xs"
            onClick={() =>
              setSampleUploads((prev) => ({
                ...prev,
                [stage.key]: { docs: counts.docs, audio: counts.audio + 1 },
              }))
            }
          >
            Simulate audio clip
          </Button>
        </Card>
      );
    }

    return (
      <Card className="p-3 text-xs text-muted">
        Team-shared files for customer review appear here on live orders.
      </Card>
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) {
          window.setTimeout(() => returnFocusRef?.current?.focus(), 0);
        }
      }}
      title={`Customer preview — ${workflowName || "Untitled workflow"}`}
      description="Interactive customer view using local sample data."
      size="lg"
    >
      <div className="grid min-w-0 gap-4">
        <Callout tone="info" title="Preview mode — local sample data only; no changes are saved or sent.">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              Sample customer: Zeus Greene (RPCUS-ZEUGREE-A1B2C3D4). Actions here stay strictly in memory.
            </span>
            <Button type="button" variant="secondary" onClick={resetPreview} className="min-h-11 text-xs">
              Reset preview
            </Button>
          </div>
        </Callout>

        {disabledCount > 0 ? (
          <p className="flex items-center gap-1.5 text-xs text-muted">
            <EyeOff aria-hidden="true" className="size-3.5 shrink-0" />
            <span>
              {disabledCount} disabled {disabledCount === 1 ? "phase is" : "phases are"} hidden from customers in this preview.
            </span>
          </p>
        ) : null}

        {previewNote ? (
          <p role="status" aria-live="polite" className="text-xs font-medium text-action">
            {previewNote}
          </p>
        ) : null}

        {enabledStages.length === 0 ? (
          <Callout tone="warning" title="All phases are currently disabled">
            Enable at least one phase to preview the customer experience.
          </Callout>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-1.5">
              {enabledStages.map((s, idx) => (
                <button
                  key={s.key}
                  type="button"
                  onClick={() => setActiveIndex(idx)}
                  aria-current={idx === activeIndex ? "step" : undefined}
                  className="inline-flex min-h-11 items-center gap-1.5 rounded-[var(--radius-control)] border border-line bg-surface-soft px-3 text-xs font-semibold text-ink hover:border-action"
                >
                  <span>{idx + 1}. {s.customerLabel.trim() || s.key}</span>
                  {completedKeys.has(s.key) ? <Badge tone="success">Done</Badge> : null}
                </button>
              ))}
            </div>

            <PhaseWizard
              workspace={workspace}
              renderAction={renderAction}
              onNext={advanceLocal}
              onSubmit={advanceLocal}
              busy={false}
              error={null}
              uploadCounts={(stageKey) => {
                const c = sampleUploads[stageKey] ?? { docs: 0, audio: 0 };
                return { documents: c.docs, audio: c.audio };
              }}
              factsReady={() => true}
            />
          </>
        )}
      </div>
    </Dialog>
  );
}
