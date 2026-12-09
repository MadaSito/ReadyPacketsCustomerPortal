/** Increment 14 assurance: real HTTP, router, template catalogue, encrypted outbox and worker. */
import { desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { MAIL_BRAND_FONT_PATHS, MAIL_BRAND_LOGO_PATHS } from "../../shared/brand.js";
import { EMAIL_CODE_MAIL_TEMPLATE } from "../../shared/emailCodeMail.js";
import { MAIL_BRANDING_DEFAULT, type MailBranding } from "../../shared/mailBranding.js";
import { ulid } from "../../server/core/ids.js";
import { users } from "../../server/modules/identity/schema.js";
import type { SmtpSendInput } from "../../server/modules/integrations/smtp.js";
import { mailEngineFor } from "../../server/modules/jobs/mail.js";
import { MAIL_BRANDING_TEST_TEMPLATE } from "../../server/modules/jobs/mailBrandingSamples.js";
import { enqueuePolicyNoticeMail } from "../../server/modules/jobs/policyNoticeJobs.js";
import { enqueuePaymentReceipt, RECEIPT_PDF_MAX_BYTES } from "../../server/modules/jobs/receiptMail.js";
import { mailOutbox } from "../../server/modules/jobs/schema.js";
import { SEND_TEMPLATE_AUTOMATION_ACTION } from "../../server/modules/mailTemplates/automationAction.js";
import { buildSystemTemplateMetadata } from "../../server/modules/mailTemplates/systemCatalogue.js";
import { setLogSink } from "../../server/observability/logger.js";
import { RATE_LIMIT_BOUNDS } from "../../server/security/rateLimiter.js";
import { ROLE_CAPABILITIES, type Capability } from "../../shared/capabilities.js";
import { STEP_UP_MAX_AGE_MS } from "../../server/trpc/trpc.js";
import {
  Browser, bootstrapAdmin, createSystem, enrolTotp, nextTotpStep, registerCustomer, stepUp, STRONG_PASSWORD, totpCode,
  type ReadyAdmin, type ReadyCustomer, type System,
} from "./harness.js";

const key = "jobs.mail.branding";
const legalName = "Ready Packets Consulting LLC";
const testCustomer = "zeus.branding@example.test";
const privateMarker = "Synthetic Credential Canary 154";
const fallbackSubject = "Synthetic forced renderer failure";
let failPrimaryReset = false;
let sys: System;
let admin: ReadyAdmin;
let customer: ReadyCustomer;
let recipientUserId: number;
let stopLogs: (() => void) | undefined;
const messages: SmtpSendInput[] = [];
const logs: string[] = [];

// Inject a deterministic failure for one synthetic template without mocking the sanitizer or outbox.
vi.mock(import("../../server/modules/mailTemplates/brandLayout.js"), async (load) => {
  const actual = await load();
  return {
    ...actual,
    renderBrandedMail(input: Parameters<typeof actual.renderBrandedMail>[0]) {
      if (input.subject === fallbackSubject || (failPrimaryReset && input.text.includes("synthetic-redaction-canary"))) {
        throw new Error(privateMarker);
      }
      return actual.renderBrandedMail(input);
    },
  };
});

function assertShell(mail: Pick<SmtpSendInput, "text" | "html">, label: string) {
  expect(mail.html.split('data-rp-mail-shell="v1"').length === 2, `${label}: exactly one shell marker`).toBe(true);
  expect(mail.html.split('class="rp-footer rp-pad"').length === 2 && mail.html.includes(legalName), `${label}: exactly one legal footer`).toBe(true);
  expect(mail.html.includes('role="presentation"'), `${label}: presentation layout`).toBe(true);
  expect(mail.text.includes(`\n-- \n${legalName}`), `${label}: plain-text signature`).toBe(true);
}
function assertButton(mail: Pick<SmtpSendInput, "html">, label: string) {
  expect(/(?:bgcolor="#137568"|background-color:#137568;)/iu.test(mail.html), `${label}: CTA colour`).toBe(true);
}
const setting = (branding: MailBranding) => sys.container.services.settings.set(key, branding);
const enableCapture = (enabled: boolean) => sys.container.services.settings.set("jobs.mail.capture", enabled);
const elevate = async () => { Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret)); };
const latest = (template: string) => sys.t.db.select().from(mailOutbox)
  .where(eq(mailOutbox.template, template)).orderBy(desc(mailOutbox.id)).limit(1).then(([row]) => row);

async function delivered(run: () => Promise<unknown>, count = 1, label = "mail") {
  const from = messages.length;
  await run();
  await sys.drainJobs();
  const sent = messages.slice(from);
  expect(sent.length, `${label}: transport delivery count`).toBe(count);
  return sent;
}

beforeAll(async () => {
  stopLogs = setLogSink({ write: (_level, line) => logs.push(line) });
  sys = await createSystem({ logLevel: "debug" });
  admin = await bootstrapAdmin(sys, "branding-admin@example.test");
  customer = await registerCustomer(sys, testCustomer, "Zeus Greene");
  const recipient = await sys.container.services.identity.findUserIdByEmail(customer.email);
  if (!recipient) throw new Error("Missing synthetic recipient");
  recipientUserId = recipient.userId;
  const { smtp } = sys.container.services.integrations;
  vi.spyOn(smtp, "getReadiness").mockResolvedValue({
    enabled: true, configured: true, verified: true, ready: true, state: "configured", summary: "Synthetic SMTP port",
  });
  vi.spyOn(smtp, "send").mockImplementation(async (input) => {
    messages.push(input);
    return { outcome: "accepted" };
  });
  await sys.container.services.settings.set("jobs.mail.sender", {
    fromAddress: "outbound.branding@example.test", fromName: "ReadyPackets", replyToAddress: "",
  });
  await enableCapture(false);
}, 120_000);

afterAll(async () => {
  try { await sys?.close(); } finally { stopLogs?.(); vi.restoreAllMocks(); }
});

it("wraps every registered shipped template once by default, without changing its subject", async () => {
  const { mailer, jobAdmin } = sys.container.services;
  const catalogue = jobAdmin.getBuiltinMailTemplates();
  expect(catalogue.length).toBeGreaterThan(15);
  const origin = sys.config.canonicalOrigin;
  for (const [index, template] of catalogue.entries()) {
    const meta = buildSystemTemplateMetadata(template);
    const vars = Object.fromEntries(meta.declaredVars.map(({ name, sampleValue }) => [name, sampleValue]));
    for (const [name, value] of Object.entries(vars)) {
      if (/^https?:\/\//u.test(value)) vars[name] = new URL("/sign-in", origin).href;
    }
    // Both have dedicated production enqueue paths tested below. Audit verification cannot be enqueued directly.
    // Increment 17 (R4): the e-mail code has only the guarded enqueueEmailCode path; the direct refusal is asserted below.
    if (template.key === "payment_receipt" || template.key === "jobs.mail.verify_audit_copy"
      || template.key === EMAIL_CODE_MAIL_TEMPLATE) continue;
    const [mail] = await delivered(() => mailer.enqueue({
      template: template.key, to: { userId: recipientUserId }, vars, idempotencyKey: `branding-catalogue-${index}`,
    }), 1, template.key);
    assertShell(mail!, template.key);
    expect(mail!.subject === template.subject(vars), `${template.key}: subject unchanged`).toBe(true);
    expect(mail!.html.includes(`src="${origin}/${MAIL_BRAND_LOGO_PATHS.dark}"`), `${template.key}: canonical linked logo`).toBe(true);
    const usesHostedFonts = Object.values(MAIL_BRAND_FONT_PATHS).every((path) => mail!.html.includes(`${origin}/${path}`));
    expect(usesHostedFonts, `${template.key}: canonical company font`).toBe(true);
    expect((await latest(template.key))?.state).toBe("accepted");
  }
}, 120_000);

it("refuses a direct enqueue of the e-mail code template and queues nothing (increment 17, R4)", async () => {
  const { mailer } = sys.container.services;
  const before = (await latest(EMAIL_CODE_MAIL_TEMPLATE))?.id;
  await expect(mailer.enqueue({
    template: EMAIL_CODE_MAIL_TEMPLATE, to: { userId: recipientUserId },
    vars: { name: "Zeus Greene", code: "CODE-PLACEHOLDER", minutes: "10" }, idempotencyKey: "branding-email-code-direct",
  })).rejects.toMatchObject({ reasonCode: "INVALID_MAIL_INPUT" });
  expect((await latest(EMAIL_CODE_MAIL_TEMPLATE))?.id).toBe(before);
});

it("brands receipt link and text with and without a PDF, and brands the policy mail helper's output", async () => {
  const { mailer } = sys.container.services;
  for (const attached of [true, false]) {
    const [mail] = await delivered(() => enqueuePaymentReceipt(mailer, {
      receiptPublicId: ulid(), recipientUserId, receiptNumber: "RPR-2026-000001",
      orderReference: "RP-000123", projectName: "Ice Queen",
      pdf: attached ? Buffer.from("%PDF-1.4\n% synthetic fixture\n%%EOF") : Buffer.alloc(RECEIPT_PDF_MAX_BYTES + 1),
    }));
    assertShell(mail!, "receipt");
    assertButton(mail!, "receipt");
    expect((mail!.attachments?.length ?? 0) === Number(attached)).toBe(true);
    expect(mail!.html.includes("Open Receipts in ReadyPackets")).toBe(true);
  }
  const [notice] = await delivered(() => enqueuePolicyNoticeMail(mailer, {
    kind: "update", policyVersionPublicId: ulid(), recipientUserId, policyTitle: "Synthetic policy",
    portalUrl: new URL("/policies", sys.config.canonicalOrigin).href,
  }));
  assertShell(notice!, "policy update");
  assertButton(notice!, "policy update");
});

it("brands a published HTML override, a custom template, the template test and the automation action", async () => {
  await elevate();
  const origin = sys.config.canonicalOrigin;
  const override = "orders.phase_update";
  const { version } = Browser.ok(await admin.browser.query<{ version: number }>("mailTemplates.get", { templateKey: override }));
  const draft = Browser.ok(await admin.browser.mutate<{ version: number }>("mailTemplates.saveDraft", {
    templateKey: override, expectedVersion: version, format: "html", subject: "Synthetic override",
    bodyHtml: '<p>Order {{reference}}</p><p><a href="{{link}}" data-rp-button="primary">Open order</a></p>',
    deriveTextFromHtml: true,
  }));
  Browser.ok(await admin.browser.mutate("mailTemplates.publish", { templateKey: override, expectedVersion: draft.version }));
  const custom = "custom.branding_fixture";
  const declaredVars = [{ name: "order_link", label: "Order link", required: true, sampleValue: new URL("/orders", origin).href }];
  const customContent = { format: "html", subject: "Synthetic custom notice",
    bodyHtml: '<p>Synthetic custom template body.</p><p><a href="{{order_link}}" data-rp-button="primary">Open order</a></p>',
    deriveTextFromHtml: true, declaredVars };
  const created = Browser.ok(await admin.browser.mutate<{ version: number }>("mailTemplates.createCustom", {
    ...customContent, templateKey: custom, name: "Synthetic branded custom template", category: "automation",
  }));
  Browser.ok(await admin.browser.mutate("mailTemplates.publish", { templateKey: custom, expectedVersion: created.version }));
  const cases: { template: string; subject: string; vars: Record<string, string> }[] = [
    { template: override, subject: "Synthetic override", vars: { reference: "RP-000123", link: new URL("/orders", origin).href } },
    { template: custom, subject: "Synthetic custom notice", vars: { order_link: new URL("/orders", origin).href } },
  ];
  for (const { template, subject, vars } of cases) {
    const [mail] = await delivered(() => sys.container.services.mailer.enqueue({
      template, to: { userId: recipientUserId }, vars, idempotencyKey: `branding-published-${template}`,
    }));
    assertShell(mail!, template);
    assertButton(mail!, template);
    expect(mail!.subject === subject).toBe(true);
  }
  const [sendTest] = await delivered(async () => {
    Browser.ok(await admin.browser.mutate("mailTemplates.sendTestToMe", { templateKey: custom, source: "published" }));
  });
  assertShell(sendTest!, "template send test");
  expect(sendTest!.subject === "[TEST] Synthetic custom notice").toBe(true);
  expect(sendTest!.to === admin.email).toBe(true);
  const services = sys.container.services;
  const runPublicId = ulid();
  const [automated] = await delivered(async () => {
    const config = SEND_TEMPLATE_AUTOMATION_ACTION.configSchema.parse({ templateKey: custom, recipientMode: "trigger", recipientKey: "actor" });
    const result = await SEND_TEMPLATE_AUTOMATION_ACTION.run({
      config, automationPublicId: ulid(), automationVersion: 1, runPublicId, stepIndex: 0, stepKey: "synthetic_email",
      idempotencyKey: `auto:${runPublicId}:step:synthetic_email`, correlationId: `automation:${runPublicId}`,
      triggerMode: "event", triggerKey: "order.created", triggerEventId: ulid(), secrets: {},
      fields: { order_link: new URL("/orders", origin).href }, recipients: { actor: [recipientUserId] },
      orderPublicId: null, filePublicId: null, staffOnlyTrigger: false, dryRun: false, assertStillOwned: async () => {},
      signal: new AbortController().signal, deps: { ...services, db: sys.t.db, services },
    });
    expect(result.outcome).toBe("completed");
  });
  assertShell(automated!, "automation template");
  assertButton(automated!, "automation template");
  expect(automated!.subject === "Synthetic custom notice" && automated!.to === testCustomer).toBe(true);
  expect((await latest(custom))?.correlationId === `automation:${runPublicId}`).toBe(true);
}, 60_000);

it("uses the same inert authenticated frame for the template editor", async () => {
  await elevate();
  const request = () => admin.browser.mutate<{ previewId: string }>("mailTemplates.preview", {
    format: "html", subject: "Synthetic editor preview", declaredVars: [],
    bodyHtml: `<p><a href="${new URL("/orders", sys.config.canonicalOrigin).href}" data-rp-button="primary">Open order</a></p>`,
    deriveTextFromHtml: true,
  });
  const { previewId } = Browser.ok(await request());
  expect(typeof previewId === "string" && /^[A-Za-z0-9_-]{32}$/u.test(previewId), "editor preview reference").toBe(true);
  const preview = await getPreview(admin.browser, previewId);
  expect(preview.status).toBe(200);
  assertInertPreview(preview.text);
  expect((await getPreview(customer.browser, previewId)).status).toBe(404);
  try {
    await setting({ ...MAIL_BRANDING_DEFAULT, enabled: false });
    const disabled = Browser.ok(await request());
    const frame = await getPreview(admin.browser, disabled.previewId);
    expect(frame.status).toBe(200);
    expect(!frame.text.includes('data-rp-mail-shell="v1"') && !/\bhref\s*=|@font-face/iu.test(frame.text)).toBe(true);
  } finally { await setting(MAIL_BRANDING_DEFAULT); }
});

it("brands the audit verification message, redacted audit copy and retained redacted content independently", async () => {
  const settings = sys.container.services.settings;
  const auditAddress = "audit.branding@example.test";
  await elevate();
  await settings.set("jobs.mail.audit_copy", { enabled: true, address: auditAddress });
  await settings.set("jobs.mail.retain_content", true);
  try {
    const [proof] = await delivered(async () => {
      Browser.ok(await admin.browser.mutate("jobs.mail.auditCopy.requestVerification"));
    });
    assertShell(proof!, "audit mailbox verification");
    const code = proof!.text.split("\n").find((line) => /^[a-zA-Z0-9_-]{22}$/u.test(line));
    if (!code) throw new Error("Missing audit mailbox verification fixture");
    const result = await admin.browser.mutate<{ verified: boolean }>("jobs.mail.auditCopy.confirmVerification", { code });
    expect(result.status).toBe(200);
    expect(result.data?.verified).toBe(true);
    const enqueueReset = (idempotencyKey: string) => sys.container.services.mailer.enqueue({
      template: "auth.password_reset", to: { userId: recipientUserId },
      vars: { link: new URL("/reset-password?token=synthetic-redaction-canary", sys.config.canonicalOrigin).href },
      idempotencyKey,
    });
    const [primary, copy] = await delivered(() => enqueueReset("branding-audit-copy"), 2);
    assertShell(primary!, "audit recording primary");
    assertShell(copy!, "redacted audit copy");
    expect(copy!.to === auditAddress && primary!.to === testCustomer).toBe(true);
    expect(primary!.text.includes("synthetic-redaction-canary")).toBe(true);
    expect(!copy!.text.includes("synthetic-redaction-canary") && !copy!.html.includes("synthetic-redaction-canary")).toBe(true);
    expect(copy!.text.includes("[REDACTED]")).toBe(true);
    const row = await latest("auth.password_reset");
    if (!row) throw new Error("Missing retained outbox fixture");
    const retained = Browser.ok(await admin.browser.mutate<{ html: string; text: string }>("jobs.mail.content", { publicId: row.publicId }));
    assertShell(retained, "retained redacted content");
    expect(!retained.html.includes("synthetic-redaction-canary") && !retained.text.includes("synthetic-redaction-canary")).toBe(true);

    failPrimaryReset = true;
    try {
      const [legacy, maskedCopy] = await delivered(() => enqueueReset("branding-audit-fallback"), 2);
      expect(!legacy!.html.includes('data-rp-mail-shell="v1"') && legacy!.text.includes("synthetic-redaction-canary")).toBe(true);
      assertShell(maskedCopy!, "masked copy after primary renderer failure");
      expect(!maskedCopy!.html.includes("synthetic-redaction-canary") && !maskedCopy!.text.includes("synthetic-redaction-canary")).toBe(true);
    } finally { failPrimaryReset = false; }

    const receiptFixtures = ["RPR-2026-000006", "RP-SYNTHETIC-PRIVATE", "Synthetic Receipt Private Project"];
    const pdf = Buffer.from("%PDF-1.4\n% synthetic retained-mail fixture\n%%EOF");
    const [actualReceipt, redactedReceipt] = await delivered(() => enqueuePaymentReceipt(sys.container.services.mailer, {
      receiptPublicId: ulid(), recipientUserId, receiptNumber: receiptFixtures[0]!,
      orderReference: receiptFixtures[1]!, projectName: receiptFixtures[2]!, pdf,
    }), 2);
    expect(actualReceipt!.attachments?.length).toBe(1);
    expect(redactedReceipt!.attachments?.length ?? 0).toBe(0);
    assertShell(redactedReceipt!, "redacted receipt");
    const receipt = await latest("payment_receipt");
    if (!receipt) throw new Error("Missing retained receipt fixture");
    const retainedReceipt = Browser.ok(await admin.browser.mutate<{ html: string; text: string }>("jobs.mail.content", { publicId: receipt.publicId }));
    const privateBytes = [...receiptFixtures, pdf.toString(), pdf.toString("base64")];
    expect(privateBytes.some((value) => [redactedReceipt!.html, redactedReceipt!.text, JSON.stringify(retainedReceipt)]
      .some((content) => content.includes(value)))).toBe(false);
  } finally {
    await settings.set("jobs.mail.audit_copy", { enabled: false, address: "" });
    await settings.set("jobs.mail.retain_content", false);
  }
});

it("brands development capture but never captures real receipt content or attachment bytes", async () => {
  const mailer = sys.container.services.mailer;
  const engine = mailEngineFor(mailer);
  if (!engine) throw new Error("Missing mail engine");
  const before = messages.length;
  await enableCapture(true);
  try {
    await mailer.enqueue({ template: "orders.phase_update", to: { userId: recipientUserId },
      vars: { reference: "RP-000123", link: new URL("/orders", sys.config.canonicalOrigin).href }, idempotencyKey: "branding-captured-mail" });
    await enqueuePaymentReceipt(mailer, {
      receiptPublicId: ulid(), recipientUserId, receiptNumber: "RPR-2026-000009",
      pdf: Buffer.from("%PDF-1.4\n% synthetic fixture\n%%EOF"),
    });
    await sys.drainJobs();
    for (const key of ["orders.phase_update", "payment_receipt"]) {
      const row = await latest(key);
      if (!row) throw new Error("Missing capture fixture");
      const capture = await sys.t.db.transaction((tx) => engine.viewCapture(tx, row.publicId));
      expect(typeof capture.html).toBe("string");
      expect(capture.html?.includes('data-rp-mail-shell="v1"')).toBe(true);
      expect(capture.text.includes(`\n-- \n${legalName}`)).toBe(false);
      if (key === "payment_receipt") {
        expect(capture.text.includes("Receipt attachment omitted")).toBe(true);
        expect(!JSON.stringify(capture).includes("RPR-2026-000009") && !Object.hasOwn(capture, "attachments")).toBe(true);
      }
    }
    expect(messages.length).toBe(before);
  } finally { await enableCapture(false); }
});

it("preserves pre-increment delivery bytes when off and fails open without logging content", async () => {
  const { mailer } = sys.container.services;
  const message = "Synthetic example.\n\nAnother line.";
  // Independently pinned from the pre-branding delivery envelope, not from the current renderer.
  const legacyHtml = '<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body><p>Synthetic example.</p><p>Another line.</p></body></html>';
  mailer.registerTemplate({ key: "assurance.branding_fallback", vars: [], subject: () => fallbackSubject, text: () => message });
  const enqueue = (idempotencyKey: string) => mailer.enqueue({ template: "assurance.branding_fallback", to: { userId: recipientUserId },
    vars: {}, idempotencyKey });
  try {
    await setting({ ...MAIL_BRANDING_DEFAULT, enabled: false });
    const [off] = await delivered(() => enqueue("branding-disabled"));
    expect(off!.subject === fallbackSubject && off!.text === message && off!.html === legacyHtml).toBe(true);
    await setting(MAIL_BRANDING_DEFAULT);
    const logStart = logs.length;
    const [fallback] = await delivered(() => enqueue("branding-render-failure"));
    expect(fallback!.subject === off!.subject && fallback!.text === off!.text && fallback!.html === off!.html).toBe(true);
    const newLogs = logs.slice(logStart);
    expect(newLogs.some((line) => line.includes("mail.branding.fallback") && line.includes("MAIL_BRANDING_RENDER_FAILED"))).toBe(true);
    expect(newLogs.some((line) => line.includes(privateMarker) || line.includes(testCustomer) || line.includes(fallbackSubject))).toBe(false);
    expect((await latest("assurance.branding_fallback"))?.state).toBe("accepted");
  } finally { await setting(MAIL_BRANDING_DEFAULT); }
});

it("uses the saved logo mode for delivery without adding a normal attachment", async () => {
  const enqueue = (idempotencyKey: string) => sys.container.services.mailer.enqueue({
    template: "orders.phase_update", to: { userId: recipientUserId },
    vars: { reference: "RP-000123", link: new URL("/orders", sys.config.canonicalOrigin).href }, idempotencyKey,
  });
  try {
    await setting({ ...MAIL_BRANDING_DEFAULT, logoDelivery: "none", fontFamily: "system", loadWebFont: false });
    const [none] = await delivered(() => enqueue("branding-no-logo"));
    assertShell(none!, "wordmark delivery");
    expect(/<img\b|@font-face/iu.test(none!.html)).toBe(false);
    expect(none!.inlineImages?.length ?? 0).toBe(0);
    await setting({ ...MAIL_BRANDING_DEFAULT, logoDelivery: "embedded", headerStyle: "light" });
    const [embedded] = await delivered(() => enqueue("branding-embedded-logo"));
    assertShell(embedded!, "CID delivery");
    expect(embedded!.html.includes('src="cid:logo@brand.readypackets"')).toBe(true);
    expect(embedded!.inlineImages?.map(({ cid, contentType, content }) => [cid, contentType, content.byteLength > 0 && content.byteLength <= 64 * 1024]))
      .toEqual([["logo@brand.readypackets", "image/png", true]]);
    expect(embedded!.attachments?.length ?? 0).toBe(0);
  } finally { await setting(MAIL_BRANDING_DEFAULT); }
});

const requestPreview = (browser: Browser, branding: MailBranding = MAIL_BRANDING_DEFAULT) =>
  browser.mutate<{ previewId: string }>("jobs.mail.branding.preview", { branding, sample: "button" });
const getPreview = (browser: Browser, id: string) => browser.raw("get", `/api/mail/preview/${id}`);
const sendTest = (browser: Browser) => browser.mutate("jobs.mail.branding.sendTest", { sample: "button" });
async function signInAdminSession() {
  const browser = sys.browser();
  Browser.ok(await browser.mutate("identity.signIn", { email: admin.email, password: admin.password }));
  nextTotpStep(sys.clock);
  Browser.ok(await browser.mutate("assurance.challenge", { method: "totp", code: totpCode(admin.secret, sys.clock) }));
  Browser.ok(await stepUp(sys, browser, admin.password, admin.secret));
  return browser;
}
function assertInertPreview(html: string) {
  expect(html.includes('data-rp-mail-shell="v1"')).toBe(true);
  expect(/\bhref\s*=|@font-face|(?:src|url)\s*[=(]\s*["']?https?:/iu.test(html)).toBe(false);
}

it("updates branding through the existing guarded settings API without putting footer values into audit", async () => {
  const list = async () => Browser.ok(await admin.browser.query<{ key: string; version: number }[]>(
    "platform.admin.settings.list", { group: "mail" },
  ));
  const stored = (await list()).find((view) => view.key === key);
  if (!stored) throw new Error("Missing branding setting");
  await elevate();
  const branding = { ...MAIL_BRANDING_DEFAULT, footerNote: "Synthetic non-auditable footer", supportEmail: "branding-support@example.test" };
  const update = () => admin.browser.mutate("platform.admin.settings.update", { key, value: branding, expectedVersion: stored.version });
  const adminGrants = ROLE_CAPABILITIES.admin as Set<Capability>;
  try {
    expect(adminGrants.delete("mail.manage")).toBe(true);
    const forbidden = await update();
    expect(forbidden.status).toBe(403);
    expect(forbidden.error?.safe.reasonCode).toBe("ROLE_NOT_PERMITTED");
  } finally { adminGrants.add("mail.manage"); }
  try {
    const result = await update();
    Browser.ok(result);
    expect((await list()).find((view) => view.key === key)?.version).toBe(stored.version + 1);
    const audit = await sys.audit({ requestId: result.requestId, eventName: "platform.setting.changed" });
    expect(audit.length).toBe(1);
    const evidence = JSON.stringify(audit);
    expect(evidence.includes(key) && !evidence.includes(branding.footerNote) && !evidence.includes(branding.supportEmail)).toBe(true);
  } finally { await setting(MAIL_BRANDING_DEFAULT); }
});

it("authorizes a dedicated preview for the creating session only and expires it without a settings write", async () => {
  await elevate();
  const preview = Browser.ok(await requestPreview(admin.browser, { ...MAIL_BRANDING_DEFAULT, footerNote: "Synthetic preview only" }));
  const frame = await getPreview(admin.browser, preview.previewId);
  expect(frame.status).toBe(200);
  expect(frame.headers["content-type"]).toMatch(/^text\/html\b/u);
  expect(frame.headers["cache-control"]).toContain("no-store");
  expect(frame.headers["x-content-type-options"]).toBe("nosniff");
  expect(frame.headers["referrer-policy"]).toBe("no-referrer");
  for (const directive of ["sandbox", "default-src 'none'", "img-src data:", "style-src 'unsafe-inline'", "base-uri 'none'",
    "form-action 'none'", "frame-ancestors 'self'"]) {
    expect(String(frame.headers["content-security-policy"]).split(";").map((part) => part.trim())).toContain(directive);
  }
  assertInertPreview(frame.text);
  expect(frame.text.includes('src="data:image/png;base64,')).toBe(true);
  expect(frame.text.includes("Synthetic preview only")).toBe(true);
  const secondSession = await signInAdminSession();
  const foreign = await getPreview(secondSession, preview.previewId);
  expect(foreign.status).toBe(404);
  expect(foreign.text.includes("Synthetic preview only")).toBe(false);
  for (const browser of [customer.browser, sys.browser()]) {
    const denied = await getPreview(browser, preview.previewId);
    expect(denied.status).toBe(404);
    expect(denied.text === foreign.text).toBe(true);
  }
  const adminGrants = ROLE_CAPABILITIES.admin as Set<Capability>;
  try {
    expect(adminGrants.delete("mail.manage")).toBe(true);
    const denied = await getPreview(admin.browser, preview.previewId);
    expect(denied.status).toBe(404);
    expect(denied.text === foreign.text).toBe(true);
  } finally { adminGrants.add("mail.manage"); }
  sys.clock.advance(90_000);
  const expired = await getPreview(admin.browser, preview.previewId);
  expect(expired.status).toBe(404);
  expect(expired.text === foreign.text).toBe(true);
  const [mail] = await delivered(async () => { Browser.ok(await sendTest(admin.browser)); });
  assertShell(mail!, "branding send test");
  expect(mail!.to === admin.email && /^\[TEST\]/u.test(mail!.subject)).toBe(true);
  assertButton(mail!, "branding send test");
  expect(mail!.html.includes("Synthetic preview only")).toBe(false);
});

it("rejects customers, staff, pending-session admins and stale step-up; live sendTest is rate-limited", async () => {
  const staffEmail = "branding-staff@example.test";
  await sys.t.db.transaction((tx) => sys.container.services.identity.provisionLocalAccount({
    email: staffEmail, name: "Synthetic Staff", role: "staff", password: STRONG_PASSWORD, mustChangePassword: false,
  }, { tx, reason: "demo_seed" }));
  const staff = sys.browser();
  Browser.ok(await staff.mutate("identity.signIn", { email: staffEmail, password: STRONG_PASSWORD }));
  await enrolTotp(sys, staff);
  const pending = sys.browser();
  Browser.ok(await pending.mutate("identity.signIn", { email: admin.email, password: admin.password }));
  const before = messages.length;
  const previousMailId = (await latest(MAIL_BRANDING_TEST_TEMPLATE))?.publicId;
  for (const mutation of [requestPreview, sendTest]) {
    for (const browser of [customer.browser, staff]) {
      const forbidden = await mutation(browser);
      expect(forbidden.status).toBe(403);
      expect(forbidden.error?.safe.reasonCode).toBe("ROLE_NOT_PERMITTED");
    }
    const remediation = await mutation(pending);
    expect(remediation.status).toBe(403);
    expect(remediation.error?.safe.reasonCode).toBe("ACCOUNT_STEP_PENDING");
  }
  const adminGrants = ROLE_CAPABILITIES.admin as Set<Capability>;
  try {
    expect(adminGrants.delete("mail.manage")).toBe(true);
    for (const mutation of [requestPreview, sendTest]) {
      const denied = await mutation(admin.browser);
      expect(denied.status).toBe(403);
      expect(denied.error?.safe.reasonCode).toBe("CAPABILITY_NOT_GRANTED");
    }
  } finally { adminGrants.add("mail.manage"); }
  sys.clock.advance(STEP_UP_MAX_AGE_MS + 1);
  for (const mutation of [requestPreview, sendTest]) {
    const stale = await mutation(admin.browser);
    expect(stale.status).toBe(403);
    expect(stale.error?.safe.domainCode).toBe("STEP_UP_REQUIRED");
  }
  await sys.drainJobs();
  expect(messages.length).toBe(before);

  const secondSession = await signInAdminSession();
  await elevate();
  const settings = sys.container.services.settings;
  const filter = eq(users.publicId, admin.publicId);
  const [actor] = await sys.t.db.select({ verifiedAt: users.emailVerifiedAt }).from(users).where(filter).limit(1);
  if (!actor?.verifiedAt) throw new Error("Missing verified admin fixture");
  await sys.t.db.update(users).set({ emailVerifiedAt: null }).where(filter);
  try {
    const unverified = await sendTest(admin.browser);
    expect(unverified.status).toBe(403);
    expect(unverified.error?.safe.reasonCode).toBe("ACCOUNT_STEP_PENDING");
    await sys.drainJobs();
    expect(messages.length).toBe(before);
    expect((await latest(MAIL_BRANDING_TEST_TEMPLATE))?.publicId).toBe(previousMailId);
  } finally { await sys.t.db.update(users).set({ emailVerifiedAt: actor.verifiedAt }).where(filter); }
  // Refill budgets after the unverified-address probe.
  sys.clock.advance(60_001);
  const maxRequests = RATE_LIMIT_BOUNDS.expensive.min;
  await settings.set("http.rate_limit.expensive", { maxRequests, windowSeconds: 60 });
  try {
    const mail = await delivered(async () => {
      for (let i = 0; i < maxRequests; i += 1) Browser.ok(await sendTest(admin.browser));
      const limited = await sendTest(admin.browser);
      expect(limited.status).toBe(429);
      // The second session has its own procedure budget. The user's separate budget still denies it.
      const actorLimited = await sendTest(secondSession);
      expect(actorLimited.status).toBe(429);
      expect(actorLimited.error?.safe.reasonCode).toBe("MAIL_TEST_RATE_LIMITED");
    }, maxRequests);
    expect(mail.every(({ to }) => to === admin.email)).toBe(true);
  } finally { await settings.set("http.rate_limit.expensive", { maxRequests: 100_000, windowSeconds: 60 }); }
}, 60_000);
