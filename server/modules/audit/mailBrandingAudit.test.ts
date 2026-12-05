import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { createTestDeps, fakePrincipal, silentLogger, withTestRequest, type TestHarness } from "../../../tests/helpers/fakes.js";
import { MAIL_BRANDING_DEFAULT } from "../../../shared/mailBranding.js";
import { redact } from "../../observability/redact.js";
import { platformSettings } from "../platform/schema.js";
import { createSettingsStore, type PlatformSettingsStore } from "../platform/settingsStore.js";
import { MAIL_BRANDING } from "../jobs/mailSettings.js";
import { MAIL_BRANDING_FALLBACK_REASON_CODES, OPERATIONAL_LOG_EVENT_CATALOGUE } from "../siem/catalogue.js";

// Increment 14 (D9, amended by A5): saving jobs.mail.branding is audited through the settings registry with
// value_changed only. The footer note and support address never reach audit, SIEM or the application log.
const FOOTER = "Ice Queen footer for Zeus Greene";
const SUPPORT = "zeus.greene@example.test";

let t: TestDb;
let h: TestHarness;
let store: PlatformSettingsStore;

beforeAll(async () => {
  t = await createTestDb({ schema: { platformSettings } });
});
afterAll(() => t.cleanup());
beforeEach(async () => {
  await t.db.delete(platformSettings);
  h = createTestDeps({ db: t.db });
  store = createSettingsStore({ db: t.db, clock: h.clock, logger: silentLogger, crypto: h.deps.crypto, audit: h.audit });
});

describe("jobs.mail.branding audit (increment 14, D9 / A5)", () => {
  it("records platform.setting.changed with the key, version and value_changed, never footer text or the support address", async () => {
    const admin = fakePrincipal({ role: "admin" });
    await withTestRequest(() => store.update(MAIL_BRANDING.key, { ...MAIL_BRANDING_DEFAULT, footerNote: FOOTER, supportEmail: SUPPORT }, { expectedVersion: 0 }), admin);
    await withTestRequest(() => store.update(MAIL_BRANDING.key, { ...MAIL_BRANDING_DEFAULT, headerStyle: "light", footerNote: FOOTER, supportEmail: SUPPORT }, { expectedVersion: 1 }), admin);
    const events = h.audit.events.filter((e) => e.eventName === "platform.setting.changed");
    expect(events).toHaveLength(2);
    for (const [i, e] of events.entries()) {
      expect(e).toMatchObject({ category: "admin", action: "update", outcome: "completed", resource: { type: "platform_setting" } });
      expect(e.attributes).toEqual({ setting_key: "jobs.mail.branding", version: i + 1, value_changed: true });
    }
    const wire = JSON.stringify(h.audit.events);
    for (const leak of [FOOTER, SUPPORT, "Ice Queen", "example.test"]) expect(wire).not.toContain(leak);
  });

  it("the application log redacts footer text, the support address and rendered bodies by key", () => {
    const out = redact({ footerNote: FOOTER, footer_note: FOOTER, supportEmail: SUPPORT, support_email: SUPPORT, html: "<p>Zeus Greene</p>", htmlBody: "x", textContent: "Zeus Greene",
      template: "auth.password_reset", reasonCode: "MAIL_BRANDING_RENDER_FAILED", mailId: "01JE0000000000000000000001" }) as Record<string, unknown>;
    for (const key of ["footerNote", "footer_note", "supportEmail", "support_email", "html", "htmlBody", "textContent"]) expect(out[key]).toBe("[redacted]");
    expect(out).toMatchObject({ template: "auth.password_reset", reasonCode: "MAIL_BRANDING_RENDER_FAILED", mailId: "01JE0000000000000000000001" });
    expect(JSON.stringify(out)).not.toContain("Zeus Greene");
  });

  it("mail.branding.* log warnings use only catalogued fields and the fixed reason codes", () => {
    expect([...MAIL_BRANDING_FALLBACK_REASON_CODES]).toEqual(["MAIL_BRANDING_RENDER_FAILED", "MAIL_BRANDING_TOO_LARGE", "MAIL_BRANDING_LOGO_UNAVAILABLE", "MAIL_BRANDING_SETTING_INVALID"]);
    const allowedCodes = new Set(OPERATIONAL_LOG_EVENT_CATALOGUE.flatMap((e) => e.reasonCodes));
    const root = process.cwd();
    const files = ["server/modules/jobs", "server/modules/integrations", "server/modules/mailTemplates", "server/http", "server/modules/portable", "shared"].flatMap((dir) =>
      readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
        .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
        .map((f) => ({ path: `${dir}/${f}`, src: readFileSync(join(root, dir, f), "utf8") })));
    for (const { path, src } of files) {
      for (const m of src.matchAll(/["'`](MAIL_BRANDING_[A-Z_]+)["'`]/g)) expect(allowedCodes.has(m[1]!), `${path}: ${m[1]}`).toBe(true);
      for (const m of src.matchAll(/["'`](mail\.branding\.[a-z_]+)["'`]\s*,\s*\{([^}]*)\}/g)) {
        const entry = OPERATIONAL_LOG_EVENT_CATALOGUE.find((e) => e.eventName === m[1]);
        expect(entry, `${path}: ${m[1]} is not catalogued`).toBeDefined();
        const keys = m[2]!.split(",").map((part) => part.split(":")[0]!.replace(/\.\.\.|\?/g, "").trim()).filter(Boolean);
        for (const key of keys) expect(entry!.fields, `${path}: ${m[1]} carries ${key}`).toContain(key);
      }
    }
    const shared = readFileSync(join(root, "shared/mailBranding.ts"), "utf8");
    if (shared.includes("MAIL_BRANDING_FALLBACK_REASONS")) {
      for (const code of MAIL_BRANDING_FALLBACK_REASON_CODES) expect(shared).toContain(`"${code}"`);
    }
  });
});
