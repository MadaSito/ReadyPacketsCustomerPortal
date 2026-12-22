/**
 * Increment 17 (R4): `auth.mfa_email_code` is locked in the Template Centre.
 *
 * The delivery side (built-in always rendered inside the branded wrapper, published overrides ignored, missing
 * built-in fails closed) is covered in server/modules/jobs/jobs.test.ts. This suite covers the Template Centre API:
 * locked state reported, every customise / preview / test-send / automation path refused, and a planted published
 * row never resolved. Synthetic data only; no code values appear here.
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EMAIL_CODE_MAIL_TEMPLATE } from "../../../shared/emailCodeMail.js";
import { createTestDeps, fakePrincipal, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { ulid } from "../../core/ids.js";
import type { MailTemplate, OutboundMail, SessionPrincipal } from "../../core/types.js";
import { IDENTITY_MAIL_TEMPLATES } from "../identity/mail.js";
import { users } from "../identity/schema.js";
import type { MailTemplateStore } from "../jobs/mailPorts.js";
import { sendTemplateActionConfigSchema } from "./automationAction.js";
import { createMailTemplatesModule, type MailTemplatesModule } from "./index.js";
import { mailTemplates, mailTemplateVersions } from "./schema.js";
import { isLockedMailTemplate, mailTemplateLockReason } from "./systemCatalogue.js";
import { containsSixDigitCode } from "../../../tests/helpers/digitRuns.js";

/** Stand-in with the registration contract jobs/mail.ts requires (identity owns the real registration). */
const EMAIL_CODE_BUILTIN: MailTemplate = {
  key: EMAIL_CODE_MAIL_TEMPLATE,
  vars: ["name", "code", "minutes"],
  sensitiveVars: ["code"],
  subject: () => "Your ReadyPackets sign-in code",
  text: ({ name, code, minutes }) =>
    `Hello ${String(name)},\n\nYour ReadyPackets verification code is: ${String(code)}\n\nIt expires in ${String(minutes)} minutes and works once.`,
};


let tdb: TestDb;
let h: TestHarness;
let mod: MailTemplatesModule;
let store: MailTemplateStore | null;
let builtins: MailTemplate[];
let enqueued: OutboundMail[];
let admin: SessionPrincipal;

beforeAll(async () => {
  tdb = await createTestDb({ schema: { users, mailTemplates, mailTemplateVersions } });
});

afterAll(async () => {
  await tdb?.cleanup();
});

beforeEach(async () => {
  await tdb.db.delete(mailTemplateVersions);
  await tdb.db.delete(mailTemplates);
  await tdb.db.delete(users);
  h = createTestDeps({ db: tdb.db, config: { canonicalOrigin: "https://portal.readypackets.test" } });
  builtins = [];
  enqueued = [];
  store = null;
  h.deps.mailer.registerTemplate = (tpl: MailTemplate) => { builtins.push(tpl); };
  h.deps.mailer.enqueue = async (mail: OutboundMail) => { enqueued.push(mail); };
  for (const tpl of IDENTITY_MAIL_TEMPLATES) h.deps.mailer.registerTemplate(tpl);
  if (!builtins.some(({ key }) => key === EMAIL_CODE_MAIL_TEMPLATE)) h.deps.mailer.registerTemplate(EMAIL_CODE_BUILTIN);

  const now = h.clock.now();
  const publicId = ulid(now.getTime());
  const [res] = await tdb.db.insert(users).values({
    publicId, role: "admin", status: "active",
    emailEnc: h.deps.crypto.encrypt("zeus.greene@example.test", `users.email:${publicId}`),
    emailIndex: h.deps.crypto.blindIndex("zeus.greene@example.test", "users.email"),
    nameEnc: h.deps.crypto.encrypt("Zeus Greene", `users.name:${publicId}`),
    createdAt: now, updatedAt: now,
  });
  admin = fakePrincipal({ userId: Number(res.insertId), role: "admin", stepUpAt: now });

  h.services.jobAdmin = {
    registerMailTemplateStore(s: MailTemplateStore) { store = s; },
    getBuiltinMailTemplates() { return builtins; },
  } as unknown as TestHarness["services"]["jobAdmin"];
  mod = createMailTemplatesModule(h.deps);
  h.services.mailTemplates = mod;
  mod.init?.();
});

/** Plants a published override directly in the table, as a stale import or manual edit could. */
async function plantPublishedOverride(): Promise<void> {
  await mod.list(admin, {});
  const [tpl] = await tdb.db.select().from(mailTemplates).where(eqKey(EMAIL_CODE_MAIL_TEMPLATE));
  const now = h.clock.now();
  const [ver] = await tdb.db.insert(mailTemplateVersions).values({
    publicId: ulid(now.getTime()), templateId: tpl!.id, versionNumber: 1, state: "published", format: "text",
    subject: "Customised", bodyHtml: null, bodyText: "Customised body {{code}}", contentHash: "0".repeat(64),
    changeNote: "", publishedAt: now, createdAt: now, updatedAt: now,
  });
  await tdb.db.update(mailTemplates).set({
    activePublishedVersionId: Number(ver.insertId), workingDraftVersionId: Number(ver.insertId), latestVersionNumber: 1,
  }).where(eqKey(EMAIL_CODE_MAIL_TEMPLATE));
}

const eqKey = (key: string) => eq(mailTemplates.templateKey, key);

describe("increment 17 — locked e-mail code template in the Template Centre (R4)", () => {
  it("the lock registry covers exactly the e-mail code template", () => {
    expect(isLockedMailTemplate(EMAIL_CODE_MAIL_TEMPLATE)).toBe(true);
    expect(mailTemplateLockReason(EMAIL_CODE_MAIL_TEMPLATE)).toBe("security_code");
    expect(isLockedMailTemplate("auth.password_reset")).toBe(false);
    expect(mailTemplateLockReason("auth.password_reset")).toBeNull();
  });

  it("list and get report it as locked with the built-in text only; other templates are unlocked", async () => {
    const { items } = await mod.list(admin, {});
    const locked = items.find((t) => t.templateKey === EMAIL_CODE_MAIL_TEMPLATE);
    expect(locked).toMatchObject({ kind: "system", locked: true, lockedReason: "security_code", hasPublishedOverride: false, hasWorkingDraft: false });
    expect(items.filter((t) => t.templateKey !== EMAIL_CODE_MAIL_TEMPLATE).every((t) => t.locked === false && t.lockedReason === null)).toBe(true);

    const detail = await mod.get(admin, { templateKey: EMAIL_CODE_MAIL_TEMPLATE });
    expect(detail).toMatchObject({ locked: true, lockedReason: "security_code", activePublished: null, workingDraft: null, versions: [] });
    expect(detail.systemDefault?.subject).toBe("Your ReadyPackets sign-in code");
    expect(detail.systemDefault?.bodyText).toContain("{{code}}");
    expect(detail.declaredVars.find((v) => v.name === "code")).toMatchObject({ sensitive: true, required: true });
    expect(containsSixDigitCode(detail)).toBe(false);
  });

  it("a planted published override is never reported or resolved", async () => {
    await plantPublishedOverride();
    const { items } = await mod.list(admin, {});
    expect(items.find((t) => t.templateKey === EMAIL_CODE_MAIL_TEMPLATE)).toMatchObject({
      locked: true, hasPublishedOverride: false, hasWorkingDraft: false,
    });
    const detail = await mod.get(admin, { templateKey: EMAIL_CODE_MAIL_TEMPLATE });
    expect(detail).toMatchObject({ activePublished: null, workingDraft: null, versions: [] });
    expect(store).not.toBeNull();
    await expect(store!.resolve(EMAIL_CODE_MAIL_TEMPLATE)).resolves.toBeNull();
    await expect(store!.resolve(`mail_templates.test_default.${EMAIL_CODE_MAIL_TEMPLATE}`)).resolves.toBeNull();
    const [ver] = await tdb.db.select().from(mailTemplateVersions);
    await expect(store!.resolve(`mail_templates.test_v.${ver!.publicId.toLowerCase()}`)).resolves.toBeNull();
  });

  it("refuses draft, publish, reset, restore, preview and send-test with MAIL_TEMPLATE_LOCKED, audited name-free", async () => {
    await plantPublishedOverride();
    const detail = await mod.get(admin, { templateKey: EMAIL_CODE_MAIL_TEMPLATE });
    const templateKey = EMAIL_CODE_MAIL_TEMPLATE;
    const expectedVersion = detail.version;
    const locked = { code: "FORBIDDEN", reasonCode: "MAIL_TEMPLATE_LOCKED" };
    const content = { format: "text" as const, subject: "Customised", bodyText: "Customised {{code}}" };
    await expect(mod.saveDraft(admin, { templateKey, expectedVersion, ...content })).rejects.toMatchObject(locked);
    await expect(mod.publish(admin, { templateKey, expectedVersion })).rejects.toMatchObject(locked);
    await expect(mod.resetToDefault(admin, { templateKey, expectedVersion })).rejects.toMatchObject(locked);
    await expect(mod.restoreVersion(admin, { templateKey, expectedVersion, versionNumber: 1 })).rejects.toMatchObject(locked);
    await expect(mod.preview(admin, {
      templateKey, ...content, declaredVars: detail.declaredVars, sampleVars: { code: "[sample]" },
    })).rejects.toMatchObject(locked);
    for (const source of [undefined, "system_default", "published", "working_draft"] as const) {
      await expect(mod.sendTestToMe(admin, { templateKey, ...(source ? { source } : {}) })).rejects.toMatchObject(locked);
    }
    expect(enqueued).toHaveLength(0);
    const [row] = await tdb.db.select().from(mailTemplates).where(eqKey(templateKey));
    expect(row!.version).toBe(expectedVersion);

    const denials = h.audit.events.filter((e) => e.eventName === "authz.mail_templates.denied");
    expect(denials.length).toBeGreaterThanOrEqual(5);
    for (const event of denials) {
      expect(event.reasonCode).toBe("MAIL_TEMPLATE_LOCKED");
      const serialised = JSON.stringify(event);
      expect(serialised).not.toContain("Zeus");
      expect(serialised).not.toContain("example.test");
      expect(containsSixDigitCode(serialised)).toBe(false);
    }
  });

  it("is excluded from the automation template picker and refused by the automation action config", async () => {
    const { items } = await mod.listForAutomations(admin);
    expect(items.some((t) => t.templateKey === EMAIL_CODE_MAIL_TEMPLATE)).toBe(false);
    expect(items.some((t) => t.templateKey === "auth.password_reset")).toBe(true);
    const parsed = sendTemplateActionConfigSchema.safeParse({
      templateKey: EMAIL_CODE_MAIL_TEMPLATE, recipientMode: "trigger", recipientKey: "customer",
    });
    expect(parsed.success).toBe(false);
  });

  it("is not offered to phase actions", async () => {
    const options = await mod.listForPhaseActions(admin);
    expect(options.some((t) => t.templateKey === EMAIL_CODE_MAIL_TEMPLATE)).toBe(false);
  });
});
