/**
 * Increment 27 — Three-zone Workflow Studio workspace.
 * Zone 1: PhaseListRail (left rail / mobile collapsible strip)
 * Zone 2: PhaseStudioEditor (center editor card with 4 primary + 3 secondary setting tabs)
 * Zone 3: StudioValidationPanel (right collapsible panel on >= 1280px, stacked/drawer below)
 */
import { useMemo, useRef, useState } from "react";
import { DEFAULT_STAGE_FILE_SYNC, DEFAULT_STAGE_FOLDERS } from "@shared/orderStageFileSync";
import {
  cloneWorkflowStage,
  STUDIO_SETTING_GROUPS,
  type StudioSettingGroup,
  type WorkflowStage,
} from "@shared/workflowStages";
import { cn } from "@/ui";
import type { PhaseSlotRenderer, PhaseStatusOption } from "@/ui/phases";
import { type WorkflowIssue } from "../model";
import { focusIssueTarget, resolveStudioIssueFocusTarget } from "./issueFocus";
import { PhaseListRail } from "./PhaseListRail";
import { PhaseStudioEditor } from "./PhaseStudioEditor";
import {
  readIsDesktopValidationDock,
  StudioValidationPanel,
  studioGroupForIssuePath,
} from "./StudioValidationPanel";

export interface WorkflowStudioWorkspaceProps {
  stages: readonly WorkflowStage[];
  onStagesChange: (next: WorkflowStage[]) => void;
  statusOptions: readonly PhaseStatusOption[];
  workflowStatusKeys: readonly string[];
  issues: readonly WorkflowIssue[];
  validationOpen: boolean;
  onValidationOpenChange: (open: boolean) => void;
  validationToggleRef?: React.RefObject<HTMLElement | null>;
  /** Incremented by the header "Validate" action to focus the validation panel heading. */
  validationFocusSeq?: number;
  /** Whether the draft has unsaved local edits since the last saved server check. */
  dirty?: boolean;
  /** Historical stage keys retired from this workflow lineage that new/cloned phases must avoid (N-27an). */
  retiredStageKeys?: readonly string[];
  slots?: PhaseSlotRenderer;
  disabled?: boolean;
  /** Called when the user clicks a non-stage validation issue (e.g. states.* or transitions.*). */
  onJumpToNonStageIssue?: (issue: WorkflowIssue) => void;
  /** External jump request (e.g. from the header findings drawer) selecting a phase and setting group. */
  focusRequest?: { stageIndex: number; group: StudioSettingGroup; nonce: number } | null;
}

function makeNewStage(existing: readonly WorkflowStage[], retiredStageKeys: readonly string[] = []): WorkflowStage {
  const taken = new Set([...existing.map((s) => s.key), ...retiredStageKeys]);
  let idx = existing.length + 1;
  let key = `phase_${idx}`;
  while (taken.has(key)) {
    idx += 1;
    key = `phase_${idx}`;
  }
  const label = `Phase ${idx}`;
  return {
    key,
    customerLabel: label,
    staffLabel: label,
    statusKeys: [],
    actions: {
      uploadDocuments: false,
      answerQuestions: false,
      recordAudio: false,
      uploadAudio: false,
      teamFileReview: false,
    },
    folders: { ...DEFAULT_STAGE_FOLDERS },
    fileSync: { ...DEFAULT_STAGE_FILE_SYNC },
    acknowledgement: { policy: "none" },
    progression: "next",
    adminTasks: [],
    completesOn: "manual",
    weight: 1,
  };
}

const VALID_STUDIO_GROUPS = new Set<string>(STUDIO_SETTING_GROUPS);

function readInitialDeepLink(stages: readonly WorkflowStage[]): { stageIndex: number; group: StudioSettingGroup } {
  if (typeof window === "undefined") return { stageIndex: 0, group: "content" };
  try {
    const params = new URLSearchParams(window.location.search);
    const phaseParam = params.get("phase");
    const groupParam = params.get("group");
    const matchedIdx = phaseParam ? stages.findIndex((s) => s.key === phaseParam) : -1;
    const stageIndex = matchedIdx >= 0 ? matchedIdx : 0;
    const group: StudioSettingGroup =
      groupParam && VALID_STUDIO_GROUPS.has(groupParam) ? (groupParam as StudioSettingGroup) : "content";
    return { stageIndex, group };
  } catch {
    return { stageIndex: 0, group: "content" };
  }
}

export function WorkflowStudioWorkspace({
  stages,
  onStagesChange,
  statusOptions,
  workflowStatusKeys,
  issues,
  validationOpen,
  onValidationOpenChange,
  validationToggleRef,
  validationFocusSeq = 0,
  dirty = false,
  retiredStageKeys = [],
  slots,
  disabled = false,
  onJumpToNonStageIssue,
  focusRequest,
}: WorkflowStudioWorkspaceProps) {
  const [selectedIndex, setSelectedIndex] = useState(() => focusRequest?.stageIndex ?? readInitialDeepLink(stages).stageIndex);
  const [activeGroup, setActiveGroup] = useState<StudioSettingGroup>(() => focusRequest?.group ?? readInitialDeepLink(stages).group);
  const [prevFocusRequest, setPrevFocusRequest] = useState(focusRequest);
  const [cloneChecklist, setCloneChecklist] = useState<{ phaseLabel: string; items: readonly string[] } | null>(null);

  if (focusRequest && focusRequest !== prevFocusRequest) {
    setPrevFocusRequest(focusRequest);
    setSelectedIndex(focusRequest.stageIndex);
    setActiveGroup(focusRequest.group);
  }

  const safeIndex = stages.length > 0 ? Math.min(selectedIndex, stages.length - 1) : 0;
  const activeStage = stages[safeIndex];

  const errorCounts = useMemo(() => {
    const counts = new Map<number, number>();
    for (const issue of issues) {
      if (issue.severity !== "error") continue;
      const match = /^stages\.(\d+)(?:\.|$)/.exec(issue.path);
      if (!match) continue;
      const idx = Number(match[1]);
      counts.set(idx, (counts.get(idx) ?? 0) + 1);
    }
    return counts;
  }, [issues]);

  const activeStageErrors = useMemo(() => {
    const map: Record<string, string> = {};
    const prefix = `stages.${safeIndex}`;
    for (const issue of issues) {
      if (issue.severity !== "error") continue;
      if (issue.path === prefix) {
        if (!map[""]) map[""] = issue.message;
      } else if (issue.path.startsWith(`${prefix}.`)) {
        const rel = issue.path.slice(prefix.length + 1);
        if (!map[rel]) map[rel] = issue.message;
      }
    }
    return map;
  }, [issues, safeIndex]);

  const takenStatuses = useMemo(() => {
    const map = new Map<string, string>();
    stages.forEach((s, idx) => {
      if (idx === safeIndex) return;
      const label = s.customerLabel.trim() || s.staffLabel.trim() || s.key || `Phase ${idx + 1}`;
      for (const key of s.statusKeys) {
        if (!map.has(key)) map.set(key, label);
      }
    });
    return map;
  }, [stages, safeIndex]);

  const handleMove = (fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex || toIndex < 0 || toIndex >= stages.length) return;
    const next = [...stages];
    const [moved] = next.splice(fromIndex, 1);
    if (!moved) return;
    next.splice(toIndex, 0, moved);
    onStagesChange(next);
    if (safeIndex === fromIndex) setSelectedIndex(toIndex);
    else if (fromIndex < safeIndex && toIndex >= safeIndex) setSelectedIndex(safeIndex - 1);
    else if (fromIndex > safeIndex && toIndex <= safeIndex) setSelectedIndex(safeIndex + 1);
  };

  const handleClone = (index: number) => {
    const source = stages[index];
    if (!source) return;
    const { stage: cloned, clearedBindings } = cloneWorkflowStage(source, stages, retiredStageKeys);
    const next = [...stages];
    next.splice(index + 1, 0, cloned);
    onStagesChange(next);
    setSelectedIndex(index + 1);
    setActiveGroup("content");
    if (clearedBindings.length > 0) {
      setCloneChecklist({ phaseLabel: cloned.customerLabel, items: clearedBindings });
      onValidationOpenChange(true);
    }
  };

  const handleToggleDisabled = (index: number) => {
    const target = stages[index];
    if (!target) return;
    const nextStage: WorkflowStage = { ...target };
    if (target.disabled) delete nextStage.disabled;
    else nextStage.disabled = true;
    const next = stages.map((s, idx) => (idx === index ? nextStage : s));
    onStagesChange(next);
  };

  const handleRemove = (index: number) => {
    if (stages.length <= 1) return;
    const next = stages.filter((_, idx) => idx !== index);
    onStagesChange(next);
    if (index < safeIndex) setSelectedIndex(safeIndex - 1);
    else if (safeIndex >= next.length) setSelectedIndex(next.length - 1);
  };

  const handleAdd = () => {
    const created = makeNewStage(stages, retiredStageKeys);
    onStagesChange([...stages, created]);
    setSelectedIndex(stages.length);
    setActiveGroup("content");
  };

  const pendingDrawerJumpRef = useRef<(() => void) | null>(null);

  const handleDrawerCloseAutoFocus = (event: Event) => {
    const pending = pendingDrawerJumpRef.current;
    if (!pending) return;
    pendingDrawerJumpRef.current = null;
    event.preventDefault();
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(() => pending());
    } else {
      pending();
    }
  };

  const handleJumpToIssue = (issue: WorkflowIssue, group: StudioSettingGroup) => {
    const closingDrawer = validationOpen && !readIsDesktopValidationDock();
    if (issue.path === "stages") {
      const focusStagesRoot = () => {
        focusIssueTarget(resolveStudioIssueFocusTarget("stages"));
      };
      if (closingDrawer) {
        pendingDrawerJumpRef.current = focusStagesRoot;
        onValidationOpenChange(false);
      } else {
        window.setTimeout(focusStagesRoot, 0);
      }
      return;
    }
    const match = /^stages\.(\d+)(?:\.|$)/.exec(issue.path);
    if (match) {
      const idx = Number(match[1]);
      if (idx >= 0 && idx < stages.length) {
        setSelectedIndex(idx);
        setActiveGroup(studioGroupForIssuePath(issue.path) ?? group);
        const focusStageTarget = () => {
          focusIssueTarget(resolveStudioIssueFocusTarget(issue.path));
        };
        if (closingDrawer) {
          pendingDrawerJumpRef.current = focusStageTarget;
          onValidationOpenChange(false);
        } else {
          window.setTimeout(focusStageTarget, 0);
        }
      } else if (closingDrawer) {
        onValidationOpenChange(false);
      }
      return;
    }
    const runNonStageJump = () => {
      onJumpToNonStageIssue?.(issue);
    };
    if (closingDrawer) {
      pendingDrawerJumpRef.current = runNonStageJump;
      onValidationOpenChange(false);
    } else {
      runNonStageJump();
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <h2
        id="studio-phases-heading"
        data-issue-path="stages"
        tabIndex={-1}
        className="sr-only rounded-[var(--radius-control)] outline-none focus-visible:not-sr-only focus-visible:text-sm focus-visible:font-semibold focus-visible:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action"
      >
        Workflow phases
      </h2>
      <div
        className={cn(
          "grid min-w-0 grid-cols-[minmax(0,1fr)] items-start gap-4",
          validationOpen
            ? "lg:grid-cols-[minmax(16rem,18rem)_minmax(0,1fr)] xl:grid-cols-[minmax(16rem,18rem)_minmax(0,1fr)_minmax(17rem,20rem)]"
            : "lg:grid-cols-[minmax(16rem,18rem)_minmax(0,1fr)]",
        )}
      >
        <PhaseListRail
          stages={stages}
          selectedIndex={safeIndex}
          onSelect={setSelectedIndex}
          onMove={handleMove}
          onClone={handleClone}
          onToggleDisabled={handleToggleDisabled}
          onRemove={handleRemove}
          onAdd={handleAdd}
          errorCounts={errorCounts}
          disabled={disabled}
        />

        {activeStage ? (
          <PhaseStudioEditor
            stage={activeStage}
            stageIndex={safeIndex}
            activeGroup={activeGroup}
            onActiveGroupChange={setActiveGroup}
            onChange={(nextStage) => {
              onStagesChange(stages.map((s, idx) => (idx === safeIndex ? nextStage : s)));
            }}
            onToggleDisabled={() => handleToggleDisabled(safeIndex)}
            statusOptions={statusOptions}
            takenStatuses={takenStatuses}
            workflowStatusKeys={workflowStatusKeys}
            errors={activeStageErrors}
            slots={slots}
            disabled={disabled}
          />
        ) : null}

        <StudioValidationPanel
          open={validationOpen}
          onClose={() => onValidationOpenChange(false)}
          issues={issues}
          dirty={dirty}
          cloneChecklist={cloneChecklist}
          onDismissCloneChecklist={() => setCloneChecklist(null)}
          onJumpToIssue={handleJumpToIssue}
          returnFocusRef={validationToggleRef}
          focusSeq={validationFocusSeq}
          onDrawerCloseAutoFocus={handleDrawerCloseAutoFocus}
        />
      </div>
    </div>
  );
}
