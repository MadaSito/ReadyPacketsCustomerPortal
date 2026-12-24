/**
 * Increment 27 (Zone 2 — Phase editor card).
 * Renders the selected workflow phase inside an accessible WAI-ARIA tablist:
 * 4 primary tabs first (Content, Questions, Rules & gates, Actions), followed by
 * 3 secondary setting tabs (Progress, Upload limits, Folders & sync).
 */
import { ArrowRight, Eye, EyeOff } from "lucide-react";
import { useId, useRef } from "react";
import {
  STUDIO_PRIMARY_GROUP_COUNT,
  STUDIO_SETTING_GROUPS,
  STUDIO_SETTING_GROUP_LABELS,
  type StudioSettingGroup,
  type WorkflowStage,
} from "@shared/workflowStages";
import { Badge, Button, Callout, Card, cn, PROGRAMMATIC_FOCUS_TARGET_CLASS } from "@/ui";
import { PhaseForm, type PhaseSlotRenderer, type PhaseStatusOption } from "@/ui/phases";

export interface PhaseStudioEditorProps {
  stage: WorkflowStage;
  stageIndex: number;
  activeGroup: StudioSettingGroup;
  onActiveGroupChange: (group: StudioSettingGroup) => void;
  onChange: (next: WorkflowStage) => void;
  onToggleDisabled: () => void;
  statusOptions: readonly PhaseStatusOption[];
  takenStatuses: ReadonlyMap<string, string>;
  workflowStatusKeys: readonly string[];
  errors: Readonly<Record<string, string>>;
  slots?: PhaseSlotRenderer;
  disabled?: boolean;
  keyWarning?: string;
}

/** Primary tabs before the visual divider (R12, shared constant). */
const primaryCount = STUDIO_PRIMARY_GROUP_COUNT;

export function PhaseStudioEditor({
  stage,
  stageIndex,
  activeGroup,
  onActiveGroupChange,
  onChange,
  onToggleDisabled,
  statusOptions,
  takenStatuses,
  workflowStatusKeys,
  errors,
  slots,
  disabled = false,
  keyWarning,
}: PhaseStudioEditorProps) {
  const uid = useId().replace(/:/g, "");
  const tabRefs = useRef<Map<StudioSettingGroup, HTMLButtonElement | null>>(new Map());
  const tabListRef = useRef<HTMLDivElement>(null);
  const panelHeadingRef = useRef<HTMLHeadingElement>(null);

  const phaseName = stage.customerLabel.trim() || stage.staffLabel.trim() || stage.key || `Phase ${stageIndex + 1}`;
  const currentIdx = STUDIO_SETTING_GROUPS.indexOf(activeGroup);
  const nextGroup = currentIdx >= 0 && currentIdx < STUDIO_SETTING_GROUPS.length - 1
    ? STUDIO_SETTING_GROUPS[currentIdx + 1]
    : null;

  const focusTab = (group: StudioSettingGroup) => {
    onActiveGroupChange(group);
    window.setTimeout(() => {
      const btn = tabRefs.current.get(group);
      btn?.focus();
      const list = tabListRef.current;
      if (btn && list) {
        // Horizontal-only instant adjustment: honours prefers-reduced-motion and never scrolls the page vertically.
        const btnLeft = btn.offsetLeft;
        const btnRight = btnLeft + btn.offsetWidth;
        if (btnLeft < list.scrollLeft) {
          list.scrollLeft = btnLeft;
        } else if (btnRight > list.scrollLeft + list.clientWidth) {
          list.scrollLeft = btnRight - list.clientWidth;
        }
      }
    }, 0);
  };

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (event.key === "ArrowRight") {
      event.preventDefault();
      focusTab(STUDIO_SETTING_GROUPS[(idx + 1) % STUDIO_SETTING_GROUPS.length]!);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      focusTab(STUDIO_SETTING_GROUPS[(idx - 1 + STUDIO_SETTING_GROUPS.length) % STUDIO_SETTING_GROUPS.length]!);
    } else if (event.key === "Home") {
      event.preventDefault();
      focusTab(STUDIO_SETTING_GROUPS[0]!);
    } else if (event.key === "End") {
      event.preventDefault();
      focusTab(STUDIO_SETTING_GROUPS[STUDIO_SETTING_GROUPS.length - 1]!);
    }
  };

  return (
    <section
      id="studio-phase-settings"
      aria-label="Phase settings"
      className="min-w-0"
    >
      <Card className="min-w-0">
        <div className="flex min-w-0 flex-col gap-4">
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-3 border-b border-line pb-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-semibold break-words text-ink">
                {stageIndex + 1}. {phaseName}
              </h2>
              {stage.disabled ? (
                <Badge tone="warning">
                  <EyeOff aria-hidden="true" className="mr-1 inline size-3.5" />
                  Disabled
                </Badge>
              ) : (
                <Badge tone="success">Active</Badge>
              )}
            </div>
            <p className="mt-0.5 font-mono text-xs text-muted">Key: {stage.key}</p>
          </div>
          <Button
            type="button"
            variant="secondary"
            disabled={disabled}
            onClick={onToggleDisabled}
            className="min-h-11"
          >
            {stage.disabled ? (
              <>
                <Eye aria-hidden="true" className="size-4" />
                Enable phase
              </>
            ) : (
              <>
                <EyeOff aria-hidden="true" className="size-4" />
                Disable phase
              </>
            )}
          </Button>
        </div>

        {stage.disabled ? (
          <Callout tone="warning" title="This phase is disabled for future versions">
            Disabled phases are hidden from customers, excluded from progress percentages, and create zero folders or automated actions on orders bound to this version. Existing orders on earlier published versions are unaffected.
          </Callout>
        ) : null}

        <div
          ref={tabListRef}
          role="tablist"
          aria-label={`Settings for ${phaseName}`}
          className="relative flex min-w-0 max-w-full items-center gap-1 overflow-x-auto border-b border-line pb-px [scrollbar-width:thin]"
        >
          {STUDIO_SETTING_GROUPS.map((group, idx) => {
            const isSelected = group === activeGroup;
            const isDivider = idx === primaryCount;
            return (
              <div key={group} className="flex shrink-0 items-center">
                {isDivider ? (
                  <span aria-hidden="true" className="mx-1.5 h-5 w-px bg-line" />
                ) : null}
                <button
                  ref={(el) => {
                    tabRefs.current.set(group, el);
                  }}
                  id={`${uid}-tab-${group}`}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  aria-controls={isSelected ? `${uid}-panel-${group}` : undefined}
                  tabIndex={isSelected ? 0 : -1}
                  onClick={() => onActiveGroupChange(group)}
                  onKeyDown={(event) => handleTabKeyDown(event, idx)}
                  className={cn(
                    "min-h-11 shrink-0 border-b-2 px-3 py-2 text-sm font-semibold whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-action",
                    isSelected
                      ? "border-action text-action"
                      : "border-transparent text-muted hover:text-ink",
                  )}
                >
                  {STUDIO_SETTING_GROUP_LABELS[group]}
                </button>
              </div>
            );
          })}
        </div>

        <div
          id={`${uid}-panel-${activeGroup}`}
          role="tabpanel"
          aria-labelledby={`${uid}-tab-${activeGroup}`}
          className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4"
        >
          <h3
            ref={panelHeadingRef}
            tabIndex={-1}
            className={cn(
              "sr-only focus:not-sr-only focus:inline-block focus:justify-self-start focus:text-sm focus:font-semibold focus:text-ink",
              PROGRAMMATIC_FOCUS_TARGET_CLASS,
            )}
          >
            {STUDIO_SETTING_GROUP_LABELS[activeGroup]} settings for {phaseName}
          </h3>

          <PhaseForm
            stage={stage}
            index={stageIndex}
            onChange={onChange}
            statusOptions={statusOptions}
            takenStatuses={takenStatuses}
            workflowStatusKeys={workflowStatusKeys}
            errors={errors}
            disabled={disabled}
            headingLevel={4}
            keyWarning={keyWarning}
            slots={slots}
            idPrefix={`studio-phase-${stageIndex}`}
            activeGroup={activeGroup}
          />

          {nextGroup ? (
            <div className="flex justify-end border-t border-line pt-3">
              <Button
                type="button"
                variant="secondary"
                data-studio-panel-nav="true"
                onClick={() => {
                  onActiveGroupChange(nextGroup);
                  window.setTimeout(() => panelHeadingRef.current?.focus(), 0);
                }}
                className="min-h-11"
              >
                <span>Next tab: {STUDIO_SETTING_GROUP_LABELS[nextGroup]}</span>
                <ArrowRight aria-hidden="true" className="size-4" />
              </Button>
            </div>
          ) : null}
        </div>
        </div>
      </Card>
    </section>
  );
}
