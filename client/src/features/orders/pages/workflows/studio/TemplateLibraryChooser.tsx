/**
 * Increment 27 (C4 — Template Library Card Chooser).
 * Accessible card chooser over the existing `orders.admin.workflows.drafts.create` sources
 * (`standard_phases`, `standard`, `blank`, `copy`). No new template table or server source.
 */
import { Copy, FilePlus2, Layers, ListChecks, type LucideIcon } from "lucide-react";
import { cn } from "@/ui";

export type DraftTemplateSource = "phases" | "standard" | "blank" | "copy";

export interface TemplateCardOption {
  value: DraftTemplateSource;
  title: string;
  summary: string;
  meta: string;
  icon: LucideIcon;
}

export const TEMPLATE_CARD_OPTIONS: readonly TemplateCardOption[] = [
  {
    value: "phases",
    title: "ReadyPackets phases (recommended)",
    summary: "Starts with structured customer phases, upload areas, review checkpoints, and default statuses.",
    meta: "Recommended for phased order intake",
    icon: Layers,
  },
  {
    value: "standard",
    title: "The standard workflow (statuses)",
    summary: "Starts with the classic linear order statuses and transitions without custom phase cards.",
    meta: "Statuses and transitions only",
    icon: ListChecks,
  },
  {
    value: "blank",
    title: "Blank workflow",
    summary: "Starts with minimal initial and terminal statuses so you can build every phase from scratch.",
    meta: "Minimal starting point",
    icon: FilePlus2,
  },
  {
    value: "copy",
    title: "Copy an existing workflow",
    summary: "Duplicates a published workflow version into a fresh independent draft.",
    meta: "Requires an existing published workflow",
    icon: Copy,
  },
];

export interface TemplateLibraryChooserProps {
  value: DraftTemplateSource;
  onChange: (next: DraftTemplateSource) => void;
  hasCopyableWorkflows: boolean;
  name?: string;
}

export function TemplateLibraryChooser({
  value,
  onChange,
  hasCopyableWorkflows,
  name = "workflow-template-source",
}: TemplateLibraryChooserProps) {
  return (
    <fieldset className="grid min-w-0 gap-2.5">
      <legend className="text-sm font-semibold text-ink">Choose a starting template</legend>
      <div className="grid min-w-0 gap-2.5 sm:grid-cols-2">
        {TEMPLATE_CARD_OPTIONS.map((option) => {
          const Icon = option.icon;
          const disabled = option.value === "copy" && !hasCopyableWorkflows;
          const checked = value === option.value;
          return (
            <label
              key={option.value}
              className={cn(
                "flex min-h-11 cursor-pointer items-start gap-3 rounded-[var(--radius-card)] border p-3.5 transition-colors focus-within:ring-2 focus-within:ring-action focus-within:ring-offset-1 rp-forced-border",
                checked ? "border-action bg-action-soft/60" : "border-line bg-surface hover:bg-surface-soft",
                disabled && "cursor-not-allowed opacity-50",
              )}
            >
              <input
                type="radio"
                name={name}
                value={option.value}
                checked={checked}
                disabled={disabled}
                onChange={() => onChange(option.value)}
                className="mt-1 size-4 shrink-0 cursor-pointer accent-[var(--color-action)] disabled:cursor-not-allowed"
              />
              <span className="grid min-w-0 flex-1 gap-1">
                <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-ink">
                  <Icon aria-hidden="true" className="size-4 shrink-0 text-action" />
                  <span>{option.title}</span>
                </span>
                <span className="text-xs leading-relaxed text-body">{option.summary}</span>
                <span className="text-xs text-muted">{option.meta}</span>
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
