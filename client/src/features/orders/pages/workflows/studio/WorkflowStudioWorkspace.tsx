/**
 * Increment 27 — Three-zone Workflow Studio workspace.
 * Zone 1: PhaseListRail (left rail / mobile collapsible strip)
 * Zone 2: PhaseStudioEditor (center editor card with 4 primary + 3 secondary setting tabs)
 * Zone 3: StudioValidationPanel (right collapsible panel on >= 1280px, stacked/drawer below)
 */
import { useMemo, useState } from "react";
import { DEFAULT_STAGE_FILE_SYNC, DEFAULT_STAGE_FOLDERS } from "@shared/orderStageFileSync";
import {
  cloneWorkflowStage,
  STUDIO_SETTING_GROUPS,
  type StudioSettingGroup,
  type WorkflowStage,
} from "@shared/workflowStages";
import { cn } from "@/ui";
import type { PhaseSlotRenderer, PhaseStatusOption } from "@/ui/phases";
import { issueFieldId, type WorkflowIssue } from "../model";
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

  const handleJumpToIssue = (issue: WorkflowIssue, group: StudioSettingGroup) => {
    const closingDrawer = validationOpen && !readIsDesktopValidationDock();
    if (closingDrawer) {
      onValidationOpenChange(false);
    }
    const match = /^stages\.(\d+)(?:\.|$)/.exec(issue.path);
    if (match) {
      const idx = Number(match[1]);
      if (idx >= 0 && idx < stages.length) {
        setSelectedIndex(idx);
        setActiveGroup(studioGroupForIssuePath(issue.path) ?? group);
        window.setTimeout(() => {
          const focusableIn = (container: HTMLElement | null): HTMLElement | null =>
            container?.querySelector<HTMLElement>(
              'input:not([disabled]), textarea:not([disabled]), select:not([disabled]), button:not([disabled]):not([data-studio-panel-nav]), [role="checkbox"]:not([disabled])',
            ) ?? null;
          const resolveTagged = (el: HTMLElement | null): HTMLElement | null => {
            if (!el) return null;
            if (el.tagName === "DIV" || el.tagName === "FIELDSET" || el.tagName === "SECTION") {
              return (
                el.querySelector<HTMLElement>('[aria-invalid="true"]') ??
                focusableIn(el) ??
                (el.hasAttribute("tabindex") ? el : null)
              );
            }
            return el;
          };
          const byId = issue.path ? document.getElementById(issueFieldId(issue.path)) : null;
          const tagged = issue.path ? Array.from(document.querySelectorAll<HTMLElement>("[data-issue-path]")) : [];
          const byDataRaw =
            tagged.find((el) => el.dataset.issuePath === issue.path) ??
            tagged.find((el) => Boolean(el.dataset.issuePath && issue.path.startsWith(`${el.dataset.issuePath}.`))) ??
            null;
          const byData = resolveTagged(byDataRaw);
          const studioRoot = document.getElementById("studio-phase-settings");
          const activePanel = studioRoot?.querySelector<HTMLElement>('[role="tabpanel"]') ?? null;
          const panelHeading =
            activePanel?.querySelector<HTMLElement>('h1[tabindex="-1"], h2[tabindex="-1"], h3[tabindex="-1"], h4[tabindex="-1"]') ??
            null;
          const fallback =
            activePanel?.querySelector<HTMLElement>('[aria-invalid="true"]') ??
            focusableIn(activePanel) ??
            panelHeading;
          const target = byId ?? byData ?? fallback;
          if (!target) return;
          target.scrollIntoView?.({
            block: "center",
            behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
          });
          target.focus({ preventScroll: true });
        }, closingDrawer ? 60 : 0);
      }
      return;
    }
    if (closingDrawer) {
      window.setTimeout(() => {
        onJumpToNonStageIssue?.(issue);
      }, 60);
    } else {
      onJumpToNonStageIssue?.(issue);
    }
  };

  return (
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
      />
    </div>
  );
}
