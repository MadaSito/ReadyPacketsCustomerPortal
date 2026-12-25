/**
 * Configuration export / import. Owner: platform maintainer.
 *
 * Format `readypackets.platform-config` v2 (increment 24, contract C1–C10) — strict JSON DATA, never executed.
 *  - The whole payload is encrypted: AES-256-GCM under a key derived by scrypt (N=2^15, r=8, p=1) from a
 *    mandatory passphrase (NFC, then 16..512 UTF-16 code units). The AAD binds the clear header, `cipher`
 *    included. There is no plaintext mode.
 *  - The plaintext carries `{source: {releaseRef}, settings: [{key, value}]}` and nothing else (M2): categories,
 *    labels, skipped and reenter lists are computed by the destination registry.
 *  - Secrets never travel (they are listed in `reenter`); `*Last4` bookkeeping fields are removed (L10);
 *    environment-bound settings are never exported (`skipped`).
 *  - Owner-hook settings (connections, Files, attention alerts) are imported only through their owner's hook
 *    (C10), which checks the owner's own capability and validation in the same transaction.
 *  - Import is two-phase: preview (dry-run diff + digest bound to the plaintext AND the current setting versions)
 *    then apply with that digest, the chosen categories and an exact access-critical confirmation. The apply is
 *    one transaction: any concurrent change, rejection in a chosen category or owner refusal changes nothing.
 *  - v1 documents are accepted only when authenticated by the passphrase HMAC and carrying no secrets block (C6).
 */
import type { ActorGuard } from "./actorGuard.js";
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { promisify } from "node:util";
import { z } from "zod";
import { DomainError, validation } from "../../core/errors.js";
import type { AuditEmitter, Clock, Db, DbOrTx, SessionPrincipal, Tx } from "../../core/types.js";
import type { PlatformSettingsStore } from "./settingsStore.js";
import { SETTING_KEY_PATTERN, assertGenericWriteAllowed, getSettingDefinition, isGenericWriteRefused, listSettingDefinitions, type AnySettingDefinition } from "./settingsRegistry.js";
import { configImportHookFor, isLocalBookkeepingField, stripLocalBookkeeping, type ConfigImportHook } from "./configImportHooks.js";
import {
  CATEGORY_LABELS,
  CONFIG_CATEGORIES,
  CONFIG_NOT_CARRIED,
  categoryOf,
  isAccessCritical,
  isConfigCategory,
  sessionConsequence,
  skipReasonOf,
  type ConfigCategory,
} from "./configTransferPolicy.js";

export const CONFIG_FORMAT = "readypackets.platform-config";
export const CONFIG_FORMAT_VERSION = 2;
export const CONFIG_V2_MAX_PLAINTEXT_BYTES = 176 * 1024;
export const CONFIG_V2_MAX_DOCUMENT_BYTES = 240 * 1024;
/** Router bound for `document` inputs (v1 and v2 alike). */
export const MAX_CONFIG_DOCUMENT_BYTES = CONFIG_V2_MAX_DOCUMENT_BYTES;
export const MIN_PASSPHRASE_LENGTH = 16;
export const MAX_PASSPHRASE_LENGTH = 512;
export const CHANGE_SUMMARY_MAX_CHARS = 2048;
export const MAX_ACCESS_CRITICAL_CONFIRMATIONS = 20;
const SCRYPT = { N: 2 ** 15, r: 8, p: 1 } as const;
const B64URL = /^[A-Za-z0-9_-]+$/;
const KEY = z.string().min(3).max(96);
const RELEASE_REF = z.string().regex(/^[A-Za-z0-9._+-]{1,80}$/);

const kdfSchema = z.strictObject({
  name: z.literal("scrypt"),
  N: z.literal(SCRYPT.N),
  r: z.literal(SCRYPT.r),
  p: z.literal(SCRYPT.p),
  salt: z.string().regex(B64URL).length(22),
});

const v2DocumentSchema = z.strictObject({
  format: z.literal(CONFIG_FORMAT),
  formatVersion: z.literal(2),
  exportedAt: z.iso.datetime(),
  kdf: kdfSchema,
  cipher: z.literal("aes-256-gcm"),
  iv: z.string().regex(B64URL).length(16),
  ciphertext: z.string().regex(B64URL).min(2).max(CONFIG_V2_MAX_DOCUMENT_BYTES),
  tag: z.string().regex(B64URL).length(22),
});

const v2PayloadSchema = z.strictObject({
  source: z.strictObject({ releaseRef: RELEASE_REF }),
  settings: z.array(z.strictObject({ key: KEY, value: z.json() })).max(1000),
});
type V2Payload = z.infer<typeof v2PayloadSchema>;

/** v1 (increments 05..23). Only the authenticated, secret-free variant is still importable (C6). */
const v1DocumentSchema = z.strictObject({
  format: z.literal(CONFIG_FORMAT),
  formatVersion: z.literal(1),
  exportedAt: z.iso.datetime(),
  source: z.strictObject({
    installationId: z.string().regex(/^[a-z0-9][a-z0-9-]{2,62}$/),
    releaseRef: RELEASE_REF,
  }),
  settings: z.array(z.strictObject({ key: KEY, value: z.json() })).max(1000),
  secrets: z.unknown(),
  integrity: z.strictObject({
    alg: z.enum(["hmac-sha256", "sha256"]),
    salt: z.string().regex(B64URL).length(22).nullable(),
    value: z.string().regex(/^[0-9a-f]{64}$/),
  }),
});
export type LegacyV1Body = Omit<z.infer<typeof v1DocumentSchema>, "integrity">;

/** Deterministic JSON (sorted object keys) for AAD / MAC / digest computation. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keylen: number, options: ScryptOptions) => Promise<Buffer>;

/** scrypt is CPU/memory heavy: run it off the event loop with a single slot and a bounded queue. */
export const KDF_CONCURRENCY = 1;
export const KDF_MAX_QUEUE = 4;
let kdfActive = 0;
const kdfWaiters: (() => void)[] = [];

/** One derivation per operation: the first 32 bytes encrypt (v2), the last 32 authenticate (v1). */
export async function deriveConfigKeys(passphrase: string, salt: Buffer): Promise<{ encKey: Buffer; macKey: Buffer }> {
  if (kdfActive >= KDF_CONCURRENCY) {
    if (kdfWaiters.length >= KDF_MAX_QUEUE) {
      throw new DomainError("RATE_LIMITED", "KDF_BUSY", "The server is busy with another configuration transfer. Try again shortly.");
    }
    // The finishing holder hands its slot directly to us (kdfActive unchanged), so no caller can jump in.
    await new Promise<void>((resolve) => kdfWaiters.push(resolve));
  } else {
    kdfActive += 1;
  }
  try {
    const material = await scryptAsync(passphrase.normalize("NFC"), salt, 64, { ...SCRYPT, maxmem: 64 * 1024 * 1024 });
    return { encKey: material.subarray(0, 32), macKey: material.subarray(32, 64) };
  } finally {
    const next = kdfWaiters.shift();
    if (next) next();
    else kdfActive -= 1;
  }
}

/** L3: NFC first, then the length in UTF-16 code units; the same rule at export and import (v1 and v2). */
export function assertPassphrase(passphrase: string | undefined): asserts passphrase is string {
  const length = typeof passphrase === "string" ? passphrase.normalize("NFC").length : 0;
  if (length < MIN_PASSPHRASE_LENGTH || length > MAX_PASSPHRASE_LENGTH) {
    throw validation("WEAK_PASSPHRASE", `The passphrase must be ${MIN_PASSPHRASE_LENGTH} to ${MAX_PASSPHRASE_LENGTH} characters.`);
  }
}

/** HMAC-SHA-256 over the canonical v1 body (the v1 integrity rule). */
export function legacyV1Mac(body: LegacyV1Body, macKey: Buffer): string {
  return createHmac("sha256", macKey).update(canonicalJson(body)).digest("hex");
}

const integrityMismatch = () =>
  validation("INTEGRITY_MISMATCH", "The configuration file failed its integrity check (wrong passphrase or modified file).");
const malformed = () => validation("DOCUMENT_MALFORMED", "The configuration file does not match the expected format.");
const unsupported = () =>
  validation("CONFIG_FORMAT_UNSUPPORTED", "This file was made by an older version or includes secrets. Upgrade the source portal and export again.");
const tooLarge = () => validation("DOCUMENT_TOO_LARGE", "The selected categories are too large for one file. Export fewer categories.");

export interface ConfigTransferDeps {
  db: Db;
  clock: Clock;
  audit: AuditEmitter;
  settings: PlatformSettingsStore;
  releaseRef: string;
  /** Cross-record validation run under the setting's row lock (e.g. slides reference existing images). */
  afterLock?: (key: string, value: unknown, tx: Tx) => Promise<void>;
  /** C7 / M3: live, active accounts that sign in with an e-mail code only, read in the caller's snapshot. */
  emailCodeAccounts?: (tx: DbOrTx) => Promise<number>;
}

export type ChangeKind = "add" | "modify" | "unchanged";
export type RejectReason = "NOT_EXPORTABLE" | "INVALID_VALUE" | "DUPLICATE" | "ENVIRONMENT" | "SECRET" | "OWNER_MANAGED" | "INCOMPLETE_CONNECTION";
export type SkippedReason = "ENVIRONMENT" | "SECRET" | "OWNER_MANAGED" | "NOT_EXPORTABLE" | "UNKNOWN_SETTING" | "OWNER_CAPABILITY_REQUIRED";

export interface ImportChange {
  key: string;
  label: string;
  category: ConfigCategory;
  change: ChangeKind;
  from: string | null;
  to: string;
  truncated: boolean;
  accessCritical: boolean;
  /** Server text for access-critical and connection changes; null otherwise. */
  consequence: string | null;
}
export interface ImportRejection {
  key: string;
  reason: RejectReason;
}
export interface ImportSkipped {
  key: string;
  label: string | null;
  reason: SkippedReason;
  /** Only with OWNER_CAPABILITY_REQUIRED. */
  capability?: string;
}
export interface ImportPreview {
  digest: string;
  formatVersion: 1 | 2;
  exportedAt: string;
  sourceRelease: string;
  categories: { key: ConfigCategory; label: string; defaultSelected: boolean; changes: number }[];
  changes: ImportChange[];
  rejected: ImportRejection[];
  skipped: ImportSkipped[];
  accessCritical: { emailCodeAccounts: number };
  reenter: { key: string; label: string }[];
  counts: { add: number; modify: number; unchanged: number; rejected: number };
}
export interface CategoryCatalogue {
  categories: { key: ConfigCategory; label: string; defaultSelected: boolean; settingCount: number }[];
  reenter: { key: string; label: string }[];
  notCarried: string[];
}
export interface ExportResult {
  document: string;
  fileName: string;
  formatVersion: 2;
  counts: { settings: number; skipped: number; reenter: number };
  categories: ConfigCategory[];
}
export interface ApplyOptions {
  passphrase: string;
  expectedDigest: string;
  categories: readonly string[];
  confirmAccessCritical: readonly string[];
}

const orderOf = (category: ConfigCategory) => CONFIG_CATEGORIES.indexOf(category);
const byCategory = (a: ConfigCategory, b: ConfigCategory) => orderOf(a) - orderOf(b);
const byKey = <T extends { key: string }>(a: T, b: T) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
const defaultSelected = (category: ConfigCategory) => category !== "connections";
const categoryList = (categories: Iterable<ConfigCategory>) => [...new Set(categories)].sort(byCategory);
/** The SIEM token list is strictly ascending (audit/envelope.ts isValidSortedTokenList). */
const auditCategories = (categories: readonly ConfigCategory[]): Record<string, string> =>
  (categories.length > 0 ? { categories: [...new Set(categories)].sort().join(",") } : {});

function summary(value: unknown): { text: string; truncated: boolean } {
  const text = canonicalJson(stripLocalBookkeeping(value));
  if (text.length <= CHANGE_SUMMARY_MAX_CHARS) return { text, truncated: false };
  return { text: text.slice(0, CHANGE_SUMMARY_MAX_CHARS), truncated: true };
}

/**
 * L10: the file's bookkeeping fields (`*Last4`, `credentialVersion`) are ignored; the destination keeps its own
 * (top level of an object value). The owner hook clears `*Last4` when it clears the secret.
 */
function withLocalBookkeeping(incoming: unknown, current: unknown): unknown {
  const stripped = stripLocalBookkeeping(incoming);
  if (stripped === null || typeof stripped !== "object" || Array.isArray(stripped)) return stripped;
  const local = current !== null && typeof current === "object" && !Array.isArray(current) ? (current as Record<string, unknown>) : {};
  const kept = Object.fromEntries(Object.entries(local).filter(([key]) => isLocalBookkeepingField(key)));
  return { ...(stripped as Record<string, unknown>), ...kept };
}

const sameValue = (a: unknown, b: unknown) => canonicalJson(stripLocalBookkeeping(a)) === canonicalJson(stripLocalBookkeeping(b));

function assertCategories(categories: readonly string[]): ConfigCategory[] {
  if (categories.length === 0 || new Set(categories).size !== categories.length || !categories.every(isConfigCategory)) {
    throw validation("CONFIG_CATEGORY_INVALID", "Choose one or more of the listed categories.");
  }
  return categoryList(categories as ConfigCategory[]);
}

function exportFileName(now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `readypackets-configuration-${stamp}.json`;
}

const transferable = (def: AnySettingDefinition) => skipReasonOf(def) === null;

interface Decoded {
  formatVersion: 1 | 2;
  exportedAt: string;
  sourceRelease: string;
  /** Integrity-protected bytes the preview digest is bound to. */
  plaintextDigest: string;
  settings: { key: string; value: unknown }[];
}

interface HookGroup {
  hook: ConfigImportHook;
  category: ConfigCategory;
  incoming: Map<string, unknown>;
  /** Result of `hook.prepare`, computed before any transaction (N13). */
  prepared: unknown;
}

interface Plan {
  preview: ImportPreview;
  values: { key: string; value: unknown; version: number; category: ConfigCategory }[];
  hookGroups: HookGroup[];
  /** Category of each rejection. */
  rejectedCategories: ConfigCategory[];
  versions: Record<string, number>;
}

export function createConfigTransfer(deps: ConfigTransferDeps) {
  const { settings, audit, clock, db } = deps;

  async function categories(): Promise<CategoryCatalogue> {
    const counts = new Map<ConfigCategory, number>();
    const reenter: { key: string; label: string }[] = [];
    for (const def of listSettingDefinitions()) {
      if (transferable(def)) counts.set(categoryOf(def), (counts.get(categoryOf(def)) ?? 0) + 1);
      else if (skipReasonOf(def) === "SECRET") reenter.push({ key: def.key, label: def.label });
    }
    const keys = categoryList(counts.keys());
    return {
      categories: keys.map((key) => ({ key, label: CATEGORY_LABELS[key], defaultSelected: defaultSelected(key), settingCount: counts.get(key) ?? 0 })),
      reenter: reenter.filter((item) => counts.has(categoryOf(getSettingDefinition(item.key)!))).sort(byKey),
      notCarried: [...CONFIG_NOT_CARRIED],
    };
  }

  async function exportDocument(options: { categories: readonly string[]; passphrase: string }, guard: ActorGuard): Promise<ExportResult> {
    assertPassphrase(options.passphrase);
    const selected = assertCategories(options.categories);
    const chosen = new Set<ConfigCategory>(selected);
    // Re-validate the actor before reading (short transaction; never held across the KDF).
    await db.transaction(guard);
    const entries: V2Payload["settings"] = [];
    let skipped = 0;
    let reenter = 0;
    for (const def of listSettingDefinitions()) {
      const reason = skipReasonOf(def);
      if (reason === "ENVIRONMENT") {
        skipped += 1;
        continue;
      }
      if (!chosen.has(categoryOf(def))) continue;
      if (reason === "SECRET") {
        skipped += 1;
        if ((await settings.describeOne(def.key)).configured) reenter += 1;
        continue;
      }
      if (reason) {
        skipped += 1;
        continue;
      }
      const value = await settings.storedValue(def.key);
      if (value !== undefined) entries.push({ key: def.key, value: stripLocalBookkeeping(value) as z.core.util.JSONType });
    }
    const payload: V2Payload = { source: { releaseRef: deps.releaseRef }, settings: entries };
    const plaintext = Buffer.from(canonicalJson(payload), "utf8");
    if (plaintext.byteLength > CONFIG_V2_MAX_PLAINTEXT_BYTES) throw tooLarge();
    const salt = randomBytes(16);
    const keys = await deriveConfigKeys(options.passphrase, salt);
    keys.macKey.fill(0);
    const now = clock.now();
    const header = {
      format: CONFIG_FORMAT,
      formatVersion: CONFIG_FORMAT_VERSION,
      exportedAt: now.toISOString(),
      kdf: { name: "scrypt" as const, N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: salt.toString("base64url") },
      cipher: "aes-256-gcm" as const,
    };
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", keys.encKey, iv);
    cipher.setAAD(Buffer.from(canonicalJson(header)));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    keys.encKey.fill(0);
    plaintext.fill(0);
    const document = JSON.stringify({
      ...header,
      iv: iv.toString("base64url"),
      ciphertext: ciphertext.toString("base64url"),
      tag: cipher.getAuthTag().toString("base64url"),
    });
    if (Buffer.byteLength(document, "utf8") > CONFIG_V2_MAX_DOCUMENT_BYTES) throw tooLarge();
    const counts = { settings: entries.length, skipped, reenter };
    // Re-validate again immediately before the durable audit and the response.
    await db.transaction(async (tx: Tx) => {
      await guard(tx);
      await audit.record(
        {
          category: "admin",
          eventName: "platform.config.exported",
          action: "export",
          outcome: "completed",
          resource: { type: "platform_config" },
          safeCounts: counts,
          attributes: { format_version: "2", ...auditCategories(selected) },
        },
        tx,
      );
    });
    return { document, fileName: exportFileName(now), formatVersion: 2, counts, categories: selected };
  }

  async function decode(raw: string, passphrase: string): Promise<Decoded> {
    // C4: the byte length is checked BEFORE JSON.parse.
    if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > CONFIG_V2_MAX_DOCUMENT_BYTES) {
      throw validation("DOCUMENT_TOO_LARGE", "The configuration file is too large.");
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw validation("DOCUMENT_MALFORMED", "The configuration file is not valid JSON.");
    }
    if (json === null || typeof json !== "object" || Array.isArray(json)) throw malformed();
    const head = json as { format?: unknown; formatVersion?: unknown };
    if (head.format !== CONFIG_FORMAT) throw head.format === undefined ? malformed() : unsupported();
    if (head.formatVersion === 1) return decodeV1(json, passphrase);
    if (head.formatVersion !== 2) throw unsupported();
    const parsed = v2DocumentSchema.safeParse(json);
    if (!parsed.success) throw malformed();
    const doc = parsed.data;
    assertPassphrase(passphrase);
    const keys = await deriveConfigKeys(passphrase, Buffer.from(doc.kdf.salt, "base64url"));
    keys.macKey.fill(0);
    let plaintext: Buffer;
    try {
      const decipher = createDecipheriv("aes-256-gcm", keys.encKey, Buffer.from(doc.iv, "base64url"));
      decipher.setAAD(Buffer.from(canonicalJson({ format: doc.format, formatVersion: doc.formatVersion, exportedAt: doc.exportedAt, kdf: doc.kdf, cipher: doc.cipher })));
      decipher.setAuthTag(Buffer.from(doc.tag, "base64url"));
      plaintext = Buffer.concat([decipher.update(Buffer.from(doc.ciphertext, "base64url")), decipher.final()]);
    } catch {
      throw integrityMismatch();
    } finally {
      keys.encKey.fill(0);
    }
    if (plaintext.byteLength > CONFIG_V2_MAX_PLAINTEXT_BYTES) throw malformed();
    let payload: V2Payload;
    try {
      payload = v2PayloadSchema.parse(JSON.parse(plaintext.toString("utf8")));
    } catch {
      throw malformed();
    }
    const plaintextDigest = createHash("sha256").update(plaintext).digest("hex");
    plaintext.fill(0);
    return { formatVersion: 2, exportedAt: doc.exportedAt, sourceRelease: payload.source.releaseRef, plaintextDigest, settings: payload.settings };
  }

  async function decodeV1(json: unknown, passphrase: string): Promise<Decoded> {
    const parsed = v1DocumentSchema.safeParse(json);
    if (!parsed.success) throw malformed();
    const doc = parsed.data;
    // C6 (Q5): only the HMAC-authenticated, secret-free variant.
    if (doc.integrity.alg !== "hmac-sha256" || doc.secrets !== null || !doc.integrity.salt) throw unsupported();
    assertPassphrase(passphrase);
    const { integrity, ...body } = doc;
    const keys = await deriveConfigKeys(passphrase, Buffer.from(integrity.salt as string, "base64url"));
    keys.encKey.fill(0);
    const expected = Buffer.from(legacyV1Mac(body, keys.macKey), "hex");
    keys.macKey.fill(0);
    if (!timingSafeEqual(expected, Buffer.from(integrity.value, "hex"))) throw integrityMismatch();
    return { formatVersion: 1, exportedAt: doc.exportedAt, sourceRelease: doc.source.releaseRef, plaintextDigest: integrity.value, settings: doc.settings };
  }

  /** Runs the write path's cross-record validator without writing (C5). */
  async function dryRun(key: string, value: unknown): Promise<boolean> {
    const check = deps.afterLock;
    if (!check) return true;
    let ok = true;
    await db.transaction(async (tx: Tx) => {
      try {
        await check(key, value, tx);
      } catch (error) {
        if (!(error instanceof DomainError)) throw error;
        ok = false;
      }
    });
    return ok;
  }

  /**
   * `only`: the apply's chosen categories. Owner hooks outside them are neither prepared (no DNS work for a category
   * the administrator did not choose) nor previewed; their watch versions still bind the digest.
   */
  async function plan(raw: string, passphrase: string, actor: SessionPrincipal, only?: ReadonlySet<ConfigCategory>): Promise<Plan> {
    const decoded = await decode(raw, passphrase);
    const changes: ImportChange[] = [];
    const rejected: ImportRejection[] = [];
    const rejectedCategories: ConfigCategory[] = [];
    const skipped: ImportSkipped[] = [];
    const values: Plan["values"] = [];
    const groups = new Map<string, HookGroup>();
    const seen = new Set<string>();
    const versions: Record<string, number> = {};
    const reject = (key: string, reason: RejectReason, category: ConfigCategory) => {
      rejected.push({ key, reason });
      rejectedCategories.push(category);
    };
    for (const entry of decoded.settings) {
      const def = getSettingDefinition(entry.key);
      if (!def) {
        // M2: never applied, never blocks. Only a well-formed key is echoed back (to the administrator only).
        const key = SETTING_KEY_PATTERN.test(entry.key) && !seen.has(entry.key) ? entry.key : "(invalid key)";
        seen.add(entry.key);
        skipped.push({ key, label: null, reason: "UNKNOWN_SETTING" });
        continue;
      }
      const category = categoryOf(def);
      if (seen.has(entry.key)) {
        reject(entry.key, "DUPLICATE", category);
        continue;
      }
      seen.add(entry.key);
      const reason = skipReasonOf(def);
      if (reason === "ENVIRONMENT") {
        // v1 files carried these; the destination always keeps its own value, so they are skipped, not refused.
        skipped.push({ key: def.key, label: def.label, reason });
        continue;
      }
      if (reason) {
        reject(entry.key, reason, category);
        continue;
      }
      let hook: ConfigImportHook | undefined;
      if (def.ownerHook) {
        hook = configImportHookFor(def.key);
        if (!hook) {
          // No owner hook in this runtime: never written, never blocks (L11).
          skipped.push({ key: def.key, label: def.label, reason: "OWNER_MANAGED" });
          continue;
        }
        if (!hook.hasCapability(actor.role)) {
          skipped.push({ key: def.key, label: def.label, reason: "OWNER_CAPABILITY_REQUIRED", capability: hook.capability });
          continue;
        }
      } else if (isGenericWriteRefused(def)) {
        reject(entry.key, "OWNER_MANAGED", category);
        continue;
      }
      const current = await settings.storedValue(def.key);
      const parsed = def.schema.safeParse(def.kind === "flag" ? entry.value : withLocalBookkeeping(entry.value, current));
      if (!parsed.success) {
        reject(entry.key, "INVALID_VALUE", category);
        continue;
      }
      if (!hook && deps.afterLock && !(await dryRun(def.key, parsed.data))) {
        reject(entry.key, "INVALID_VALUE", category);
        continue;
      }
      versions[def.key] = (await settings.describeOne(def.key)).version;
      const same = current !== undefined && sameValue(current, parsed.data);
      const from = current === undefined ? null : summary(current);
      const to = summary(parsed.data);
      changes.push({
        key: def.key,
        label: def.label,
        category,
        change: same ? "unchanged" : current === undefined ? "add" : "modify",
        from: from?.text ?? null,
        to: to.text,
        truncated: (from?.truncated ?? false) || to.truncated,
        accessCritical: isAccessCritical(def),
        consequence: null,
      });
      if (same) continue;
      if (hook) {
        const group = groups.get(hook.id) ?? { hook, category, incoming: new Map<string, unknown>(), prepared: undefined as unknown };
        group.incoming.set(def.key, parsed.data);
        groups.set(hook.id, group);
      } else {
        values.push({ key: def.key, value: parsed.data, version: versions[def.key]!, category });
      }
    }

    // Owner hooks (C10.2) and the e-mail-code count (C7, N8) read in one snapshot.
    const hookGroups = [...groups.values()].sort((a, b) => (a.hook.id < b.hook.id ? -1 : 1));
    const hookReenter = new Set<string>();
    const consequences = new Map<string, string>();
    // N13: DNS and egress checks run here, outside every transaction; the hooks re-check the result by value.
    const included = (group: HookGroup) => !only || only.has(group.category);
    for (const group of hookGroups) {
      if (included(group) && group.hook.prepare) group.prepared = await group.hook.prepare(actor, group.incoming);
    }
    const emailCodeAccounts = await db.transaction(async (tx: Tx) => {
      const count = deps.emailCodeAccounts ? await deps.emailCodeAccounts(tx) : 0;
      for (const group of hookGroups) {
        for (const key of group.hook.watch) versions[key] ??= (await settings.describeOne(key)).version;
        if (!included(group)) continue;
        const result = await group.hook.preview(tx, actor, group.incoming, { emailCodeAccounts: count, prepared: group.prepared });
        for (const item of result.rejected) reject(item.key, item.reason, group.category);
        for (const [key, text] of Object.entries(result.consequences)) consequences.set(key, text);
        for (const key of result.reenter) hookReenter.add(key);
      }
      return count;
    }, { isolationLevel: "repeatable read", accessMode: "read only" });
    for (const change of changes) {
      if (change.change === "unchanged") continue;
      change.consequence = consequences.get(change.key) ?? (change.accessCritical ? sessionConsequence(change.key) : null);
    }

    // Secrets of the categories with changes must be re-entered on this server; they never travel.
    const fileCategories = new Set(changes.map((c) => c.category));
    const reenterKeys = new Set(hookReenter);
    for (const def of listSettingDefinitions()) {
      if (skipReasonOf(def) === "SECRET" && fileCategories.has(categoryOf(def))) reenterKeys.add(def.key);
    }
    const reenter = [...reenterKeys]
      .map((key) => ({ key, label: getSettingDefinition(key)?.label ?? key }))
      .sort(byKey);
    for (const item of reenter) skipped.push({ ...item, reason: "SECRET" });
    const digest = createHash("sha256")
      .update(canonicalJson({ plaintext: decoded.plaintextDigest, formatVersion: decoded.formatVersion, versions }))
      .digest("hex");
    const count = (c: ChangeKind) => changes.filter((x) => x.change === c).length;
    const categoriesInFile = categoryList([...fileCategories, ...rejectedCategories]);
    return {
      preview: {
        digest,
        formatVersion: decoded.formatVersion,
        exportedAt: decoded.exportedAt,
        sourceRelease: decoded.sourceRelease,
        categories: categoriesInFile.map((key) => ({
          key,
          label: CATEGORY_LABELS[key],
          defaultSelected: defaultSelected(key),
          changes: changes.filter((c) => c.category === key && c.change !== "unchanged").length,
        })),
        changes,
        rejected,
        skipped,
        accessCritical: { emailCodeAccounts },
        reenter,
        counts: { add: count("add"), modify: count("modify"), unchanged: count("unchanged"), rejected: rejected.length },
      },
      values,
      hookGroups,
      rejectedCategories,
      versions,
    };
  }

  const integrityAttr = (formatVersion: 1 | 2): Record<string, string> => (formatVersion === 1 ? { integrity: "authenticated" } : {});

  async function preview(raw: string, passphrase: string, actor: SessionPrincipal): Promise<ImportPreview> {
    try {
      const result = await plan(raw, passphrase, actor);
      const p = result.preview;
      await audit.record({
        category: "admin",
        eventName: "platform.config.import.previewed",
        action: "import",
        outcome: "completed",
        resource: { type: "platform_config" },
        safeCounts: { ...p.counts, skipped: p.skipped.length, access_critical: p.changes.filter((c) => c.accessCritical && c.change !== "unchanged").length },
        attributes: { format_version: String(p.formatVersion), ...auditCategories(p.categories.map((c) => c.key)), ...integrityAttr(p.formatVersion) },
      });
      return p;
    } catch (error) {
      await recordRefusal(error);
      throw error;
    }
  }

  async function recordRefusal(error: unknown): Promise<void> {
    if (!(error instanceof DomainError) || error.code === "AUDIT_UNAVAILABLE") return;
    await audit.record({
      category: "admin",
      eventName: "platform.config.import.refused",
      action: "import",
      outcome: "refused",
      severity: "WARN",
      reasonCode: error.reasonCode,
      resource: { type: "platform_config" },
    });
  }

  /**
   * `guardFor(keys)` re-validates the actor with platform.settings.manage plus every `writeCapability` of the keys
   * written generically (each with its own step-up rule). Owner hooks check their own capability themselves.
   */
  async function apply(raw: string, options: ApplyOptions, actor: SessionPrincipal, guardFor: (keys: readonly string[]) => ActorGuard): Promise<{ applied: number; categories: ConfigCategory[] }> {
    try {
      const selected = assertCategories(options.categories);
      if (options.confirmAccessCritical.length > MAX_ACCESS_CRITICAL_CONFIRMATIONS) {
        throw validation("CONFIG_ACCESS_CRITICAL_UNCONFIRMED", "Confirm each sign-in and session change separately before importing.");
      }
      const result = await plan(raw, options.passphrase, actor, new Set<ConfigCategory>(selected));
      if (result.preview.digest !== options.expectedDigest) {
        throw new DomainError("CONFLICT", "PREVIEW_STALE", "Settings changed since the preview. Preview the import again.");
      }
      const inFile = new Set(result.preview.categories.map((c) => c.key));
      if (!selected.every((c) => inFile.has(c))) throw validation("CONFIG_CATEGORY_INVALID", "Choose one or more of the categories in this file.");
      const chosen = new Set<ConfigCategory>(selected);
      if (result.rejectedCategories.some((c) => chosen.has(c))) {
        throw validation("IMPORT_HAS_REJECTIONS", "The selected categories contain settings that cannot be imported. Nothing was changed.");
      }
      const values = result.values.filter((v) => chosen.has(v.category)).sort(byKey);
      const hookGroups = result.hookGroups.filter((g) => chosen.has(g.category));
      const critical = result.preview.changes
        .filter((c) => chosen.has(c.category) && c.accessCritical && c.change !== "unchanged")
        .map((c) => c.key)
        .sort();
      const confirmed = [...new Set(options.confirmAccessCritical)].sort();
      if (canonicalJson(critical) !== canonicalJson(confirmed)) {
        throw validation("CONFIG_ACCESS_CRITICAL_UNCONFIRMED", "Confirm each sign-in and session change separately before importing.");
      }
      const watched = [...new Set(hookGroups.flatMap((g) => g.hook.watch))].sort();
      const guard = guardFor(values.map((v) => v.key));
      // Deterministic lock order: actor (users → sessions) first, then settings rows by key.
      await db.transaction(async (tx: Tx) => {
        await guard(tx);
        const locked = await settings.lockVersionsInTx(watched, tx);
        if (watched.some((key) => locked[key] !== result.versions[key])) {
          throw new DomainError("CONFLICT", "PREVIEW_STALE", "Settings changed since the preview. Preview the import again.");
        }
        for (const item of values) {
          const check = deps.afterLock;
          assertGenericWriteAllowed(item.key);
          await settings.update(item.key, item.value, { expectedVersion: item.version, tx, ...(check ? { afterLock: (t: Tx) => check(item.key, item.value, t) } : {}) });
        }
        for (const group of hookGroups) await group.hook.apply(tx, actor, group.incoming, group.prepared);
        await audit.record(
          {
            category: "admin",
            eventName: "platform.config.imported",
            action: "import",
            outcome: "completed",
            severity: "WARN",
            resource: { type: "platform_config" },
            safeCounts: { settings: values.length + hookGroups.reduce((n, g) => n + g.incoming.size, 0), access_critical: critical.length },
            attributes: {
              format_version: String(result.preview.formatVersion),
              ...auditCategories(selected),
              access_critical_confirmed: critical.length > 0,
              ...integrityAttr(result.preview.formatVersion),
            },
          },
          tx,
        );
      });
      settings.invalidate();
      return { applied: values.length + hookGroups.reduce((n, g) => n + g.incoming.size, 0), categories: selected };
    } catch (error) {
      settings.invalidate();
      await recordRefusal(error).catch(() => undefined);
      throw error;
    }
  }

  return { categories, exportDocument, preview, apply };
}
export type ConfigTransfer = ReturnType<typeof createConfigTransfer>;
