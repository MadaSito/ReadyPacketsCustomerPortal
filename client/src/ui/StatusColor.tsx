/**
 * Order status colour rendering (increment 10, D1.2). Owner: UI foundation maintainer.
 *
 * - WorkflowStatusBadge: the order/workflow status pill. Tone icon + text always; `color` (untrusted) only
 *   changes the palette when it is an exact palette member, otherwise the tone colours stay.
 * - StatusColorSwatch: decorative dot for a colour ("Automatic" shows a dashed ring).
 * - StatusColorPicker: radio group with 13 options (Automatic + 12 colours), each with a visible name, roving
 *   focus from Radix, 44 px rows, wrapping at 240 px, and a live badge preview.
 *
 * Test hooks: `[data-rp-status-badge]` with `data-status-tone` and `data-status-color` ("auto" or the palette
 * name actually applied), `[data-rp-status-swatch]`, `[data-rp-status-color-picker]`, `[data-rp-status-preview]`.
 */
import { CheckCircle2, CircleDot, Clock, ShieldAlert, XCircle } from "lucide-react";
import type { ReactNode } from "react";
import { Badge, type Tone } from "./Badge";
import { cn } from "./cn";
import { RadioGroup } from "./Field";
import { STATUS_COLOR_LABELS, STATUS_COLORS, statusColorSwatchClass, toStatusColor, type StatusColor } from "./statusColor";

export type WorkflowStatusTone = "neutral" | "info" | "success" | "warning" | "danger";
const WORKFLOW_TONES: readonly WorkflowStatusTone[] = ["neutral", "info", "success", "warning", "danger"];

const TONE_ICON: Readonly<Record<WorkflowStatusTone, ReactNode>> = {
  neutral: <CircleDot aria-hidden="true" />,
  info: <Clock aria-hidden="true" />,
  success: <CheckCircle2 aria-hidden="true" />,
  warning: <ShieldAlert aria-hidden="true" />,
  danger: <XCircle aria-hidden="true" />,
};

/** Untrusted tone → a workflow tone (unknown → neutral). */
export function toWorkflowStatusTone(value: unknown): WorkflowStatusTone {
  for (const tone of WORKFLOW_TONES) if (tone === value) return tone;
  return "neutral";
}

export interface WorkflowStatusBadgeProps {
  label: string;
  tone: string;
  /** Palette name from the DTO; null/absent/unknown = colours from the tone. */
  color?: string | null;
  className?: string;
}

export function WorkflowStatusBadge({ label, tone, color, className }: WorkflowStatusBadgeProps) {
  const safeTone = toWorkflowStatusTone(tone);
  const safeColor = toStatusColor(color);
  return (
    <Badge
      tone={safeTone as Tone}
      statusColor={safeColor}
      icon={TONE_ICON[safeTone]}
      className={cn("rp-status-badge", className)}
      data-rp-status-badge=""
      data-status-tone={safeTone}
      data-status-color={safeColor ?? "auto"}
    >
      {label}
    </Badge>
  );
}

export function StatusColorSwatch({ color, className }: { color: string | null | undefined; className?: string }) {
  const swatch = statusColorSwatchClass(color);
  return (
    <span
      aria-hidden="true"
      data-rp-status-swatch={toStatusColor(color) ?? "auto"}
      className={cn("rp-status-swatch inline-block size-4 shrink-0 rounded-full border", swatch ? cn(swatch, "border-transparent") : "border-2 border-dashed border-control-border bg-surface", className)}
    />
  );
}

export const STATUS_COLOR_AUTOMATIC_LABEL = "Automatic (from the tone)";
const AUTO = "auto";

export interface StatusColorPickerProps {
  value: string | null | undefined;
  onChange: (color: StatusColor | null) => void;
  /** Label and tone shown in the live preview badge. */
  previewLabel: string;
  tone: string;
  legend?: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  name?: string;
  className?: string;
}

export function StatusColorPicker({ value, onChange, previewLabel, tone, legend = "Badge colour", hint, error, name, className }: StatusColorPickerProps) {
  const current = toStatusColor(value);
  const options = [
    { value: AUTO, label: <SwatchLabel color={null} text={STATUS_COLOR_AUTOMATIC_LABEL} /> },
    ...STATUS_COLORS.map((color) => ({ value: color, label: <SwatchLabel color={color} text={STATUS_COLOR_LABELS[color]} /> })),
  ];
  return (
    <div className={cn("min-w-0 space-y-3", className)} data-rp-status-color-picker="">
      <RadioGroup
        legend={legend}
        hint={hint}
        error={error}
        name={name}
        orientation="horizontal"
        options={options}
        value={current ?? AUTO}
        onValueChange={(next) => onChange(toStatusColor(next))}
        className="[&_[role=radiogroup]]:gap-x-4 [&_[role=radiogroup]]:gap-y-0"
      />
      <p className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-muted" data-rp-status-preview="">
        <span>Preview</span>
        <WorkflowStatusBadge label={previewLabel.trim() || "Status"} tone={tone} color={current} className="whitespace-normal [&>span]:[overflow-wrap:anywhere] [&>span]:whitespace-normal" />
      </p>
    </div>
  );
}

function SwatchLabel({ color, text }: { color: StatusColor | null; text: string }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-2">
      <StatusColorSwatch color={color} />
      <span className="min-w-0 break-words">{text}</span>
    </span>
  );
}
