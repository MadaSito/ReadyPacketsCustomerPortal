/**
 * Typed settings / secrets / feature-flag declarations. Owner: platform maintainer.
 *
 * Every module declares the settings it reads in a module-level file of its own; declarations register
 * on import (ES modules evaluate once per process). The database-backed store refuses writes to
 * undeclared keys, validates every value with the declared Zod schema and never returns secrets.
 * The helpers below work against the core `SettingsStore` contract, so they also work with test fakes.
 */
import { z } from "zod";
import { DomainError } from "../../core/errors.js";
import type { SettingsStore, Tx } from "../../core/types.js";
import { CAPABILITIES, type Capability } from "../../../shared/capabilities.js";

export const SETTING_GROUPS = [
  "general",
  "presentation",
  "security",
  "identity",
  "mail",
  "integrations",
  "observability",
  "backup",
  "jobs",
  "files",
  "orders",
  "engagement",
  "compliance",
  "portable",
  "analytics",
  "features",
  "privacy",
] as const;
export type SettingGroup = (typeof SETTING_GROUPS)[number];

/** `public` = safe for unauthenticated presentation; `internal` = administrators only; `secret` = never leaves the server. */
export type SettingSensitivity = "public" | "internal" | "secret";

export const SETTING_KEY_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/;
export const MAX_SETTING_KEY_LENGTH = 96;
const FLAG_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$/;

/**
 * Increment 24 (C1, C2): how a setting takes part in a configuration transfer, beyond `exportable`.
 *  - `connection`: server-specific connection settings (and their secrets and flags). They travel only in the
 *    configuration category `connections`, which is unticked by default, and are imported through the owner hook.
 *  - `environment`: holds this server's origin, a host path or an installation id. Never exported or imported.
 */
export type SettingTransfer = "connection" | "environment";

interface CommonDefinition {
  key: string;
  owner: string;
  group: SettingGroup;
  label: string;
  description: string;
  transfer?: SettingTransfer;
}

export interface ValueSettingDefinition<T> extends CommonDefinition {
  kind: "value";
  schema: z.ZodType<T>;
  default: T;
  sensitivity: "public" | "internal";
  /** Included in configuration export / accepted by import. */
  exportable: boolean;
  /** Optional per-field labels / help for the generated form, keyed by dot path ("" = the value itself). */
  fields?: Readonly<Record<string, SettingFieldText>>;
  /** Extra capability (re-validated in-transaction, with fresh step-up when required) for generic writes. */
  writeCapability?: Capability;
  /** A dedicated admin page owns this setting; the generic settings page links there instead. */
  managedBy?: SettingManagedBy;
  /**
   * Owner-managed: only the owning module may write this setting (through its own guarded flow, e.g. preview,
   * typed confirmation, step-up and CAS). The generic settings write and configuration import refuse it.
   * Requires `managedBy`; implies `exportable: false`.
   */
  ownerWriteOnly?: true;
  /**
   * Increment 24 (C10): owner-only, but transferable. Only the owning module writes it: the generic settings
   * write refuses it (`SETTING_OWNER_MANAGED`), and configuration import writes it only through the owner's import
   * hook, which runs the owner's own capability and checks. Requires `managedBy`; incompatible with
   * `ownerWriteOnly`.
   */
  ownerHook?: true;
}

export interface SettingFieldText {
  label?: string;
  help?: string;
}

export interface SettingManagedBy {
  /** Same-origin console path, e.g. "/admin/mail". */
  href: string;
  label: string;
}

const FIELD_PATH_PATTERN = /^$|^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/;

function assertExtras(
  key: string,
  input: { fields?: Record<string, SettingFieldText>; writeCapability?: Capability; managedBy?: SettingManagedBy; ownerWriteOnly?: true; ownerHook?: true; exportable?: boolean },
): void {
  if (input.ownerWriteOnly !== undefined) {
    if (input.ownerWriteOnly !== true) throw new Error(`invalid ownerWriteOnly for ${key}`);
    if (!input.managedBy) throw new Error(`ownerWriteOnly requires managedBy for ${key}`);
    if (input.exportable === true) throw new Error(`ownerWriteOnly settings cannot be exportable (${key})`);
  }
  if (input.ownerHook !== undefined) {
    if (input.ownerHook !== true) throw new Error(`invalid ownerHook for ${key}`);
    if (!input.managedBy) throw new Error(`ownerHook requires managedBy for ${key}`);
    if (input.ownerWriteOnly) throw new Error(`ownerHook and ownerWriteOnly are exclusive (${key})`);
  }
  // Increment 24 (C10, L9): a setting with an owner page is either owner-only (refused by the generic write) or
  // declares the owner's capability, which the generic write enforces. Never neither.
  if (input.managedBy && !input.ownerWriteOnly && !input.ownerHook && !input.writeCapability) {
    throw new Error(`managedBy setting ${key} must declare ownerWriteOnly, ownerHook or writeCapability`);
  }
  for (const [path, text] of Object.entries(input.fields ?? {})) {
    if (!FIELD_PATH_PATTERN.test(path) || path.length > 200) throw new Error(`invalid field path ${path} for ${key}`);
    if (text.label !== undefined && (text.label.length === 0 || text.label.length > 80)) throw new Error(`invalid field label ${path} for ${key}`);
    if (text.help !== undefined && text.help.length > 400) throw new Error(`field help too long ${path} for ${key}`);
  }
  if (input.writeCapability !== undefined && !(CAPABILITIES as readonly string[]).includes(input.writeCapability)) {
    throw new Error(`unknown write capability for ${key}`);
  }
  if (input.managedBy) {
    const { href, label } = input.managedBy;
    if (!/^\/admin(\/[a-z0-9-]+)+$/.test(href) || href.length > 120) throw new Error(`invalid managedBy href for ${key}`);
    if (label.length === 0 || label.length > 80) throw new Error(`invalid managedBy label for ${key}`);
  }
}

export interface SecretSettingDefinition extends CommonDefinition {
  kind: "secret";
  schema: z.ZodType<string>;
  sensitivity: "secret";
  exportable: boolean;
  writeCapability?: Capability;
  managedBy?: SettingManagedBy;
  /** See `ValueSettingDefinition.ownerWriteOnly`. */
  ownerWriteOnly?: true;
  /** See `ValueSettingDefinition.ownerHook`. */
  ownerHook?: true;
}

export interface FeatureFlagDefinition extends CommonDefinition {
  kind: "flag";
  flag: string;
  schema: z.ZodType<boolean>;
  default: false;
  sensitivity: "internal";
  exportable: boolean;
  /** Exposed (on/off only) through the public `platform.bootstrap` query so the shell can hide navigation. */
  clientVisible: boolean;
  /** Increment 24 (C10, L8): the owner page that switches this flag (with its completeness check). */
  managedBy?: SettingManagedBy;
  /** See `ValueSettingDefinition.ownerHook`: the generic `features.set` refuses it. Requires `managedBy`. */
  ownerHook?: true;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnySettingDefinition = ValueSettingDefinition<any> | SecretSettingDefinition | FeatureFlagDefinition;

const registry = new Map<string, AnySettingDefinition>();

function assertCommon(def: { key: string; owner: string; label: string; description: string; transfer?: string }): void {
  if (def.transfer !== undefined && def.transfer !== "connection" && def.transfer !== "environment") throw new Error(`invalid transfer for ${def.key}`);
  if (!SETTING_KEY_PATTERN.test(def.key) || def.key.length > MAX_SETTING_KEY_LENGTH) {
    throw new Error(`invalid setting key ${def.key}`);
  }
  if (!/^[a-z][a-z0-9_]{1,31}$/.test(def.owner)) throw new Error(`invalid setting owner for ${def.key}`);
  if (def.label.length === 0 || def.label.length > 80) throw new Error(`invalid label for ${def.key}`);
  if (def.description.length > 400) throw new Error(`description too long for ${def.key}`);
}

function register<D extends AnySettingDefinition>(def: D): D {
  const existing = registry.get(def.key);
  if (existing && existing !== def) throw new Error(`duplicate setting key ${def.key}`);
  registry.set(def.key, Object.freeze(def) as AnySettingDefinition);
  return registry.get(def.key) as D;
}

export function defineSetting<T>(input: {
  key: string;
  owner: string;
  group: SettingGroup;
  label: string;
  description: string;
  schema: z.ZodType<T>;
  default: T;
  sensitivity?: "public" | "internal";
  exportable?: boolean;
  fields?: Record<string, SettingFieldText>;
  writeCapability?: Capability;
  managedBy?: SettingManagedBy;
  ownerWriteOnly?: true;
  ownerHook?: true;
  transfer?: SettingTransfer;
}): ValueSettingDefinition<T> {
  assertCommon(input);
  assertExtras(input.key, input);
  if (input.key.startsWith("feature.")) throw new Error("use defineFeatureFlag for feature.* keys");
  const parsedDefault = input.schema.safeParse(input.default);
  if (!parsedDefault.success) throw new Error(`default for ${input.key} does not satisfy its schema`);
  return register<ValueSettingDefinition<T>>({
    kind: "value",
    key: input.key,
    owner: input.owner,
    group: input.group,
    label: input.label,
    description: input.description,
    schema: input.schema,
    default: input.default,
    sensitivity: input.sensitivity ?? "internal",
    exportable: input.ownerWriteOnly ? false : (input.exportable ?? true),
    ...(input.fields ? { fields: Object.freeze({ ...input.fields }) } : {}),
    ...(input.writeCapability ? { writeCapability: input.writeCapability } : {}),
    ...(input.managedBy ? { managedBy: Object.freeze({ ...input.managedBy }) } : {}),
    ...(input.ownerWriteOnly ? { ownerWriteOnly: true as const } : {}),
    ...(input.ownerHook ? { ownerHook: true as const } : {}),
    ...(input.transfer ? { transfer: input.transfer } : {}),
  });
}

const defaultSecretSchema = z.string().min(1).max(8192);

export function defineSecret(input: {
  key: string;
  owner: string;
  group: SettingGroup;
  label: string;
  description: string;
  schema?: z.ZodType<string>;
  exportable?: boolean;
  writeCapability?: Capability;
  managedBy?: SettingManagedBy;
  ownerWriteOnly?: true;
  ownerHook?: true;
  transfer?: SettingTransfer;
}): SecretSettingDefinition {
  assertCommon(input);
  assertExtras(input.key, input);
  if (input.key.startsWith("feature.")) throw new Error("secrets cannot use the feature.* namespace");
  return register<SecretSettingDefinition>({
    kind: "secret",
    key: input.key,
    owner: input.owner,
    group: input.group,
    label: input.label,
    description: input.description,
    schema: input.schema ?? defaultSecretSchema,
    sensitivity: "secret",
    // Secrets are NOT exportable unless the owning module opts in explicitly (and even then only into a
    // passphrase-encrypted export block).
    exportable: input.ownerWriteOnly ? false : (input.exportable ?? false),
    ...(input.writeCapability ? { writeCapability: input.writeCapability } : {}),
    ...(input.managedBy ? { managedBy: Object.freeze({ ...input.managedBy }) } : {}),
    ...(input.ownerWriteOnly ? { ownerWriteOnly: true as const } : {}),
    ...(input.ownerHook ? { ownerHook: true as const } : {}),
    ...(input.transfer ? { transfer: input.transfer } : {}),
  });
}

/** Feature flags ALWAYS default to off. The stored key is `feature.<flag>`. */
export function defineFeatureFlag(input: {
  flag: string;
  owner: string;
  label: string;
  description: string;
  group?: SettingGroup;
  /** Opt in to the public bootstrap (`features.enabled(flag)` on the client). The on/off state becomes public. */
  clientVisible?: boolean;
  managedBy?: SettingManagedBy;
  ownerHook?: true;
  transfer?: "connection";
}): FeatureFlagDefinition {
  if (!FLAG_PATTERN.test(input.flag)) throw new Error(`invalid feature flag ${input.flag}`);
  const key = `feature.${input.flag}`;
  assertCommon({ ...input, key });
  if (input.ownerHook !== undefined && (input.ownerHook !== true || !input.managedBy)) throw new Error(`ownerHook requires managedBy for ${key}`);
  if (input.managedBy) assertExtras(key, { managedBy: input.managedBy, ...(input.ownerHook ? { ownerHook: true as const } : {}) });
  return register<FeatureFlagDefinition>({
    kind: "flag",
    key,
    flag: input.flag,
    owner: input.owner,
    group: input.group ?? "features",
    label: input.label,
    description: input.description,
    schema: z.boolean(),
    default: false,
    sensitivity: "internal",
    exportable: true,
    clientVisible: input.clientVisible ?? false,
    ...(input.managedBy ? { managedBy: Object.freeze({ ...input.managedBy }) } : {}),
    ...(input.ownerHook ? { ownerHook: true as const } : {}),
    ...(input.transfer ? { transfer: input.transfer } : {}),
  });
}

export function getSettingDefinition(key: string): AnySettingDefinition | undefined {
  return registry.get(key);
}

/**
 * Server-side boundary for generic writes (settings page, mail page, consent page, configuration import):
 * refuses settings that only their owning module may write. Owning modules write through
 * `SettingsStore.set` / `writeSetting` inside their own guarded flow and are not affected.
 */
export function assertGenericWriteAllowed(key: string): void {
  const def = registry.get(key);
  if (def && isGenericWriteRefused(def)) {
    const label = def.managedBy?.label ?? "the page that owns it";
    throw new DomainError("FORBIDDEN", "SETTING_OWNER_MANAGED", `Change this in the ${label}.`, def.managedBy ? { href: def.managedBy.href } : undefined);
  }
}

/**
 * Increment 24 (C10, L9): owner-only settings and flags (`ownerWriteOnly`, `ownerHook`). The generic settings
 * write, `setSecret` and `features.set` refuse them; configuration import writes `ownerHook` settings only through
 * the owner's import hook. Every other `managedBy` setting declares a `writeCapability` that the generic write
 * enforces (checked when the registry is built).
 */
export function isGenericWriteRefused(def: AnySettingDefinition | undefined): boolean {
  if (!def) return false;
  if (def.ownerHook) return true;
  return def.kind !== "flag" && def.ownerWriteOnly === true;
}

export function isOwnerWriteOnly(def: AnySettingDefinition | undefined): boolean {
  return !!def && def.kind !== "flag" && def.ownerWriteOnly === true;
}

export function listSettingDefinitions(): AnySettingDefinition[] {
  return [...registry.values()].sort((a, b) => a.key.localeCompare(b.key));
}

export function flagKey(flag: string): string {
  return `feature.${flag}`;
}

/* ------------------------------------------------------------------ typed helpers */

export async function readSetting<T>(settings: SettingsStore, def: ValueSettingDefinition<T>, tx?: Tx): Promise<T> {
  return settings.get(def.key, (raw) => def.schema.parse(raw), def.default, tx);
}

export async function writeSetting<T>(settings: SettingsStore, def: ValueSettingDefinition<T>, value: T, tx?: Tx): Promise<void> {
  await settings.set(def.key, def.schema.parse(value), tx);
}

export async function readSecret(settings: SettingsStore, def: SecretSettingDefinition, tx?: Tx): Promise<string | null> {
  return settings.getSecret(def.key, tx);
}

export async function isSecretConfigured(settings: SettingsStore, def: SecretSettingDefinition, tx?: Tx): Promise<boolean> {
  return (await settings.getSecret(def.key, tx)) !== null;
}

export async function isFlagEnabled(settings: SettingsStore, def: FeatureFlagDefinition, tx?: Tx): Promise<boolean> {
  return settings.isFeatureEnabled(def.flag, tx);
}
