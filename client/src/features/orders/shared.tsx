/** Orders feature — shared presentation helpers. Owner: orders maintainer. */
import { Archive, Lock } from "lucide-react";
import { Badge, WorkflowStatusBadge } from "@/ui";

export type WorkflowTone = "neutral" | "info" | "success" | "warning" | "danger";
export type LockState = "none" | "review" | "finalized" | "legal_hold" | "imported_read_only";

/** Workflow status pill: icon + text, never colour alone. Unknown tones fall back to neutral; an unknown or absent
 * `color` keeps the tone colours (rendering and validation live in @/ui WorkflowStatusBadge). */
export function OrderStatusBadge({ label, tone, color }: { label: string; tone: string; color?: string | null }) {
  return <WorkflowStatusBadge label={label} tone={tone} color={color} />;
}

export const LOCK_LABELS: Record<LockState, string> = {
  none: "Open",
  review: "Locked for review",
  finalized: "Finalized",
  legal_hold: "Legal hold",
  imported_read_only: "Imported (read-only)",
};

export const LOCK_DESCRIPTIONS: Record<LockState, string> = {
  none: "Changes are allowed.",
  review: "ReadyPackets is reviewing this order. You can still view and download everything.",
  finalized: "This order is finalized. You can still view and download everything.",
  legal_hold: "This order is on hold. Nothing can be changed until the hold is released.",
  imported_read_only: "This order was imported from another installation and is read-only.",
};

export function LockBadge({ state }: { state: LockState }) {
  if (state === "none") return null;
  return (
    <Badge tone={state === "legal_hold" ? "danger" : "neutral"} icon={state === "imported_read_only" ? <Archive aria-hidden /> : <Lock aria-hidden />}>
      {LOCK_LABELS[state]}
    </Badge>
  );
}

export const ACCESS_ROLE_LABELS: Record<string, string> = {
  owner: "Owner",
  contributor: "Contributor",
  viewer: "Viewer",
  staff: "Staff",
  admin: "Administrator",
};

/** Opaque client-generated idempotency key (URL-safe, 22+ chars). Crypto-random; never derived from user data. */
export function newIdempotencyKey(): string {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return `k${out}`;
}

export const money = (amountMinor: number, currency: string) => ({ amountMinor, currency });
