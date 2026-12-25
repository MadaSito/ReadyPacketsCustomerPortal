/**
 * Increment 27 (Zone 3 — Collapsible Validation panel).
 * Shows blocking errors and warnings from the server plus client-side disabled-stage preview checks,
 * and surfaces cleared-binding checklists after a single-phase clone (`L-27b`, `N-27n`).
 * Clicking an issue jumps directly to the affected phase, setting tab, and offending input (`issueFieldId`).
 * At >= 1280px renders inline as a docked `<aside>`; below 1280px renders in a focus-managed `<Drawer>`.
 */
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { StudioSettingGroup } from "@shared/workflowStages";
import { Badge, Button, Callout, cn, Drawer, NAVIGATION_FOCUS_HEADING_CLASS } from "@/ui";
import type { WorkflowIssue } from "../model";

export interface StudioValidationPanelProps {
  open: boolean;
  onClose: () => void;
  issues: readonly WorkflowIssue[];
  /** Whether the draft has unsaved local edits since the last server check. */
  dirty?: boolean;
  /** Cleared bindings reported by the most recent single-phase clone action. */
  cloneChecklist?: { phaseLabel: string; items: readonly string[] } | null;
  onDismissCloneChecklist?: () => void;
  onJumpToIssue: (issue: WorkflowIssue, group: StudioSettingGroup) => void;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
  /** Incremented by the header "Validate" action to move focus into the validation panel. */
  focusSeq?: number;
  /** Called by the narrow-screen Drawer when it closes so Show jumps can take over focus deterministically. */
  onDrawerCloseAutoFocus?: (event: Event) => void;
}

/** Maps a validation issue path to the Studio tab that owns that setting. */
export function studioGroupForIssuePath(path: string): StudioSettingGroup {
  if (/\.questions\b/.test(path)) return "questions";
  if (/\.(acknowledgement|completesOn|adminTasks)\b/.test(path)) return "gates";
  if (/\.weight\b|\.stageActions\.completion\b/.test(path)) return "progress";
  if (/\.stageActions\b/.test(path)) return "actions";
  if (/\.governance\b/.test(path)) return "uploads";
  if (/\.(folders|fileSync)\b/.test(path)) return "folders";
  return "content";
}

export function readIsDesktopValidationDock(): boolean {
  if (typeof window === "undefined") return true;
  if (typeof window.matchMedia === "function" && window.matchMedia("(min-width: 1280px)").matches) return true;
  return window.innerWidth >= 1280;
}

function useIsDesktopValidationDock(): boolean {
  const [isDesktop, setIsDesktop] = useState(readIsDesktopValidationDock);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const sync = () => setIsDesktop(readIsDesktopValidationDock());
    const mql = typeof window.matchMedia === "function" ? window.matchMedia("(min-width: 1280px)") : null;
    mql?.addEventListener("change", sync);
    window.addEventListener("resize", sync);
    return () => {
      mql?.removeEventListener("change", sync);
      window.removeEventListener("resize", sync);
    };
  }, []);

  return isDesktop;
}

export function StudioValidationPanel({
  open,
  onClose,
  issues,
  dirty = false,
  cloneChecklist,
  onDismissCloneChecklist,
  onJumpToIssue,
  returnFocusRef,
  focusSeq = 0,
  onDrawerCloseAutoFocus,
}: StudioValidationPanelProps) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const asideRef = useRef<HTMLElement>(null);
  const isDesktop = useIsDesktopValidationDock();
  const prevIsDesktopRef = useRef(isDesktop);

  // LD-27-12: if the docked panel was open on desktop and the viewport drops below 1280px,
  // close it rather than auto-opening a modal Drawer unprompted.
  useEffect(() => {
    const wasDesktop = prevIsDesktopRef.current;
    prevIsDesktopRef.current = isDesktop;
    if (wasDesktop && !isDesktop && open) {
      onClose();
    }
  }, [isDesktop, open, onClose]);

  useEffect(() => {
    if (!open || focusSeq === 0) return;
    window.setTimeout(() => headingRef.current?.focus(), 0);
  }, [open, focusSeq]);

  useEffect(() => {
    if (!open || !isDesktop) return;
    const el = asideRef.current;
    if (!el) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        event.preventDefault();
        onClose();
        window.setTimeout(() => returnFocusRef?.current?.focus(), 0);
      }
    };
    el.addEventListener("keydown", onKeyDown);
    return () => el.removeEventListener("keydown", onKeyDown);
  }, [open, isDesktop, onClose, returnFocusRef]);

  if (!open) return null;

  const errors = issues.filter((i) => i.severity === "error");
  const warnings = issues.filter((i) => i.severity === "warning");

  const handleClose = () => {
    onClose();
    window.setTimeout(() => returnFocusRef?.current?.focus(), 0);
  };

  const statusText =
    errors.length === 0
      ? dirty
        ? "Unsaved edits — run Validate to check"
        : "No blocking errors in the last saved check"
      : `${errors.length} blocking ${errors.length === 1 ? "error" : "errors"}`;

  const body = (
    <div className="flex min-w-0 flex-col gap-3">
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
          <span>
            {dirty
              ? "No blocking errors in the last saved check. Save or validate to check your unsaved edits."
              : "No blocking errors in the last saved check."}
          </span>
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
        <span>Select any finding to jump directly to its phase and setting.</span>
      </p>
    </div>
  );

  if (!isDesktop) {
    return (
      <Drawer
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) handleClose();
        }}
        onCloseAutoFocus={onDrawerCloseAutoFocus}
        title="Validation"
        description={`${statusText}${warnings.length > 0 ? ` · ${warnings.length} ${warnings.length === 1 ? "warning" : "warnings"}` : ""}`}
        side="right"
        width="md"
      >
        {body}
      </Drawer>
    );
  }

  return (
    <aside
      ref={asideRef}
      aria-label="Validation findings"
      className="flex min-w-0 flex-col gap-3 rounded-[var(--radius-card)] border border-line bg-surface p-4 rp-forced-border"
    >
      <div className="flex items-center justify-between gap-2 border-b border-line pb-3">
        <div className="min-w-0">
          <h2 ref={headingRef} tabIndex={-1} className={cn("inline-block text-sm font-semibold text-ink", NAVIGATION_FOCUS_HEADING_CLASS)}>
            Validation
          </h2>
          <p className="text-xs text-muted">
            {statusText}
            {warnings.length > 0 ? ` · ${warnings.length} ${warnings.length === 1 ? "warning" : "warnings"}` : ""}
          </p>
        </div>
        <button
          type="button"
          onClick={handleClose}
          aria-label="Close validation panel"
          className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-[var(--radius-control)] border border-line bg-surface-soft text-ink hover:bg-surface"
        >
          <X aria-hidden="true" className="size-4" />
        </button>
      </div>
      {body}
    </aside>
  );
}
