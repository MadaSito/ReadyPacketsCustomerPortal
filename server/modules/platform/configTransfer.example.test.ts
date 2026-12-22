/**
 * Configuration transfer v2 (increment 24, contract C1–C10, F3). Synthetic data only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import superjson from "superjson";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { ROLE_CAPABILITIES, type Capability } from "../../../shared/capabilities.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { createTestDeps, fakePrincipal, silentLogger, type TestHarness } from "../../../tests/helpers/fakes.js";
import { DomainError, forbidden } from "../../core/errors.js";
import type { SessionPrincipal } from "../../core/types.js";
import { SESSION_IDLE_MINUTES } from "../identity/settings.js";
import "../jobs/mailSettings.js";
import { createIntegrationConfigImportHooks } from "../integrations/configImportHooks.js";
import type { EgressPolicy } from "../integrations/egress.js";
import type { GraphTokenCache } from "../integrations/graph/tokenCache.js";
import type { ProviderChecksStore } from "../integrations/providerChecks.js";
import {
  DEFAULT_SMTP_CONFIG,
  DEFAULT_GRAPH_CONFIG,
  DEFAULT_STRIPE_CONFIG,
  INTEGRATIONS_GRAPH_CONFIG,
  INTEGRATIONS_SMTP_CONFIG,
  INTEGRATIONS_SMTP_FLAG,
  INTEGRATIONS_SMTP_PASSWORD,
  INTEGRATIONS_STRIPE_CONFIG,
  INTEGRATIONS_STRIPE_FLAG,
  INTEGRATIONS_POSTHOG_ALLOWED_ORIGINS,
} from "../integrations/settings.js";
import { clearConfigImportHooks, configImportHookFor, registerConfigImportHook } from "./configImportHooks.js";
import {
  CONFIG_FORMAT,
  CONFIG_V2_MAX_DOCUMENT_BYTES,
  MAX_ACCESS_CRITICAL_CONFIRMATIONS,
  createConfigTransfer,
  type ConfigTransfer,
  type LegacyV1Body,
} from "./configTransfer.js";
import {
  checksumLegacyV1DocumentForTests,
  decryptConfigDocumentForTests,
  encryptConfigPlaintextForTests,
  signLegacyV1DocumentForTests,
} from "./configTransfer.testSupport.js";
import { CONFIG_CATEGORIES, emailCodeSentence, sessionConsequence } from "./configTransferPolicy.js";
import { platformSettings } from "./schema.js";
import { defineSecret, defineSetting, flagKey, readSetting } from "./settingsRegistry.js";
import { createSettingsStore, type PlatformSettingsStore } from "./settingsStore.js";

const COLOR = defineSetting({
  key: "general.test_transfer_color", owner: "platform", group: "general", label: "Color", description: "Synthetic.",
  schema: z.enum(["red", "green", "blue"]), default: "red",
});
const NOTE = defineSetting({
  key: "mail.test_transfer_note", owner: "platform", group: "mail", label: "Mail note", description: "Synthetic.",
  schema: z.string().max(40), default: "",
});
const LOCAL = defineSetting({
  key: "general.test_transfer_local", owner: "platform", group: "general", label: "Local only", description: "Synthetic, not exportable.",
  schema: z.number().int(), default: 1, exportable: false,
});
const OWNED = defineSetting({
  key: "general.test_transfer_owned", owner: "platform", group: "general", label: "Owner-managed", description: "Synthetic.",
  schema: z.number().int(), default: 30, managedBy: { href: "/admin/trash", label: "Trash centre" }, ownerWriteOnly: true,
});
const API_KEY = defineSecret({ key: "general.test_transfer_key", owner: "platform", group: "general", label: "Key", description: "Synthetic.", exportable: true });

const PASS = "correct horse battery staple";
const SECRET_VALUE = "synthetic-transfer-secret-zeus";
const SMTP_PASSWORD = "synthetic-smtp-password-ab12";
const SMTP_FLAG = flagKey(INTEGRATIONS_SMTP_FLAG.flag);
const STRIPE_FLAG = flagKey(INTEGRATIONS_STRIPE_FLAG.flag);
const allow = async () => undefined;
const ALL = [...CONFIG_CATEGORIES];
const DEFAULTS = ALL.filter((c) => c !== "connections");

let t: TestDb;
let h: TestHarness;
let store: PlatformSettingsStore;
let transfer: ConfigTransfer;
let actor: SessionPrincipal;
let cleared: string[];
let egressBlocked: Set<string>;
/** Each egress check records whether the SMTP config row was free to lock from another connection (N13). */
let egressProbe: { lockFree: boolean }[] | null = null;

beforeAll(async () => {
  t = await createTestDb({ schema: { platformSettings } });
});
afterAll(() => t.cleanup());
beforeEach(async () => {
  // Each test starts with no owner hooks; the connection-hook block registers its own (order independent).
  clearConfigImportHooks();
  await t.db.delete(platformSettings);
  h = createTestDeps({ db: t.db });
  store = createSettingsStore({ db: t.db, clock: h.clock, logger: silentLogger, crypto: h.deps.crypto, audit: h.audit });
  h.deps.settings = store;
  (h.services as unknown as Record<string, unknown>).identity = {
    sessions: { assertCurrent: async (p: SessionPrincipal) => ({ pendingSteps: [], role: p.role, stepUpAt: p.stepUpAt, mfaVerifiedAt: p.mfaVerifiedAt }) },
  };
  transfer = createConfigTransfer({ db: t.db, clock: h.clock, audit: h.audit, settings: store, releaseRef: "test", emailCodeAccounts: async () => 3 });
  actor = fakePrincipal({ role: "admin", stepUpAt: h.clock.now() });
  await store.update(COLOR.key, "green");
  await store.update(NOTE.key, "hello");
  await store.update(LOCAL.key, 5);
  await store.update(OWNED.key, 45);
  await store.updateSecret(API_KEY.key, SECRET_VALUE);
  h.audit.clear();
});

async function reasonOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(DomainError);
  return (error as DomainError).reasonCode;
}

const exportAll = (categories: string[] = DEFAULTS) => transfer.exportDocument({ categories, passphrase: PASS }, allow);
const applyWith = (document: string, digest: string, categories: string[], confirm: string[] = [], who = actor) =>
  transfer.apply(document, { passphrase: PASS, expectedDigest: digest, categories, confirmAccessCritical: confirm }, who, () => allow);

async function withoutAdminCapabilities(capabilities: Capability[], run: () => Promise<void>) {
  const grants = ROLE_CAPABILITIES.admin as Set<Capability>;
  for (const c of capabilities) grants.delete(c);
  try {
    await run();
  } finally {
    for (const c of capabilities) grants.add(c);
  }
}

describe("config v2 format", () => {
  it("round-trips each category on its own; other categories are untouched", async () => {
    for (const [category, def, from, to] of [["general", COLOR, "green", "blue"], ["mail", NOTE, "hello", "changed"]] as const) {
      const { document, categories, counts } = await exportAll([category]);
      expect(categories).toEqual([category]);
      expect(counts.settings).toBe(1);
      await store.update(def.key, to as never);
      const preview = await transfer.preview(document, PASS, actor);
      expect(preview.formatVersion).toBe(2);
      expect(preview.changes.every((c) => c.category === category)).toBe(true);
      expect(preview.changes).toEqual([expect.objectContaining({ key: def.key, change: "modify", from: JSON.stringify(to), to: JSON.stringify(from) })]);
      await applyWith(document, preview.digest, [category]);
      expect(await readSetting(store, def as never)).toBe(from);
    }
    expect(h.audit.named("platform.config.imported")).toHaveLength(2);
    expect(h.audit.named("platform.config.exported")[0]).toMatchObject({ attributes: { format_version: "2", categories: "general" } });
  });

  it("requires a 16..512 passphrase (NFC first) at export and import", async () => {
    expect(await reasonOf(transfer.exportDocument({ categories: ["general"], passphrase: "short" }, allow))).toBe("WEAK_PASSPHRASE");
    expect(await reasonOf(transfer.exportDocument({ categories: ["general"], passphrase: "x".repeat(513) }, allow))).toBe("WEAK_PASSPHRASE");
    // 16 decomposed characters (e + combining acute) normalise to 8 code units: too short.
    expect(await reasonOf(transfer.exportDocument({ categories: ["general"], passphrase: "e\u0301".repeat(8) }, allow))).toBe("WEAK_PASSPHRASE");
    const { document } = await exportAll(["general"]);
    expect(await reasonOf(transfer.preview(document, "short", actor))).toBe("WEAK_PASSPHRASE");
    expect(await reasonOf(transfer.exportDocument({ categories: [], passphrase: PASS }, allow))).toBe("CONFIG_CATEGORY_INVALID");
    expect(await reasonOf(transfer.exportDocument({ categories: ["general", "general"], passphrase: PASS }, allow))).toBe("CONFIG_CATEGORY_INVALID");
  });

  it("refuses a wrong passphrase, a flipped byte and a modified header with INTEGRITY_MISMATCH", async () => {
    const { document } = await exportAll(["general"]);
    expect(await reasonOf(transfer.preview(document, "the wrong passphrase!!", actor))).toBe("INTEGRITY_MISMATCH");
    const doc = JSON.parse(document) as Record<string, string>;
    const bytes = Buffer.from(doc.ciphertext!, "base64url");
    bytes[0] = bytes[0]! ^ 1;
    expect(await reasonOf(transfer.preview(JSON.stringify({ ...doc, ciphertext: bytes.toString("base64url") }), PASS, actor))).toBe("INTEGRITY_MISMATCH");
    // The clear header is bound by the AAD.
    expect(await reasonOf(transfer.preview(JSON.stringify({ ...doc, exportedAt: "2020-01-01T00:00:00.000Z" }), PASS, actor))).toBe("INTEGRITY_MISMATCH");
    expect(h.audit.named("platform.config.import.refused").length).toBeGreaterThanOrEqual(3);
  });

  it("has a strict outer schema and binds the cipher name in the AAD", async () => {
    const { document } = await exportAll(["general"]);
    const doc = JSON.parse(document) as Record<string, unknown>;
    expect(Object.keys(doc).sort()).toEqual(["cipher", "ciphertext", "exportedAt", "format", "formatVersion", "iv", "kdf", "tag"]);
    expect(await reasonOf(transfer.preview(JSON.stringify({ ...doc, extra: 1 }), PASS, actor))).toBe("DOCUMENT_MALFORMED");
    expect(await reasonOf(transfer.preview(JSON.stringify({ ...doc, cipher: "aes-128-gcm" }), PASS, actor))).toBe("DOCUMENT_MALFORMED");
    expect(await reasonOf(transfer.preview(JSON.stringify({ ...doc, formatVersion: 3 }), PASS, actor))).toBe("CONFIG_FORMAT_UNSUPPORTED");
    expect(await reasonOf(transfer.preview("{not json", PASS, actor))).toBe("DOCUMENT_MALFORMED");
    expect(await reasonOf(transfer.preview("x".repeat(CONFIG_V2_MAX_DOCUMENT_BYTES + 1), PASS, actor))).toBe("DOCUMENT_TOO_LARGE");
    // A document whose AAD was computed without `cipher` does not authenticate.
    const crafted = JSON.parse(await encryptConfigPlaintextForTests(JSON.stringify({ source: { releaseRef: "x" }, settings: [] }), PASS)) as Record<string, unknown>;
    expect((await transfer.preview(JSON.stringify(crafted), PASS, actor)).counts.rejected).toBe(0);
    const withoutCipherInAad = await encryptConfigPlaintextForTests(JSON.stringify({ source: { releaseRef: "x" }, settings: [] }), PASS, { cipher: undefined });
    expect(await reasonOf(transfer.preview(JSON.stringify({ ...JSON.parse(withoutCipherInAad), cipher: "aes-256-gcm" }), PASS, actor))).toBe("INTEGRITY_MISMATCH");
  });

  it("the plaintext carries only {source: {releaseRef}, settings}: no secrets, installation id, environment values or *Last4", async () => {
    await store.update(INTEGRATIONS_SMTP_CONFIG.key, { ...DEFAULT_SMTP_CONFIG, host: "smtp.example.test", username: "mailer", passwordLast4: "ab12" });
    await store.updateSecret(INTEGRATIONS_SMTP_PASSWORD.key, SMTP_PASSWORD);
    await store.update(INTEGRATIONS_POSTHOG_ALLOWED_ORIGINS.key, ["https://analytics.example.com"]);
    const { document, counts } = await exportAll(ALL);
    const plaintext = await decryptConfigDocumentForTests(document, PASS);
    const payload = JSON.parse(plaintext) as { source: Record<string, unknown>; settings: { key: string }[] };
    expect(Object.keys(payload).sort()).toEqual(["settings", "source"]);
    expect(Object.keys(payload.source)).toEqual(["releaseRef"]);
    for (const forbiddenText of [SECRET_VALUE, SMTP_PASSWORD, "ab12", "Last4", "installationId", h.config.installationId, "analytics.example.com", API_KEY.key, LOCAL.key, OWNED.key]) {
      expect(plaintext, forbiddenText).not.toContain(forbiddenText);
    }
    expect(payload.settings.map((s) => s.key)).toContain(INTEGRATIONS_SMTP_CONFIG.key);
    expect(counts.reenter).toBeGreaterThanOrEqual(2);
    expect(document).not.toContain("hello");
  });
});

describe("config v2 categories and connections", () => {
  it("lists categories with connections unticked by default, the secrets to re-enter and what is not carried", async () => {
    const catalogue = await transfer.categories();
    const connections = catalogue.categories.find((c) => c.key === "connections");
    expect(connections).toMatchObject({ defaultSelected: false });
    expect(catalogue.categories.filter((c) => c.key !== "connections").every((c) => c.defaultSelected)).toBe(true);
    expect(catalogue.reenter.map((r) => r.key)).toContain(INTEGRATIONS_SMTP_PASSWORD.key);
    expect(catalogue.notCarried.length).toBeGreaterThan(5);
  });

  it("imports connection settings only when the connections category is chosen (no owner hook here: skipped)", async () => {
    await store.update(INTEGRATIONS_SMTP_CONFIG.key, { ...DEFAULT_SMTP_CONFIG, host: "smtp.example.test", username: "mailer" });
    const { document } = await exportAll(ALL);
    await store.update(INTEGRATIONS_SMTP_CONFIG.key, { ...DEFAULT_SMTP_CONFIG, host: "smtp-other.example.test", username: "mailer" });
    await store.update(COLOR.key, "blue");
    const preview = await transfer.preview(document, PASS, actor);
    expect(preview.skipped).toEqual(expect.arrayContaining([expect.objectContaining({ key: INTEGRATIONS_SMTP_CONFIG.key, reason: "OWNER_MANAGED" })]));
    await applyWith(document, preview.digest, ["general"]);
    expect(await readSetting(store, COLOR)).toBe("green");
    expect((await readSetting(store, INTEGRATIONS_SMTP_CONFIG)).host).toBe("smtp-other.example.test");
  });
});

describe("config v1 compatibility (C6, L11)", () => {
  const body = (extra: Partial<{ secrets: unknown }> = {}) => ({
    format: CONFIG_FORMAT as typeof CONFIG_FORMAT,
    formatVersion: 1 as const,
    exportedAt: "2026-11-01T00:00:00.000Z",
    source: { installationId: "older-install", releaseRef: "older" },
    settings: [
      { key: COLOR.key, value: "blue" },
      { key: INTEGRATIONS_SMTP_CONFIG.key, value: { ...DEFAULT_SMTP_CONFIG, host: "smtp.example.test", username: "mailer" } },
      { key: INTEGRATIONS_GRAPH_CONFIG.key, value: { ...DEFAULT_GRAPH_CONFIG } },
      { key: INTEGRATIONS_STRIPE_CONFIG.key, value: { ...DEFAULT_STRIPE_CONFIG } },
      { key: SMTP_FLAG, value: true },
    ],
    secrets: null,
    ...extra,
  });

  it("accepts an HMAC-authenticated v1 file, skipping owner-managed keys without hooks", async () => {
    const document = await signLegacyV1DocumentForTests(body(), PASS);
    const preview = await transfer.preview(document, PASS, actor);
    expect(preview.formatVersion).toBe(1);
    expect(preview.rejected).toEqual([]);
    expect(preview.skipped.filter((s) => s.reason === "OWNER_MANAGED").map((s) => s.key).sort())
      .toEqual([INTEGRATIONS_GRAPH_CONFIG.key, INTEGRATIONS_SMTP_CONFIG.key, INTEGRATIONS_STRIPE_CONFIG.key, SMTP_FLAG].sort());
    expect(preview.changes).toEqual([expect.objectContaining({ key: COLOR.key, change: "modify" })]);
    await applyWith(document, preview.digest, ["general"]);
    expect(await readSetting(store, COLOR)).toBe("blue");
    expect(await store.storedValue(INTEGRATIONS_SMTP_CONFIG.key)).toBeUndefined();
    expect(h.audit.named("platform.config.imported")[0]).toMatchObject({ attributes: { format_version: "1", integrity: "authenticated" } });
    expect(await reasonOf(transfer.preview(document, "the wrong passphrase!!", actor))).toBe("INTEGRITY_MISMATCH");
  });

  it("refuses a v1 checksum file and a v1 file with a secrets block", async () => {
    expect(await reasonOf(transfer.preview(await checksumLegacyV1DocumentForTests(body()), PASS, actor))).toBe("CONFIG_FORMAT_UNSUPPORTED");
    const withSecrets = await signLegacyV1DocumentForTests(body({ secrets: { alg: "aes-256-gcm", data: "AAAA" } }), PASS);
    expect(await reasonOf(transfer.preview(withSecrets, PASS, actor))).toBe("CONFIG_FORMAT_UNSUPPORTED");
  });
});

describe("crafted files (M2)", () => {
  it("ignores everything the destination registry does not define; unknown keys are skipped, invalid keys are not echoed", async () => {
    const plaintext = JSON.stringify({
      source: { releaseRef: "crafted" },
      settings: [
        { key: COLOR.key, value: "blue" },
        { key: "general.no_such_key", value: 1 },
        { key: "Bad Key!", value: 1 },
        { key: LOCAL.key, value: 9 },
        { key: API_KEY.key, value: "sk-injected" },
        { key: OWNED.key, value: 1 },
      ],
    });
    const document = await encryptConfigPlaintextForTests(plaintext, PASS);
    const preview = await transfer.preview(document, PASS, actor);
    expect(preview.skipped).toEqual(expect.arrayContaining([
      { key: "general.no_such_key", label: null, reason: "UNKNOWN_SETTING" },
      { key: "(invalid key)", label: null, reason: "UNKNOWN_SETTING" },
    ]));
    expect(preview.rejected).toEqual(expect.arrayContaining([
      { key: LOCAL.key, reason: "NOT_EXPORTABLE" },
      { key: API_KEY.key, reason: "SECRET" },
      { key: OWNED.key, reason: "OWNER_MANAGED" },
    ]));
    expect(await reasonOf(applyWith(document, preview.digest, ["general"]))).toBe("IMPORT_HAS_REJECTIONS");
    expect(await readSetting(store, COLOR)).toBe("green");
  });

  it("refuses extra fields in the plaintext (categories or labels cannot be smuggled in)", async () => {
    const document = await encryptConfigPlaintextForTests(JSON.stringify({ source: { releaseRef: "x" }, settings: [], categories: ["general"] }), PASS);
    expect(await reasonOf(transfer.preview(document, PASS, actor))).toBe("DOCUMENT_MALFORMED");
    const labelled = await encryptConfigPlaintextForTests(JSON.stringify({ source: { releaseRef: "x" }, settings: [{ key: COLOR.key, value: "blue", label: "x" }] }), PASS);
    expect(await reasonOf(transfer.preview(labelled, PASS, actor))).toBe("DOCUMENT_MALFORMED");
  });
});

describe("apply guards", () => {
  it("requires an exact access-critical confirmation and reports the e-mail-code count", async () => {
    await store.update(SESSION_IDLE_MINUTES.key, 45);
    const { document } = await exportAll(["identity", "general"]);
    await store.update(SESSION_IDLE_MINUTES.key, 30);
    await store.update(COLOR.key, "blue");
    const preview = await transfer.preview(document, PASS, actor);
    const change = preview.changes.find((c) => c.key === SESSION_IDLE_MINUTES.key);
    expect(change).toMatchObject({ accessCritical: true, consequence: sessionConsequence(SESSION_IDLE_MINUTES.key) });
    expect(preview.accessCritical.emailCodeAccounts).toBe(3);
    expect(await reasonOf(applyWith(document, preview.digest, ["general", "identity"]))).toBe("CONFIG_ACCESS_CRITICAL_UNCONFIRMED");
    expect(await reasonOf(applyWith(document, preview.digest, ["general", "identity"], [SESSION_IDLE_MINUTES.key, "identity.session.absolute_hours"]))).toBe("CONFIG_ACCESS_CRITICAL_UNCONFIRMED");
    expect(await reasonOf(applyWith(document, preview.digest, ["general", "identity"], Array.from({ length: MAX_ACCESS_CRITICAL_CONFIRMATIONS + 1 }, () => SESSION_IDLE_MINUTES.key)))).toBe("CONFIG_ACCESS_CRITICAL_UNCONFIRMED");
    expect(await readSetting(store, COLOR)).toBe("blue");
    // Not chosen: no confirmation needed.
    await applyWith(document, preview.digest, ["general"]);
    expect(await readSetting(store, COLOR)).toBe("green");
    expect(await readSetting(store, SESSION_IDLE_MINUTES)).toBe(30);
    const again = await transfer.preview(document, PASS, actor);
    await applyWith(document, again.digest, ["identity"], [SESSION_IDLE_MINUTES.key]);
    expect(await readSetting(store, SESSION_IDLE_MINUTES)).toBe(45);
    expect(h.audit.named("platform.config.imported").at(-1)).toMatchObject({ attributes: { access_critical_confirmed: true }, safeCounts: { access_critical: 1 } });
  });

  it("refuses a stale preview and a category not in the file, changing nothing", async () => {
    const { document } = await exportAll(["general"]);
    await store.update(COLOR.key, "blue");
    const preview = await transfer.preview(document, PASS, actor);
    expect(await reasonOf(applyWith(document, preview.digest, ["mail"]))).toBe("CONFIG_CATEGORY_INVALID");
    await store.update(COLOR.key, "red");
    expect(await reasonOf(applyWith(document, preview.digest, ["general"]))).toBe("PREVIEW_STALE");
    expect(await readSetting(store, COLOR)).toBe("red");
  });

  it("re-validates the actor around the export and refuses an import whose guard fails", async () => {
    let calls = 0;
    const revokedSecondTime = async () => {
      calls += 1;
      if (calls > 1) throw forbidden("ROLE_NOT_PERMITTED");
    };
    expect(await reasonOf(transfer.exportDocument({ categories: ["general"], passphrase: PASS }, revokedSecondTime))).toBe("ROLE_NOT_PERMITTED");
    expect(calls).toBe(2);
    expect(h.audit.named("platform.config.exported")).toHaveLength(0);
    const { document } = await exportAll(["general"]);
    await store.update(COLOR.key, "blue");
    const preview = await transfer.preview(document, PASS, actor);
    const refused = transfer.apply(document, { passphrase: PASS, expectedDigest: preview.digest, categories: ["general"], confirmAccessCritical: [] }, actor,
      () => async () => Promise.reject(forbidden("ROLE_NOT_PERMITTED")));
    expect(await reasonOf(refused)).toBe("ROLE_NOT_PERMITTED");
    expect(await readSetting(store, COLOR)).toBe("blue");
  });

  it("rolls the whole import back when the audit store fails", async () => {
    const { document } = await exportAll(["general", "mail"]);
    await store.update(COLOR.key, "blue");
    await store.update(NOTE.key, "other");
    const preview = await transfer.preview(document, PASS, actor);
    h.audit.failRecords = true;
    await expect(applyWith(document, preview.digest, ["general", "mail"])).rejects.toThrow();
    h.audit.failRecords = false;
    expect(await readSetting(store, COLOR)).toBe("blue");
    expect(await readSetting(store, NOTE)).toBe("other");
  });

  it("a worst-case importApply request (512-unit multibyte passphrase, all categories, 20 confirmations) fits the 256 KiB body limit", () => {
    const passphrase = "\u{1F510}".repeat(256); // 512 UTF-16 units, 1 KiB of UTF-8
    expect(passphrase.normalize("NFC").length).toBe(512);
    const request = superjson.stringify({
      document: "A".repeat(CONFIG_V2_MAX_DOCUMENT_BYTES),
      passphrase,
      expectedPreviewDigest: "f".repeat(64),
      categories: ALL,
      confirmAccessCritical: Array.from({ length: MAX_ACCESS_CRITICAL_CONFIRMATIONS }, (_, i) => `general.${"k".repeat(86)}${String(i).padStart(2, "0")}`),
    });
    expect(Buffer.byteLength(request, "utf8")).toBeLessThan(256 * 1024);
  });
});

describe("connection owner hooks (C10.2, C10.3; M4, L8, L10)", () => {
  const SMTP = { ...DEFAULT_SMTP_CONFIG, host: "smtp.example.test", username: "mailer", fromAddress: "portal@example.test" };

  beforeEach(() => {
    cleared = [];
    egressBlocked = new Set();
    const checks = { clearVerification: async (key: string) => void cleared.push(key) } as unknown as ProviderChecksStore;
    const egress = {
      assertAllowed: async (target: { host: string }) => {
        if (egressProbe) {
          const lockFree = await t.db
            .transaction(async (tx) => {
              await tx.select().from(platformSettings).where(eq(platformSettings.settingKey, INTEGRATIONS_SMTP_CONFIG.key)).for("update", { noWait: true });
              return true;
            })
            .catch(() => false);
          egressProbe.push({ lockFree });
        }
        if (egressBlocked.has(target.host)) throw forbidden("EGRESS_DESTINATION_DENIED");
        return {};
      },
      listPresets: async () => [{ key: "microsoft_graph", enabled: true }],
    } as unknown as EgressPolicy;
    const graphTokenCache = { clear: () => undefined } as unknown as GraphTokenCache;
    for (const hook of createIntegrationConfigImportHooks({ deps: h.deps, checks, egress, graphTokenCache })) registerConfigImportHook(hook);
  });

  it("an endpoint change with a configured password clears the password, its last4, verification and the flag", async () => {
    await store.update(INTEGRATIONS_SMTP_CONFIG.key, SMTP);
    const { document } = await exportAll(["connections"]);
    await store.update(INTEGRATIONS_SMTP_CONFIG.key, { ...SMTP, host: "smtp-old.example.test", passwordLast4: "ab12" });
    await store.updateSecret(INTEGRATIONS_SMTP_PASSWORD.key, SMTP_PASSWORD);
    await store.update(SMTP_FLAG, true);
    const preview = await transfer.preview(document, PASS, actor);
    expect(preview.categories.find((c) => c.key === "connections")).toMatchObject({ defaultSelected: false, changes: 1 });
    const change = preview.changes.find((c) => c.key === INTEGRATIONS_SMTP_CONFIG.key)!;
    expect(change.consequence).toBe(`SMTP password must be re-entered; mail will be off until verified again. ${emailCodeSentence(3)}`);
    expect(change.accessCritical).toBe(true);
    expect(`${change.from} ${change.to}`).not.toContain("Last4");
    expect(preview.reenter.map((r) => r.key)).toContain(INTEGRATIONS_SMTP_PASSWORD.key);
    await applyWith(document, preview.digest, ["connections"], [INTEGRATIONS_SMTP_CONFIG.key]);
    expect(await readSetting(store, INTEGRATIONS_SMTP_CONFIG)).toMatchObject({ host: "smtp.example.test", passwordLast4: null });
    expect((await store.describeOne(INTEGRATIONS_SMTP_PASSWORD.key)).configured).toBe(false);
    expect(await store.storedValue(SMTP_FLAG)).toBe(false);
    expect(cleared).toEqual(["smtp"]);
    expect(h.audit.named("integration.smtp.updated")).toEqual([expect.objectContaining({ attributes: expect.objectContaining({ enabled: false, password_updated: true }) })]);
  });

  it("a host that differs only in letter case is the same endpoint: the password, last4 and flag stay (N12)", async () => {
    await store.update(INTEGRATIONS_SMTP_CONFIG.key, { ...SMTP, host: "SMTP.Example.TEST" });
    const { document } = await exportAll(["connections"]);
    await store.update(INTEGRATIONS_SMTP_CONFIG.key, { ...SMTP, passwordLast4: "ab12" });
    await store.updateSecret(INTEGRATIONS_SMTP_PASSWORD.key, SMTP_PASSWORD);
    const preview = await transfer.preview(document, PASS, actor);
    expect(preview.changes.find((c) => c.key === INTEGRATIONS_SMTP_CONFIG.key)?.consequence).toBe("Changes the sender details used for SMTP mail.");
    await applyWith(document, preview.digest, ["connections"], [INTEGRATIONS_SMTP_CONFIG.key]);
    expect(await readSetting(store, INTEGRATIONS_SMTP_CONFIG)).toMatchObject({ host: "SMTP.Example.TEST", passwordLast4: "ab12" });
    expect((await store.describeOne(INTEGRATIONS_SMTP_PASSWORD.key)).configured).toBe(true);
    expect(cleared).toEqual([]);
  });

  it("the egress check (DNS) runs before the apply transaction, never while settings rows are locked (N13)", async () => {
    await store.update(INTEGRATIONS_SMTP_CONFIG.key, SMTP);
    const { document } = await exportAll(["connections"]);
    await store.update(INTEGRATIONS_SMTP_CONFIG.key, { ...SMTP, host: "smtp-old.example.test" });
    const preview = await transfer.preview(document, PASS, actor);
    egressProbe = [];
    try {
      await applyWith(document, preview.digest, ["connections"], [INTEGRATIONS_SMTP_CONFIG.key]);
      expect(egressProbe).toEqual([{ lockFree: true }]);
    } finally {
      egressProbe = null;
    }
    expect(await readSetting(store, INTEGRATIONS_SMTP_CONFIG)).toMatchObject({ host: "smtp.example.test" });
  });

  it("a prepared egress verdict for another endpoint is refused as a stale preview, never trusted (N13)", async () => {
    const hook = configImportHookFor(INTEGRATIONS_SMTP_CONFIG.key)!;
    const incoming = new Map<string, unknown>([[INTEGRATIONS_SMTP_CONFIG.key, SMTP]]);
    const other = await hook.prepare!(actor, new Map<string, unknown>([[INTEGRATIONS_SMTP_CONFIG.key, { ...SMTP, host: "smtp-other.example.test" }]]));
    const err = await t.db
      .transaction((tx) => hook.preview(tx, actor, incoming, { emailCodeAccounts: 0, prepared: other }))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DomainError);
    expect(err).toMatchObject({ code: "CONFLICT", reasonCode: "PREVIEW_STALE" });
    const none = await t.db.transaction((tx) => hook.preview(tx, actor, incoming, { emailCodeAccounts: 0, prepared: undefined })).catch((e: unknown) => e);
    expect(none).toMatchObject({ code: "CONFLICT", reasonCode: "PREVIEW_STALE" });
    // A file without SMTP config needs no egress verdict.
    const empty = await hook.prepare!(actor, new Map());
    expect(empty).toEqual({ endpoint: null, allowed: true });
  });

  it("a denied egress check is an INVALID_VALUE rejection in the preview, so apply never refuses a clean preview (N13)", async () => {
    await store.update(INTEGRATIONS_SMTP_CONFIG.key, SMTP);
    const { document } = await exportAll(["connections"]);
    await store.update(INTEGRATIONS_SMTP_CONFIG.key, { ...SMTP, host: "smtp-old.example.test" });
    egressBlocked.add("smtp.example.test");
    const preview = await transfer.preview(document, PASS, actor);
    expect(preview.rejected).toEqual([expect.objectContaining({ key: INTEGRATIONS_SMTP_CONFIG.key, reason: "INVALID_VALUE" })]);
    expect(JSON.stringify(preview)).not.toContain("EGRESS_DESTINATION_DENIED");
  });

  it("a flag turned on by the file stays off when the same apply clears the password", async () => {
    await store.update(INTEGRATIONS_SMTP_CONFIG.key, SMTP);
    await store.update(SMTP_FLAG, true);
    const { document } = await exportAll(["connections"]);
    await store.update(SMTP_FLAG, false);
    await store.update(INTEGRATIONS_SMTP_CONFIG.key, { ...SMTP, username: "other" });
    await store.updateSecret(INTEGRATIONS_SMTP_PASSWORD.key, SMTP_PASSWORD);
    const preview = await transfer.preview(document, PASS, actor);
    expect(preview.changes.find((c) => c.key === SMTP_FLAG)?.consequence).toBe("Stays off: verify again first.");
    await applyWith(document, preview.digest, ["connections"], [INTEGRATIONS_SMTP_CONFIG.key, SMTP_FLAG]);
    expect(await store.storedValue(SMTP_FLAG)).toBe(false);
  });

  it("a flag turned on is checked for completeness exactly as the owner page does", async () => {
    await store.update(INTEGRATIONS_SMTP_CONFIG.key, SMTP);
    await store.update(SMTP_FLAG, true);
    const { document } = await exportAll(["connections", "general"]);
    await store.update(SMTP_FLAG, false);
    await store.update(COLOR.key, "blue");
    const incomplete = await transfer.preview(document, PASS, actor);
    expect(incomplete.rejected).toEqual([{ key: SMTP_FLAG, reason: "INCOMPLETE_CONNECTION" }]);
    expect(await reasonOf(applyWith(document, incomplete.digest, ["connections", "general"], [SMTP_FLAG]))).toBe("IMPORT_HAS_REJECTIONS");
    await applyWith(document, incomplete.digest, ["general"]);
    expect(await readSetting(store, COLOR)).toBe("green");
    await store.updateSecret(INTEGRATIONS_SMTP_PASSWORD.key, SMTP_PASSWORD);
    const complete = await transfer.preview(document, PASS, actor);
    expect(complete.rejected).toEqual([]);
    expect(complete.changes.find((c) => c.key === SMTP_FLAG)).toMatchObject({ accessCritical: true, consequence: "Turns SMTP mail delivery on." });
    await applyWith(document, complete.digest, ["connections"], [SMTP_FLAG]);
    expect(await store.storedValue(SMTP_FLAG)).toBe(true);
  });

  it("runs the owner's egress pre-check on the file's SMTP host", async () => {
    await store.update(INTEGRATIONS_SMTP_CONFIG.key, { ...SMTP, host: "blocked.example.test" });
    const { document } = await exportAll(["connections"]);
    await store.update(INTEGRATIONS_SMTP_CONFIG.key, SMTP);
    egressBlocked.add("blocked.example.test");
    const preview = await transfer.preview(document, PASS, actor);
    expect(preview.rejected).toEqual([{ key: INTEGRATIONS_SMTP_CONFIG.key, reason: "INVALID_VALUE" }]);
  });

  it("the Stripe flag can never be imported on", async () => {
    await store.update(STRIPE_FLAG, true);
    const { document } = await exportAll(["connections"]);
    await store.update(STRIPE_FLAG, false);
    const preview = await transfer.preview(document, PASS, actor);
    expect(preview.rejected).toEqual([{ key: STRIPE_FLAG, reason: "INCOMPLETE_CONNECTION" }]);
  });

  it("an actor without the owner capability (platform.settings.manage only) cannot import an SMTP change (M4)", async () => {
    await store.update(INTEGRATIONS_SMTP_CONFIG.key, SMTP);
    const { document } = await exportAll(["connections", "general"]);
    await store.update(INTEGRATIONS_SMTP_CONFIG.key, { ...SMTP, fromName: "Other" });
    await store.update(COLOR.key, "blue");
    await withoutAdminCapabilities(["integrations.manage", "mail.manage"], async () => {
      const preview = await transfer.preview(document, PASS, actor);
      expect(preview.skipped).toEqual(expect.arrayContaining([
        { key: INTEGRATIONS_SMTP_CONFIG.key, label: INTEGRATIONS_SMTP_CONFIG.label, reason: "OWNER_CAPABILITY_REQUIRED", capability: "integrations.manage or mail.manage" },
      ]));
      expect(preview.changes.map((c) => c.key)).not.toContain(INTEGRATIONS_SMTP_CONFIG.key);
      expect(await reasonOf(applyWith(document, preview.digest, ["connections"]))).toBe("CONFIG_CATEGORY_INVALID");
      await applyWith(document, preview.digest, ["general"]);
    });
    expect(await readSetting(store, COLOR)).toBe("green");
    expect((await readSetting(store, INTEGRATIONS_SMTP_CONFIG)).fromName).toBe("Other");
    expect(h.audit.named("integration.smtp.updated")).toHaveLength(0);
  });

  it("the apply is atomic: an owner refusal in the transaction leaves the generic changes unwritten", async () => {
    await store.update(INTEGRATIONS_SMTP_CONFIG.key, SMTP);
    const { document } = await exportAll(["connections", "general"]);
    await store.update(INTEGRATIONS_SMTP_CONFIG.key, { ...SMTP, fromName: "Other" });
    await store.update(COLOR.key, "blue");
    const preview = await transfer.preview(document, PASS, actor);
    const stale = { ...actor, stepUpAt: null };
    expect(await reasonOf(applyWith(document, preview.digest, ["connections", "general"], [INTEGRATIONS_SMTP_CONFIG.key], stale))).toBe("STEP_UP_REQUIRED");
    expect(await readSetting(store, COLOR)).toBe("blue");
    expect((await readSetting(store, INTEGRATIONS_SMTP_CONFIG)).fromName).toBe("Other");
  });

  const v1Document = (settings: LegacyV1Body["settings"]) =>
    signLegacyV1DocumentForTests({
      format: CONFIG_FORMAT as typeof CONFIG_FORMAT,
      formatVersion: 1 as const,
      exportedAt: "2026-11-01T00:00:00.000Z",
      source: { installationId: "older-install", releaseRef: "older" },
      settings,
      secrets: null,
    }, PASS);

  it("a v1 HMAC file goes through the same owner hook: confirmation, capability, egress before the transaction and the secret-clearing rule", async () => {
    await store.update(INTEGRATIONS_SMTP_CONFIG.key, { ...SMTP, host: "smtp-old.example.test", passwordLast4: "ab12" });
    await store.updateSecret(INTEGRATIONS_SMTP_PASSWORD.key, SMTP_PASSWORD);
    await store.update(SMTP_FLAG, true);
    h.audit.clear();
    const document = await v1Document([{ key: INTEGRATIONS_SMTP_CONFIG.key, value: SMTP }]);
    const preview = await transfer.preview(document, PASS, actor);
    expect(preview.formatVersion).toBe(1);
    expect(preview.rejected).toEqual([]);
    expect(preview.skipped.map((s) => s.reason)).not.toContain("OWNER_MANAGED");
    expect(preview.categories.find((c) => c.key === "connections")).toMatchObject({ defaultSelected: false, changes: 1 });
    const change = preview.changes.find((c) => c.key === INTEGRATIONS_SMTP_CONFIG.key)!;
    expect(change).toMatchObject({ category: "connections", change: "modify", accessCritical: true });
    expect(change.from).toContain("smtp-old.example.test");
    expect(change.to).toContain("smtp.example.test");
    expect(change.consequence).toBe(`SMTP password must be re-entered; mail will be off until verified again. ${emailCodeSentence(3)}`);
    expect(preview.reenter.map((r) => r.key)).toContain(INTEGRATIONS_SMTP_PASSWORD.key);

    // Access-critical: refused without the exact confirmation; nothing changes.
    expect(await reasonOf(applyWith(document, preview.digest, ["connections"]))).toBe("CONFIG_ACCESS_CRITICAL_UNCONFIRMED");
    expect(await readSetting(store, INTEGRATIONS_SMTP_CONFIG)).toMatchObject({ host: "smtp-old.example.test", passwordLast4: "ab12" });

    // Owner capability (M4): without it the key is skipped, the connections category has nothing to apply, nothing is written.
    await withoutAdminCapabilities(["integrations.manage", "mail.manage"], async () => {
      const denied = await transfer.preview(document, PASS, actor);
      expect(denied.skipped).toEqual(expect.arrayContaining([
        { key: INTEGRATIONS_SMTP_CONFIG.key, label: INTEGRATIONS_SMTP_CONFIG.label, reason: "OWNER_CAPABILITY_REQUIRED", capability: "integrations.manage or mail.manage" },
      ]));
      expect(denied.changes.map((c) => c.key)).not.toContain(INTEGRATIONS_SMTP_CONFIG.key);
      expect(await reasonOf(applyWith(document, denied.digest, ["connections"], [INTEGRATIONS_SMTP_CONFIG.key]))).toBe("CONFIG_CATEGORY_INVALID");
    });
    expect(await readSetting(store, INTEGRATIONS_SMTP_CONFIG)).toMatchObject({ host: "smtp-old.example.test", passwordLast4: "ab12" });
    expect((await store.describeOne(INTEGRATIONS_SMTP_PASSWORD.key)).configured).toBe(true);
    expect(h.audit.named("integration.smtp.updated")).toHaveLength(0);

    // Confirmed: egress is prepared outside every transaction, then the endpoint change clears the bound secret.
    egressProbe = [];
    try {
      await applyWith(document, preview.digest, ["connections"], [INTEGRATIONS_SMTP_CONFIG.key]);
      expect(egressProbe).toEqual([{ lockFree: true }]);
    } finally {
      egressProbe = null;
    }
    expect(await readSetting(store, INTEGRATIONS_SMTP_CONFIG)).toMatchObject({ host: "smtp.example.test", passwordLast4: null });
    expect((await store.describeOne(INTEGRATIONS_SMTP_PASSWORD.key)).configured).toBe(false);
    expect(await store.storedValue(SMTP_FLAG)).toBe(false);
    expect(cleared).toEqual(["smtp"]);
    expect(h.audit.named("integration.smtp.updated")).toEqual([expect.objectContaining({ attributes: expect.objectContaining({ enabled: false, password_updated: true }) })]);
    expect(h.audit.named("platform.config.imported").at(-1)).toMatchObject({ attributes: { format_version: "1", integrity: "authenticated" } });
  });

  it("a v1 HMAC file with the Stripe flag on is rejected INCOMPLETE_CONNECTION and blocks the connections category; the flag stays off", async () => {
    await store.update(COLOR.key, "blue");
    await store.update(STRIPE_FLAG, false);
    const document = await v1Document([
      { key: COLOR.key, value: "green" },
      { key: INTEGRATIONS_STRIPE_CONFIG.key, value: { ...DEFAULT_STRIPE_CONFIG } },
      { key: STRIPE_FLAG, value: true },
    ]);
    const preview = await transfer.preview(document, PASS, actor);
    expect(preview.formatVersion).toBe(1);
    expect(preview.rejected).toEqual([{ key: STRIPE_FLAG, reason: "INCOMPLETE_CONNECTION" }]);
    expect(await reasonOf(applyWith(document, preview.digest, ["connections", "general"]))).toBe("IMPORT_HAS_REJECTIONS");
    expect(await readSetting(store, COLOR)).toBe("blue");
    await applyWith(document, preview.digest, ["general"]);
    expect(await readSetting(store, COLOR)).toBe("green");
    expect(await store.storedValue(STRIPE_FLAG)).toBe(false);
  });

  it("never exports *Last4 and the destination keeps its own", async () => {
    await store.update(INTEGRATIONS_SMTP_CONFIG.key, { ...SMTP, passwordLast4: "zz99" });
    const { document } = await exportAll(["connections"]);
    expect(await decryptConfigDocumentForTests(document, PASS)).not.toMatch(/Last4|zz99/);
    await store.update(INTEGRATIONS_SMTP_CONFIG.key, { ...SMTP, fromName: "Other", passwordLast4: "yy88" });
    const preview = await transfer.preview(document, PASS, actor);
    expect(JSON.stringify(preview)).not.toMatch(/Last4|yy88|zz99/);
    await applyWith(document, preview.digest, ["connections"], [INTEGRATIONS_SMTP_CONFIG.key]);
    expect(await readSetting(store, INTEGRATIONS_SMTP_CONFIG)).toMatchObject({ fromName: SMTP.fromName, passwordLast4: "yy88" });
  });
});
