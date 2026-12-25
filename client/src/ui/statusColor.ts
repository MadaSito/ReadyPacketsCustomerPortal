/**
 * Order status colour palette (increment 10, D1.2). Owner: UI foundation maintainer.
 *
 * A closed, named palette: a colour reaches the DOM only as one of the literal class strings below, chosen by an
 * exact match against STATUS_COLORS (own array members, never object keys, so "constructor" or "__proto__" can
 * never resolve). Anything else, including a value from the server, an import file or a URL, resolves to null,
 * which means "follow the tone". Colour is presentation only; the tone icon and the text label always stay.
 * Must list the same names as ORDER_STATUS_COLORS in shared/orderStatusCatalog.ts.
 */
export const STATUS_COLORS = ["slate", "blue", "indigo", "purple", "pink", "red", "orange", "amber", "lime", "green", "teal", "brown"] as const;
export type StatusColor = (typeof STATUS_COLORS)[number];

export const STATUS_COLOR_LABELS: Readonly<Record<StatusColor, string>> = Object.freeze({
  slate: "Slate",
  blue: "Blue",
  indigo: "Indigo",
  purple: "Purple",
  pink: "Pink",
  red: "Red",
  orange: "Orange",
  amber: "Amber",
  lime: "Lime",
  green: "Green",
  teal: "Teal",
  brown: "Brown",
});

/** Literal class strings (Tailwind generates only what it sees verbatim). */
const BADGE_CLASSES: Readonly<Record<StatusColor, string>> = Object.freeze({
  slate: "bg-status-slate-bg text-status-slate-fg border-status-slate-border",
  blue: "bg-status-blue-bg text-status-blue-fg border-status-blue-border",
  indigo: "bg-status-indigo-bg text-status-indigo-fg border-status-indigo-border",
  purple: "bg-status-purple-bg text-status-purple-fg border-status-purple-border",
  pink: "bg-status-pink-bg text-status-pink-fg border-status-pink-border",
  red: "bg-status-red-bg text-status-red-fg border-status-red-border",
  orange: "bg-status-orange-bg text-status-orange-fg border-status-orange-border",
  amber: "bg-status-amber-bg text-status-amber-fg border-status-amber-border",
  lime: "bg-status-lime-bg text-status-lime-fg border-status-lime-border",
  green: "bg-status-green-bg text-status-green-fg border-status-green-border",
  teal: "bg-status-teal-bg text-status-teal-fg border-status-teal-border",
  brown: "bg-status-brown-bg text-status-brown-fg border-status-brown-border",
});

/** Solid swatch (picker, canvas bars): the border token, which is ≥ 3:1 on every page surface. */
const SWATCH_CLASSES: Readonly<Record<StatusColor, string>> = Object.freeze({
  slate: "bg-status-slate-border",
  blue: "bg-status-blue-border",
  indigo: "bg-status-indigo-border",
  purple: "bg-status-purple-border",
  pink: "bg-status-pink-border",
  red: "bg-status-red-border",
  orange: "bg-status-orange-border",
  amber: "bg-status-amber-border",
  lime: "bg-status-lime-border",
  green: "bg-status-green-border",
  teal: "bg-status-teal-border",
  brown: "bg-status-brown-border",
});

/** Left accent bar (flow canvas cards): the border token on the start edge. */
const ACCENT_BAR_CLASSES: Readonly<Record<StatusColor, string>> = Object.freeze({
  slate: "border-l-status-slate-border",
  blue: "border-l-status-blue-border",
  indigo: "border-l-status-indigo-border",
  purple: "border-l-status-purple-border",
  pink: "border-l-status-pink-border",
  red: "border-l-status-red-border",
  orange: "border-l-status-orange-border",
  amber: "border-l-status-amber-border",
  lime: "border-l-status-lime-border",
  green: "border-l-status-green-border",
  teal: "border-l-status-teal-border",
  brown: "border-l-status-brown-border",
});

/** Untrusted input → a palette member or null ("Automatic"). Exact, case-sensitive match only. */
export function toStatusColor(value: unknown): StatusColor | null {
  if (typeof value !== "string") return null;
  for (const color of STATUS_COLORS) if (color === value) return color;
  return null;
}

/** Badge classes for a colour, or null when the value is not a palette member (callers fall back to the tone). */
export function statusColorBadgeClass(value: unknown): string | null {
  const color = toStatusColor(value);
  return color ? BADGE_CLASSES[color] : null;
}

/** Solid swatch class for a colour, or null when the value is not a palette member. */
export function statusColorSwatchClass(value: unknown): string | null {
  const color = toStatusColor(value);
  return color ? SWATCH_CLASSES[color] : null;
}

/** Left accent bar class for a colour, or null when the value is not a palette member. */
export function statusColorAccentBarClass(value: unknown): string | null {
  const color = toStatusColor(value);
  return color ? ACCENT_BAR_CLASSES[color] : null;
}
