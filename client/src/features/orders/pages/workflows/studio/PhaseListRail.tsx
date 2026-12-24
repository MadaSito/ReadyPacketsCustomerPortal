/**
 * Increment 27 (Zone 1 — Phase rail).
 * Ordered list of workflow phases with accessible keyboard reorder (Move up / Move down),
 * single-phase Clone, Disable / Enable toggle, Remove, and Add phase.
 * Responsive: collapsible summary strip on narrow viewports (< lg), docked rail on desktop.
 */
import { ArrowDown, ArrowUp, ChevronDown, ChevronUp, Copy, Eye, EyeOff, Plus, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { MAX_STAGES, type WorkflowStage } from "@shared/workflowStages";
import { Badge, Button, cn, PROGRAMMATIC_FOCUS_TARGET_CLASS } from "@/ui";

export interface PhaseListRailProps {
  stages: readonly WorkflowStage[];
  selectedIndex: number;
  onSelect: (index: number) => void;
  onMove: (fromIndex: number, toIndex: number) => void;
  onClone: (index: number) => void;
  onToggleDisabled: (index: number) => void;
  onRemove: (index: number) => void;
  onAdd: () => void;
  /** Phase index -> count of blocking validation errors on that phase. */
  errorCounts?: ReadonlyMap<number, number>;
  disabled?: boolean;
}

export function PhaseListRail({
  stages,
  selectedIndex,
  onSelect,
  onMove,
  onClone,
  onToggleDisabled,
  onRemove,
  onAdd,
  errorCounts,
  disabled = false,
}: PhaseListRailProps) {
  const [mobileExpanded, setMobileExpanded] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const [confirmRemoveKey, setConfirmRemoveKey] = useState<string | null>(null);
  const rowButtonRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const moveUpRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const moveDownRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const removeBtnRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const cancelRemoveBtnRef = useRef<HTMLButtonElement | null>(null);
  const confirmRegionRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!confirmRemoveKey) return;
    const region = confirmRegionRef.current;
    if (!region) return;
    const stage = stages.find((s) => s.key === confirmRemoveKey);
    const label = stage ? stage.customerLabel.trim() || stage.key : confirmRemoveKey;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setConfirmRemoveKey(null);
        setAnnouncement(`Cancelled removing ${label}.`);
        window.setTimeout(() => {
          removeBtnRefs.current.get(confirmRemoveKey)?.focus();
        }, 0);
      }
    };
    region.addEventListener("keydown", onKeyDown);
    return () => region.removeEventListener("keydown", onKeyDown);
  }, [confirmRemoveKey, stages]);

  const openRemoveConfirm = (stageKey: string, label: string) => {
    setConfirmRemoveKey(stageKey);
    setAnnouncement(`Confirm removing ${label}. Choose Confirm remove or Cancel.`);
    window.setTimeout(() => {
      cancelRemoveBtnRef.current?.focus();
    }, 0);
  };

  const cancelRemoveConfirm = (stageKey: string, label: string) => {
    setConfirmRemoveKey(null);
    setAnnouncement(`Cancelled removing ${label}.`);
    window.setTimeout(() => {
      removeBtnRefs.current.get(stageKey)?.focus();
    }, 0);
  };

  const activeStage = stages[selectedIndex];
  const activeName = activeStage?.customerLabel.trim() || activeStage?.key || `Phase ${selectedIndex + 1}`;
  const canAdd = stages.length < MAX_STAGES;

  const commitRemove = (index: number, label: string) => {
    const remaining = stages.filter((_, i) => i !== index);
    const focusIndex = Math.min(index, Math.max(0, remaining.length - 1));
    const focusKey = remaining[focusIndex]?.key;
    setConfirmRemoveKey(null);
    onRemove(index);
    setAnnouncement(`Removed ${label}.`);
    if (focusKey) {
      window.setTimeout(() => {
        rowButtonRefs.current.get(focusKey)?.focus();
      }, 0);
    }
  };

  const handleMove = (index: number, delta: -1 | 1) => {
    const nextIndex = index + delta;
    if (nextIndex < 0 || nextIndex >= stages.length) return;
    const stage = stages[index]!;
    const label = stage.customerLabel.trim() || stage.key || `Phase ${index + 1}`;
    onMove(index, nextIndex);
    setAnnouncement(`Moved ${label} to position ${nextIndex + 1} of ${stages.length}.`);
    // Keep focus on the moved control, or switch to the opposite Move button at the rail edge (S27-4).
    const hitTopEdge = delta === -1 && nextIndex === 0;
    const hitBottomEdge = delta === 1 && nextIndex === stages.length - 1;
    window.setTimeout(() => {
      const targetMap = hitTopEdge
        ? moveDownRefs.current
        : hitBottomEdge
          ? moveUpRefs.current
          : delta === -1
            ? moveUpRefs.current
            : moveDownRefs.current;
      targetMap.get(stage.key)?.focus();
    }, 0);
  };

  return (
    <aside
      aria-label="Workflow phases"
      className="flex min-w-0 flex-col gap-3 rounded-[var(--radius-card)] border border-line bg-surface p-3 rp-forced-border"
    >
      <a
        href="#studio-phase-settings"
        className="sr-only focus:not-sr-only focus:inline-flex focus:min-h-11 focus:items-center focus:rounded-[var(--radius-control)] focus:bg-action focus:px-3 focus:text-sm focus:font-semibold focus:text-on-action"
      >
        Skip to phase settings
      </a>

      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h2
            id="studio-phases-heading"
            data-issue-path="stages"
            tabIndex={-1}
            className={cn("inline-block text-sm font-semibold text-ink", PROGRAMMATIC_FOCUS_TARGET_CLASS)}
          >
            Phases ({stages.length}/{MAX_STAGES})
          </h2>
          <p className="text-xs text-muted">
            Select a phase to edit or reorder.
          </p>
        </div>
        <button
          type="button"
          className="inline-flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-[var(--radius-control)] border border-line bg-surface-soft px-3 text-xs font-semibold text-ink lg:hidden"
          aria-expanded={mobileExpanded}
          onClick={() => setMobileExpanded((prev) => !prev)}
        >
          <span>{mobileExpanded ? "Hide phases" : `Phases: ${activeName}`}</span>
          {mobileExpanded ? <ChevronUp aria-hidden="true" className="size-4" /> : <ChevronDown aria-hidden="true" className="size-4" />}
        </button>
      </div>

      <p className="sr-only" role="status" aria-live="polite">
        {announcement}
      </p>

      <div className={cn("grid min-w-0 gap-2", mobileExpanded ? "grid" : "hidden lg:grid")}>
        <ol className="grid min-w-0 gap-2">
          {stages.map((stage, index) => {
            const label = stage.customerLabel.trim() || stage.staffLabel.trim() || stage.key || `Phase ${index + 1}`;
            const isSelected = index === selectedIndex;
            const isDisabled = stage.disabled === true;
            const phaseErrors = errorCounts?.get(index) ?? 0;

            return (
              <li
                key={`${stage.key}-${index}`}
                className={cn(
                  "grid min-w-0 gap-2 rounded-[var(--radius-control)] border p-2.5 transition-colors rp-forced-border",
                  isSelected ? "border-action bg-action-soft/60" : "border-line bg-surface-soft",
                  isDisabled && "border-dashed",
                )}
              >
                <button
                  ref={(el) => {
                    rowButtonRefs.current.set(stage.key, el);
                  }}
                  type="button"
                  aria-current={isSelected ? "true" : undefined}
                  onClick={() => {
                    onSelect(index);
                    setMobileExpanded(false);
                  }}
                  className="flex min-h-11 w-full min-w-0 items-start justify-between gap-2 rounded-[var(--radius-control)] px-1.5 py-1 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold text-ink">
                      {index + 1}. {label}
                    </span>
                    <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted">
                      <span>{stage.statusKeys.length} {stage.statusKeys.length === 1 ? "status" : "statuses"}</span>
                      {isDisabled ? (
                        <Badge tone="warning">
                          <EyeOff aria-hidden="true" className="mr-1 inline size-3" />
                          Disabled
                        </Badge>
                      ) : null}
                      {phaseErrors > 0 ? (
                        <Badge tone="danger">
                          {phaseErrors} {phaseErrors === 1 ? "error" : "errors"}
                        </Badge>
                      ) : null}
                    </span>
                  </span>
                </button>

                <div className="flex flex-wrap items-center gap-1 border-t border-line/60 pt-2">
                  <button
                    ref={(el) => {
                      moveUpRefs.current.set(stage.key, el);
                    }}
                    type="button"
                    disabled={disabled || index === 0}
                    aria-label={`Move ${label} up`}
                    title="Move up"
                    onClick={() => handleMove(index, -1)}
                    className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-[var(--radius-control)] border border-line bg-surface text-ink hover:bg-surface-soft disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <ArrowUp aria-hidden="true" className="size-4" />
                  </button>
                  <button
                    ref={(el) => {
                      moveDownRefs.current.set(stage.key, el);
                    }}
                    type="button"
                    disabled={disabled || index === stages.length - 1}
                    aria-label={`Move ${label} down`}
                    title="Move down"
                    onClick={() => handleMove(index, 1)}
                    className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-[var(--radius-control)] border border-line bg-surface text-ink hover:bg-surface-soft disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <ArrowDown aria-hidden="true" className="size-4" />
                  </button>
                  <button
                    type="button"
                    disabled={disabled || !canAdd}
                    aria-label={`Clone ${label}`}
                    title="Clone phase"
                    onClick={() => {
                      onClone(index);
                      setAnnouncement(`Cloned ${label}.`);
                    }}
                    className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-[var(--radius-control)] border border-line bg-surface text-ink hover:bg-surface-soft disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Copy aria-hidden="true" className="size-4" />
                  </button>
                  <button
                    type="button"
                    disabled={disabled}
                    aria-label={isDisabled ? `Enable ${label}` : `Disable ${label}`}
                    title={isDisabled ? "Enable phase" : "Disable phase"}
                    onClick={() => {
                      onToggleDisabled(index);
                      setAnnouncement(isDisabled ? `Enabled ${label}.` : `Disabled ${label}.`);
                    }}
                    className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-[var(--radius-control)] border border-line bg-surface text-ink hover:bg-surface-soft disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {isDisabled ? <Eye aria-hidden="true" className="size-4" /> : <EyeOff aria-hidden="true" className="size-4" />}
                  </button>
                  <button
                    ref={(el) => {
                      removeBtnRefs.current.set(stage.key, el);
                    }}
                    type="button"
                    disabled={disabled || stages.length <= 1}
                    aria-label={`Remove ${label}`}
                    title="Remove phase"
                    onClick={() => {
                      const statusCount = stage.statusKeys.length;
                      const questionCount = stage.questions?.length ?? 0;
                      if (statusCount > 0 || questionCount > 0) {
                        openRemoveConfirm(stage.key, label);
                      } else {
                        commitRemove(index, label);
                      }
                    }}
                    className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-[var(--radius-control)] border border-line bg-surface text-danger hover:bg-surface-soft disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Trash2 aria-hidden="true" className="size-4" />
                  </button>
                </div>
                {confirmRemoveKey === stage.key ? (
                  <div
                    ref={confirmRegionRef}
                    role="region"
                    aria-label={`Confirm removing ${label}`}
                    className="grid gap-2 rounded-[var(--radius-control)] border border-danger/40 bg-surface p-2.5 text-xs text-body"
                  >
                    <p className="font-medium text-ink">
                      Remove “{label}”? This will{" "}
                      {[
                        stage.statusKeys.length > 0
                          ? `unlink ${stage.statusKeys.length} ${stage.statusKeys.length === 1 ? "status" : "statuses"}`
                          : null,
                        (stage.questions?.length ?? 0) > 0
                          ? `remove ${stage.questions!.length} ${stage.questions!.length === 1 ? "question" : "questions"}`
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" and ")}
                      .
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="danger"
                        className="min-h-11"
                        onClick={() => commitRemove(index, label)}
                      >
                        Confirm remove {label}
                      </Button>
                      <Button
                        ref={cancelRemoveBtnRef}
                        type="button"
                        size="sm"
                        variant="secondary"
                        className="min-h-11"
                        onClick={() => cancelRemoveConfirm(stage.key, label)}
                      >
                        Cancel
                      </Button>
                    </div>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ol>

        <Button
          type="button"
          variant="secondary"
          disabled={disabled || !canAdd}
          onClick={onAdd}
          className="min-h-11 w-full justify-center"
        >
          <Plus aria-hidden="true" className="size-4" />
          Add phase
        </Button>
        {!canAdd ? (
          <p className="text-xs text-muted">Maximum of {MAX_STAGES} phases reached.</p>
        ) : null}
      </div>
    </aside>
  );
}
