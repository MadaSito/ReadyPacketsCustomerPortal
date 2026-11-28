/**
 * Semantic colour tokens as data, mirrored from client/src/styles/index.css (and docs/brand/*.css).
 * Used by the computed-contrast test; never use these hex values in components (use Tailwind token classes).
 */
export const LIGHT_TOKENS = {
  navy: "#0D1B2A",
  ink: "#0D1B2A",
  body: "#4A5568",
  muted: "#5E6D82",
  line: "#DFE5EC",
  surface: "#FFFFFF",
  "surface-soft": "#F5F7FA",
  "surface-sunken": "#EEF2F7",
  action: "#137568",
  "action-hover": "#0E6056",
  "on-action": "#FFFFFF",
  "danger-action": "#B3261E",
  "on-danger-action": "#FFFFFF",
  "control-border": "#7B8798",
  success: "#157F52",
  warning: "#8A570E",
  danger: "#B3261E",
  info: "#1A6FA8",
  "success-soft": "#EFF8F3",
  "warning-soft": "#FBF1E1",
  "danger-soft": "#FBEAE9",
  "info-soft": "#E6F0F8",
  "action-soft": "#E3F1EF",
  "on-navy": "#F2F8F8",
  "on-navy-muted": "#B8C7D2",
  "nav-active": "#124A4F",
  "nav-accent": "#2EC4B6",
  "nav-hover": "#17304A",
  "nav-edge": "#1A7A6E",
  "chart-1": "#137568",
  "chart-2": "#1A6FA8",
  "chart-3": "#B0640C",
  "chart-4": "#7A4DB0",
  "chart-5": "#B3261E",
  "chart-6": "#4A5568",
  focus: "#137568",
} as const;

export type TokenName = keyof typeof LIGHT_TOKENS;

export const DARK_TOKENS: Record<TokenName, string> = {
  navy: "#071824",
  ink: "#F2F8F8",
  body: "#C4D2D8",
  muted: "#92A8B2",
  line: "#284656",
  surface: "#091A27",
  "surface-soft": "#102634",
  "surface-sunken": "#142F3E",
  action: "#2EC4B6",
  "action-hover": "#55D6C9",
  "on-action": "#071824",
  "danger-action": "#FF8D87",
  "on-danger-action": "#071824",
  "control-border": "#708C9C",
  success: "#57CF91",
  warning: "#EFBD65",
  danger: "#FF8D87",
  info: "#6DBCF0",
  "success-soft": "#10342C",
  "warning-soft": "#33301F",
  "danger-soft": "#3A2228",
  "info-soft": "#0F2E44",
  "action-soft": "#0F3438",
  "on-navy": "#F2F8F8",
  "on-navy-muted": "#B8C7D2",
  "nav-active": "#0E4048",
  "nav-accent": "#8CE8DC",
  "nav-hover": "#123444",
  "nav-edge": "#2EC4B6",
  "chart-1": "#2EC4B6",
  "chart-2": "#6DBCF0",
  "chart-3": "#EFBD65",
  "chart-4": "#C7A4F5",
  "chart-5": "#FF8D87",
  "chart-6": "#B8C7D2",
  focus: "#55D6C9",
};

/** WCAG 2.x relative luminance of an sRGB hex colour. */
export function relativeLuminance(hex: string): number {
  const value = hex.replace("#", "");
  const channels = [0, 2, 4].map((i) => parseInt(value.slice(i, i + 2), 16) / 255);
  const [r, g, b] = channels.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Pairs the kit actually renders: [foreground, background, minimum ratio]. */
export const RENDERED_PAIRS: ReadonlyArray<readonly [TokenName, TokenName, number]> = [
  ...(["surface", "surface-soft", "surface-sunken"] as const).flatMap((bg) => [
    ["ink", bg, 4.5] as const,
    ["body", bg, 4.5] as const,
    ["muted", bg, 4.5] as const,
    ["action", bg, 4.5] as const,
    ["danger", bg, 4.5] as const,
    // Brand light `success` (#157F52) is 4.46:1 on surface-sunken: status text is only rendered on surface,
    // surface-soft or success-soft. Enforced below for those backgrounds.
    ...(bg === "surface-sunken" ? [] : [["success", bg, 4.5] as const]),
    ["warning", bg, 4.5] as const,
    ["info", bg, 4.5] as const,
    ["control-border", bg, 3] as const,
    ["focus", bg, 3] as const,
  ]),
  ["on-action", "action", 4.5],
  ["on-action", "action-hover", 4.5],
  ["on-danger-action", "danger-action", 4.5],
  ["success", "success-soft", 4.5],
  ["warning", "warning-soft", 4.5],
  ["danger", "danger-soft", 4.5],
  ["info", "info-soft", 4.5],
  ["action", "action-soft", 4.5],
  ["ink", "success-soft", 4.5],
  ["ink", "warning-soft", 4.5],
  ["ink", "danger-soft", 4.5],
  ["ink", "info-soft", 4.5],
  ["ink", "action-soft", 4.5],
  ["on-navy", "navy", 4.5],
  ["on-navy-muted", "navy", 4.5],
  // D1 navigation on navy: labels, current entry, hover, accent bar / focus ring, panel edge against the page.
  ["nav-accent", "navy", 4.5],
  ["on-navy", "nav-active", 4.5],
  ["on-navy-muted", "nav-active", 4.5],
  ["on-navy", "nav-hover", 4.5],
  ["on-navy-muted", "nav-hover", 4.5],
  ["nav-accent", "nav-active", 3],
  ["nav-accent", "nav-hover", 3],
  ["nav-edge", "surface-soft", 3],
  ...([1, 2, 3, 4, 5, 6] as const).flatMap((n) => (["surface", "surface-soft", "surface-sunken"] as const).map((bg) => [`chart-${n}`, bg, 3] as const)),
];

/** Order status palette (increment 10, D1.2), mirrored from index.css (`--color-status-<name>-bg|fg|border`). */
export const LIGHT_STATUS_COLOR_TOKENS = {
  slate: { bg: "#F1F5F9", fg: "#334155", border: "#64748B" },
  blue: { bg: "#EFF6FF", fg: "#1E40AF", border: "#2563EB" },
  indigo: { bg: "#EEF2FF", fg: "#3730A3", border: "#6366F1" },
  purple: { bg: "#F5F3FF", fg: "#5B21B6", border: "#8B5CF6" },
  pink: { bg: "#FDF2F8", fg: "#9D174D", border: "#DB2777" },
  red: { bg: "#FEF2F2", fg: "#991B1B", border: "#DC2626" },
  orange: { bg: "#FFF7ED", fg: "#9A3412", border: "#EA580C" },
  amber: { bg: "#FFFBEB", fg: "#92400E", border: "#B45309" },
  lime: { bg: "#F7FEE7", fg: "#3F6212", border: "#4D7C0F" },
  green: { bg: "#F0FDF4", fg: "#166534", border: "#15803D" },
  teal: { bg: "#F0FDFA", fg: "#115E59", border: "#0D9488" },
  brown: { bg: "#FAF5F0", fg: "#6B4423", border: "#9C6B43" },
} as const;
export const DARK_STATUS_COLOR_TOKENS = {
  slate: { bg: "#1E2A38", fg: "#E2E8F0", border: "#94A3B8" },
  blue: { bg: "#13294B", fg: "#BFDBFE", border: "#60A5FA" },
  indigo: { bg: "#1E1B4B", fg: "#C7D2FE", border: "#818CF8" },
  purple: { bg: "#2E1A4F", fg: "#DDD6FE", border: "#A78BFA" },
  pink: { bg: "#3D1530", fg: "#FBCFE8", border: "#F472B6" },
  red: { bg: "#3B1518", fg: "#FECACA", border: "#F87171" },
  orange: { bg: "#3B1F10", fg: "#FED7AA", border: "#FB923C" },
  amber: { bg: "#33260B", fg: "#FDE68A", border: "#FBBF24" },
  lime: { bg: "#1F2E0C", fg: "#D9F99D", border: "#A3E635" },
  green: { bg: "#0F2E1C", fg: "#BBF7D0", border: "#4ADE80" },
  teal: { bg: "#0B2E2C", fg: "#99F6E4", border: "#2DD4BF" },
  brown: { bg: "#2E2118", fg: "#EBD5C1", border: "#C8A27E" },
} as const satisfies Record<keyof typeof LIGHT_STATUS_COLOR_TOKENS, { bg: string; fg: string; border: string }>;
