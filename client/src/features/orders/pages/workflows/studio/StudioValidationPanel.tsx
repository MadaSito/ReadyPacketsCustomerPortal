/**
 * Increment 27 (Zone 3 — Collapsible Validation panel).
 * Shows blocking errors and warnings from the server plus client-side disabled-stage preview checks,
 * and surfaces cleared-binding checklists after a single-phase clone (`L-27b`, `N-27n`).
 * Clicking an issue jumps directly to the affected phase and setting tab.
 */
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from "lucide-react";
import { useEffect, useRef } from "react";
import type { StudioSettingGroup } from "@shared/workflowStages";
import { Badge, Button, Callout } from "@/ui";
import type { WorkflowIssue } from "../model";

export interface StudioValidationPanelProps {
  open: boolean;
  onClose: () => void;
  issues: readonly WorkflowIssue[];
  /** Cleared bindings reported by the most recent single-phase clone action. */
  cloneChecklist?: { phaseLabel: string; items: readonly string[] } | null;
  onDismissCloneChecklist?: () => void;
  onJumpToIssue: (issue: WorkflowIssue, group: StudioSettingGroup) => void;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
}

/** Maps a validation issue path to the Studio tab that owns that setting. */
export function studioGroupForIssuePath(path: string): StudioSettingGroup {
  if (/\.questions\b/.test(path)) return "questions";
  if (/\.(acknowledgement|completesOn|adminTasks)\b/.test(path)) return "gates";
  if (/\.stageActions\.(emailTemplateKey|setStatusKey|webhookTargetKey|dashboardAlert)\b/.test(path)) return "actions";
  if (/\.weight\b|\.stageActions\.completion\b/.test(path)) return "progress";
  if (/\.governance\b/.test(path)) return "uploads";
  if (/\.(folders|fileSync)\b/.test(path)) return "folders";
  return "content";
}

export function StudioValidationPanel({
  open,
  onClose,
  issues,
  cloneChecklist,
  onDismissCloneChecklist,
  onJumpToIssue,
  returnFocusRef,
}: StudioValidationPanelProps) {
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        window.setTimeout(() => returnFocusRef?.current?.focus(), 0);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose, returnFocusRef]);

  if (!open) return null;

  const errors = issues.filter((i) => i.severity === "error");
  const warnings = issues.filter((i) => i.severity === "warning");

  const handleClose = () => {
    onClose();
    window.setTimeout(() => returnFocusRef?.current?.focus(), 0);
  };

  return (
    <aside
      aria-label="Validation findings"
      className="flex min-w-0 flex-col gap-3 rounded-[var(--radius-card)] border border-line bg-surface p-4 rp-forced-border"
    >
      <div className="flex items-center justify-between gap-2 border-b border-line pb-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-ink">Validation</h2>
          <p className="text-xs text-muted">
            {errors.length === 0
              ? "Ready to publish"
              : `${errors.length} blocking ${errors.length === 1 ? "error" : "errors"}`}
            {warnings.length > 0 ? ` · ${warnings.length} ${warnings.length === 1 ? "warning" : "warnings"}` : ""}
          </p>
        </div>
        <button
          ref={closeButtonRef}
          type="button"
          onClick={handleClose}
          aria-label="Close validation panel"
          className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-[var(--radius-control)] border border-line bg-surface-soft text-ink hover:bg-surface"
        >
          <X aria-hidden="true" className="size-4" />
        </button>
      </div>

      {cloneChecklist && cloneChecklist.items.length > 0 ? (
        <Callout tone="info" title={`Cloned "${cloneChecklist.phaseLabel}" — bindings cleared`}>
          <p className="text-xs text-body">
            Review and re-enter any bindings you want on the cloned phase before publishing:
          </p>
          <ul className="mt-1.5 list-disc space-y-1 pl-4 text-xs text-body">
            {cloneChecklist.items.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
          {onDismissCloneChecklist ? (
            <div className="mt-2">
              <Button type="button" variant="secondary" onClick={onDismissCloneChecklist} className="min-h-11 text-xs">
                Dismiss checklist
              </Button>
            </div>
          ) : null}
        </Callout>
      ) : null}

      {errors.length === 0 && warnings.length === 0 ? (
        <div className="flex items-start gap-2 rounded-[var(--radius-control)] border border-line bg-surface-soft p-3 text-sm text-body">
          <CheckCircle2 aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-success" />
          <span>No blocking issues found in this draft.</span>
        </div>
      ) : null}

      {errors.length > 0 ? (
        <div className="grid min-w-0 gap-2">
          <div className="flex items-center gap-1.5">
            <AlertCircle aria-hidden="true" className="size-4 text-danger" />
            <h3 className="text-xs font-semibold tracking-wide text-danger uppercase">
              Blocking errors ({errors.length})
            </h3>
          </div>
          <ul className="grid min-w-0 gap-2">
            {errors.map((issue, idx) => {
              const group = studioGroupForIssuePath(issue.path);
              return (
                <li key={`${issue.code}-${issue.path}-${idx}`} className="min-w-0">
                  <button
                    type="button"
                    onClick={() => onJumpToIssue(issue, group)}
                    className="flex min-h-11 w-full flex-col items-start gap-1 rounded-[var(--radius-control)] border border-danger/30 bg-surface-soft p-2.5 text-left text-xs text-ink hover:border-danger focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action"
                  >
                    <span className="font-medium break-words text-ink">{issue.message}</span>
                    {issue.code ? (
                      <Badge tone="danger">{issue.code}</Badge>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {warnings.length > 0 ? (
        <div className="grid min-w-0 gap-2">
          <div className="flex items-center gap-1.5">
            <AlertTriangle aria-hidden="true" className="size-4 text-warning" />
            <h3 className="text-xs font-semibold tracking-wide text-warning uppercase">
              Warnings ({warnings.length})
            </h3>
          </div>
          <ul className="grid min-w-0 gap-2">
            {warnings.map((issue, idx) => {
              const group = studioGroupForIssuePath(issue.path);
              return (
                <li key={`${issue.code}-${issue.path}-${idx}`} className="min-w-0">
                  <button
                    type="button"
                    onClick={() => onJumpToIssue(issue, group)}
                    className="flex min-h-11 w-full flex-col items-start gap-1 rounded-[var(--radius-control)] border border-line bg-surface-soft p-2.5 text-left text-xs text-ink hover:border-action focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action"
                  >
                    <span className="font-medium break-words text-ink">{issue.message}</span>
                    {issue.code ? (
                      <Badge tone="warning">{issue.code}</Badge>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      <p className="flex items-start gap-1.5 text-xs text-muted">
        <Info aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
        <span>The server remains the final authority on publish validity.</span>
      </p>
    </aside>
  );
}
