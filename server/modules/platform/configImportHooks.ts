/**
 * Increment 24 (contract C10.2, C10.3; review M1, M4, L8): owner import hooks for configuration import.
 * Owner: platform maintainer (the port); each hook is owned and registered by its module.
 *
 * An `ownerHook` setting or flag is never written by the generic store path. A configuration import hands the
 * incoming values of one owner to that owner's hook, which:
 *  - checks its owner's own capability with fresh step-up, in the transaction, on every route into it (M4);
 *  - runs the owner's own validation (egress pre-check, field and completeness checks, destination ids);
 *  - applies the endpoint/identity rule: a changed endpoint with a configured secret clears the secret and its
 *    `*Last4`, clears verification, turns the flag off and lists the secret in `reenter`;
 *  - writes config first, then the secret rule, then the flag (L8), and records the owner's audit event.
 *
 * Hooks are registered by owner modules at construction time; the platform looks them up at import time.
 */
import type { UserRole } from "../../../shared/domain.js";
import type { SessionPrincipal, Tx } from "../../core/types.js";

/** Values already parsed by the destination registry schema, keyed by setting key. Only changed keys appear. */
export type ConfigHookIncoming = ReadonlyMap<string, unknown>;

export type ConfigHookRejectReason = "INVALID_VALUE" | "INCOMPLETE_CONNECTION";

export interface ConfigHookContext {
  /** Live, active accounts that sign in with an e-mail code only (read in the preview snapshot; not in the digest). */
  emailCodeAccounts: number;
  /** What `prepare` returned for this import (undefined when the hook has no `prepare`). */
  prepared: unknown;
}

export interface ConfigHookPreview {
  rejected: { key: string; reason: ConfigHookRejectReason }[];
  /** Plain-words consequence per incoming key (shown next to the change). */
  consequences: Readonly<Record<string, string>>;
  /** Secret keys the apply would clear; listed in `reenter`. */
  reenter: readonly string[];
}

export interface ConfigImportHook {
  /** Stable id, e.g. `smtp`. A later registration with the same id replaces the earlier one. */
  id: string;
  /** Non-secret setting and flag keys this hook imports. Every key is declared `ownerHook`. */
  keys: readonly string[];
  /** Keys whose versions bind the preview digest and are locked before the apply (includes secrets read). */
  watch: readonly string[];
  /** Named in `skipped` with `OWNER_CAPABILITY_REQUIRED`, e.g. `integrations.manage or mail.manage`. */
  capability: string;
  /** Role pre-check for the preview. The apply re-checks in the transaction with fresh step-up. */
  hasCapability(role: UserRole): boolean;
  /**
   * Optional slow checks (DNS resolution, egress allowlist and preset reads) run once per preview or apply BEFORE any
   * transaction opens, so a slow resolver never holds settings rows locked (N13). Must not write. The result is passed
   * to `preview` and `apply`, which re-check it against the values they write.
   */
  prepare?(actor: SessionPrincipal, incoming: ConfigHookIncoming): Promise<unknown>;
  preview(tx: Tx, actor: SessionPrincipal, incoming: ConfigHookIncoming, context: ConfigHookContext): Promise<ConfigHookPreview>;
  /** Re-checks the capability in `tx` first, re-validates, then writes. Throws to refuse the whole import. */
  apply(tx: Tx, actor: SessionPrincipal, incoming: ConfigHookIncoming, prepared: unknown): Promise<void>;
}

const hooks = new Map<string, ConfigImportHook>();

/**
 * Empties the registry. `createPlatformModule` calls it first, so every container starts with only the hooks its
 * own modules register and a hook bound to an earlier container's dependencies cannot survive (test isolation;
 * production builds one container).
 */
export function clearConfigImportHooks(): void {
  hooks.clear();
}

export function registerConfigImportHook(hook: ConfigImportHook): void {
  for (const other of hooks.values()) {
    if (other.id !== hook.id && other.keys.some((key) => hook.keys.includes(key))) {
      throw new Error(`config import hook ${hook.id} overlaps ${other.id}`);
    }
  }
  hooks.set(hook.id, Object.freeze({ ...hook }));
}

export function configImportHookFor(key: string): ConfigImportHook | undefined {
  for (const hook of hooks.values()) if (hook.keys.includes(key)) return hook;
  return undefined;
}

export function listConfigImportHooks(): ConfigImportHook[] {
  return [...hooks.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
}

/**
 * L10: per-server bookkeeping fields never travel and never appear in summaries: every `*Last4`, the Graph
 * `credentialVersion` counter and the off-site policy's `lastPolicyUnmetSignaled`. The destination keeps its own.
 */
const LOCAL_BOOKKEEPING_FIELDS: ReadonlySet<string> = new Set(["credentialVersion", "lastPolicyUnmetSignaled"]);
export const isLocalBookkeepingField = (key: string): boolean => /Last4$/.test(key) || LOCAL_BOOKKEEPING_FIELDS.has(key);

export function stripLocalBookkeeping(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripLocalBookkeeping);
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    if (isLocalBookkeepingField(key)) continue;
    out[key] = stripLocalBookkeeping(inner);
  }
  return out;
}
