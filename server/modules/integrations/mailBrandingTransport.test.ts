/**
 * Increment 14 D5 / Amendment A5 tests for SMTP and Microsoft Graph inline brand images,
 * bidirectional CID binding, size caps (including inline-only and test sends), and
 * fail-open branded connection-test messages.
 */
import path from "node:path";
import { eq } from "drizzle-orm";
import nodemailer from "nodemailer";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MAIL_BRAND_LOGO_PATHS } from "../../../shared/brand.js";
import * as brandLogoModule from "../../core/brandLogo.js";
import { loadAllowlistedBrandPng } from "../../core/brandLogo.js";
import type { SessionPrincipal } from "../../core/types.js";
import { brandMailContent } from "../jobs/mailBranding.js";
import { MAX_MAIL_INLINE_IMAGE_BYTES, type MailInlineImage, type MailTransport } from "../jobs/mailPorts.js";
import "../jobs/mailSettings.js";
import { MAIL_LOGO_CID, MAIL_SHELL_MARKER } from "../mailTemplates/brandLayout.js";
import {
  MAX_RENDERED_HTML_BYTES,
  MAX_TEXT_BODY_LENGTH,
  escapeHtmlText,
  wrapDeliveryHtmlDocument,
} from "../mailTemplates/sanitizer.js";
import { platformSettings } from "../platform/schema.js";
import { createSettingsStore } from "../platform/settingsStore.js";
import {
  createTestDeps,
  fakePrincipal,
  withTestRequest,
  type TestHarness,
} from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import {
  createIntegrationsModule,
  type EgressFetchResponse,
} from "./index.js";
import {
  ALLOWLISTED_MAIL_LOGO_FILENAMES,
  GRAPH_SENDMAIL_MAX_JSON_BYTES,
  MAIL_EMBEDDED_LOGO_SRC,
  MAX_TRANSPORT_HTML_CHARS,
  MAX_TRANSPORT_HTML_UTF8_BYTES,
  MAX_TRANSPORT_TEXT_CHARS,
  SERVER_OWNED_HTML_APPENDIX_ALLOWANCE,
  validateOutboundMailParts,
} from "./mailBrandingTransport.js";
import {
  integrationEgressAllowlist,
  integrationProviderChecks,
  integrationWebhookEvents,
} from "./schema.js";
import {
  createHardenedNodemailerOptions,
  type SmtpTransportMessage,
} from "./smtp.js";

const TENANT_GUID = "11111111-2222-4333-8444-555555555555";
const CLIENT_GUID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const SYNTHETIC_GRAPH_SECRET = "synthetic-graph-secret-0123456789";
const SYNTHETIC_BEARER = "synthetic-oauth-bearer-token-value";
const DARK_LOGO_BASENAME = path.posix.basename(MAIL_BRAND_LOGO_PATHS.dark);
const LIGHT_LOGO_BASENAME = path.posix.basename(MAIL_BRAND_LOGO_PATHS.light);

function makeValidPngBuffer(targetBytes = 128): Buffer {
  // Minimal valid 8-byte PNG signature + 25-byte IHDR chunk (width=1, height=1, bitDepth=8, colorType=6) + padding
  const headerAndIhdr = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01,
    0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00,
    0x1f, 0x15, 0xc4, 0x89,
  ]);
  if (targetBytes <= headerAndIhdr.byteLength) {
    return headerAndIhdr;
  }
  return Buffer.concat([headerAndIhdr, Buffer.alloc(targetBytes - headerAndIhdr.byteLength, 0x00)]);
}

function makeInlineLogo(overrides: Partial<MailInlineImage> = {}): MailInlineImage {
  const realBytes = loadAllowlistedBrandPng(`/${MAIL_BRAND_LOGO_PATHS.dark}`, {
    maxBytes: MAX_MAIL_INLINE_IMAGE_BYTES,
  });
  return {
    cid: MAIL_LOGO_CID,
    filename: DARK_LOGO_BASENAME,
    contentType: "image/png",
    content: realBytes ?? makeValidPngBuffer(256),
    ...overrides,
  };
}

function makeStepUpAdmin(h: TestHarness): SessionPrincipal {
  const now = h.clock.now();
  return fakePrincipal({
    userId: 1,
    role: "admin",
    state: "full",
    pendingSteps: [],
    mfaVerifiedAt: now,
    stepUpAt: now,
  });
}

describe("increment 14 D5 — SMTP & Microsoft Graph inline brand images, size caps, and branded test sends", () => {
  let tdb: TestDb;
  let h: TestHarness;

  beforeAll(async () => {
    tdb = await createTestDb({
      schema: {
        platformSettings,
        integrationEgressAllowlist,
        integrationProviderChecks,
        integrationWebhookEvents,
      },
    });
  });

  afterAll(async () => {
    await tdb.cleanup();
  });

  beforeEach(async () => {
    await tdb.db.delete(integrationEgressAllowlist);
    await tdb.db.delete(integrationProviderChecks);
    await tdb.db.delete(integrationWebhookEvents);
    await tdb.db.delete(platformSettings);

    h = createTestDeps({ db: tdb.db });
    (h.deps as { config: typeof h.deps.config }).config = {
      ...h.deps.config,
      canonicalOrigin: "https://portal.readypackets.example",
    };
    const settingsStore = createSettingsStore({
      db: tdb.db,
      crypto: h.deps.crypto,
      clock: h.clock,
      logger: h.deps.logger,
      audit: h.audit,
    });
    h.deps.settings = settingsStore;
    h.services.settings = settingsStore;
    (h.services as unknown as { identity: unknown }).identity = {
      getUser: async (userId: number) => ({
        id: userId,
        publicId: "01JADMINUSER00000000000001",
        role: "admin",
        status: "active",
        email: "admin-self@readypackets.example",
        name: "Ops Admin",
        customerRef: null,
        emailVerified: true,
        authSource: "local",
        mustChangePassword: false,
        hasPassword: true,
        createdAt: h.clock.now(),
        version: 1,
      }),
      sessions: { assertCurrent: async (p: SessionPrincipal) => p },
    };
  });

  it("preserves Nodemailer disableFileAccess/disableUrlAccess and validates strict CID <-> PNG invariants", () => {
    expect(GRAPH_SENDMAIL_MAX_JSON_BYTES).toBe(4_000_000);
    expect(ALLOWLISTED_MAIL_LOGO_FILENAMES.has(DARK_LOGO_BASENAME)).toBe(true);
    expect(ALLOWLISTED_MAIL_LOGO_FILENAMES.has(LIGHT_LOGO_BASENAME)).toBe(true);

    const hardened = createHardenedNodemailerOptions({
      host: "93.184.216.34",
      port: 587,
      secure: false,
      requireTLS: true,
      ignoreTLS: false,
      auth: { user: "smtp-user", pass: "synthetic-pass" },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
      tls: { minVersion: "TLSv1.2", rejectUnauthorized: true, servername: "smtp.public-mail.example" },
    });
    expect(hardened.disableFileAccess).toBe(true);
    expect(hardened.disableUrlAccess).toBe(true);

    const validInline = makeInlineLogo();
    const embeddedHtml = `<!doctype html><html><body><img src="cid:${MAIL_LOGO_CID}" width="200" height="60" alt="ReadyPackets"><p>Hello</p></body></html>`;

    expect(
      validateOutboundMailParts({
        text: "Hello",
        html: embeddedHtml,
        inlineImages: [validInline],
      }),
    ).toMatchObject({ ok: true });

    // No cid image without the inline part
    expect(
      validateOutboundMailParts({
        text: "Hello",
        html: embeddedHtml,
      }),
    ).toEqual({ ok: false, reason: "cid_inline_mismatch" });

    // No inline part without the cid image in HTML
    expect(
      validateOutboundMailParts({
        text: "Hello",
        html: "<p>Hello</p>",
        inlineImages: [validInline],
      }),
    ).toEqual({ ok: false, reason: "cid_inline_mismatch" });

    // Foreign or duplicate cid references in HTML are rejected
    expect(
      validateOutboundMailParts({
        text: "Hello",
        html: '<img src="cid:other@brand.readypackets"><p>Hello</p>',
        inlineImages: [validInline],
      }),
    ).toEqual({ ok: false, reason: "invalid_cid_reference" });

    expect(
      validateOutboundMailParts({
        text: "Hello",
        html: `${embeddedHtml}<img src="cid:${MAIL_LOGO_CID}">`,
        inlineImages: [validInline],
      }),
    ).toEqual({ ok: false, reason: "invalid_cid_reference" });

    // Oversized (> 64 KiB), non-PNG bytes, wrong CID, non-allowlisted filename, >1 inline images, and path-like objects are rejected
    expect(
      validateOutboundMailParts({
        text: "Hello",
        html: embeddedHtml,
        inlineImages: [makeInlineLogo({ content: makeValidPngBuffer(MAX_MAIL_INLINE_IMAGE_BYTES + 1) })],
      }),
    ).toEqual({ ok: false, reason: "invalid_inline_images" });

    expect(
      validateOutboundMailParts({
        text: "Hello",
        html: embeddedHtml,
        inlineImages: [makeInlineLogo({ content: Buffer.from("not-a-png-header-at-all-0123456789abcdef") })],
      }),
    ).toEqual({ ok: false, reason: "invalid_inline_images" });

    expect(
      validateOutboundMailParts({
        text: "Hello",
        html: embeddedHtml,
        inlineImages: [makeInlineLogo({ filename: "unapproved-logo.png" })],
      }),
    ).toEqual({ ok: false, reason: "invalid_inline_images" });

    expect(
      validateOutboundMailParts({
        text: "Hello",
        html: embeddedHtml,
        inlineImages: [validInline, validInline],
      }),
    ).toEqual({ ok: false, reason: "invalid_inline_images" });

    expect(
      validateOutboundMailParts({
        text: "Hello",
        html: embeddedHtml,
        inlineImages: [Object.assign({}, validInline, { path: "/etc/passwd" })],
      }),
    ).toEqual({ ok: false, reason: "invalid_inline_images" });
  });

  it("emits exact SMTP MIME and Microsoft Graph JSON shapes for no-inline, inline-only, and regular PDF + inline PNG together", async () => {
    const admin = makeStepUpAdmin(h);
    const capturedSmtpMessages: SmtpTransportMessage[] = [];
    const capturedSmtpMime: string[] = [];
    const capturedGraphBodies: Array<Record<string, unknown>> = [];
    let registeredGraphTransport: MailTransport | null = null;

    const streamMailer = nodemailer.createTransport({
      streamTransport: true,
      buffer: true,
      disableFileAccess: true,
      disableUrlAccess: true,
    });

    const dnsMap = new Map<string, Array<{ address: string; family: 4 | 6 }>>([
      ["smtp.public-mail.example", [{ address: "93.184.216.34", family: 4 }]],
      ["login.microsoftonline.com", [{ address: "40.126.32.10", family: 4 }]],
      ["graph.microsoft.com", [{ address: "20.190.159.2", family: 4 }]],
    ]);

    const mod = createIntegrationsModule(h.deps, {
      egress: {
        dnsLookup: async (host) => {
          const hit = dnsMap.get(host);
          if (!hit) throw new Error(`ENOTFOUND ${host}`);
          return hit;
        },
        httpsRequester: async (_pinned, url, opts): Promise<EgressFetchResponse> => {
          if (url.hostname === "login.microsoftonline.com") {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(
                JSON.stringify({ token_type: "Bearer", expires_in: 3600, access_token: SYNTHETIC_BEARER }),
              ),
            };
          }
          if (url.pathname.endsWith("/sendMail")) {
            capturedGraphBodies.push(JSON.parse(String(opts.body)) as Record<string, unknown>);
            return { status: 202, headers: {}, body: Buffer.alloc(0) };
          }
          return { status: 200, headers: {}, body: Buffer.from("{}") };
        },
      },
      smtpTransportFactory: () => ({
        sendMail: async (msg) => {
          capturedSmtpMessages.push(msg);
          const mimeInfo = await streamMailer.sendMail(msg);
          capturedSmtpMime.push((mimeInfo.message as Buffer).toString("utf8"));
          return { accepted: [msg.to], rejected: [] };
        },
        close: () => {},
      }),
    });

    h.services.integrations = mod;
    (h.services as unknown as { jobAdmin: unknown }).jobAdmin = {
      registerMailTransport(transport: MailTransport) {
        registeredGraphTransport = transport;
      },
      async getMailSenderIdentity() {
        return {
          fromAddress: "shared-sender@readypackets.example",
          fromName: "ReadyPackets Notifications",
          replyToAddress: "support@readypackets.example",
        };
      },
    };
    mod.init();

    await h.deps.settings.set("jobs.mail.sender", {
      fromAddress: "shared-sender@readypackets.example",
      fromName: "ReadyPackets Notifications",
      replyToAddress: "support@readypackets.example",
    });

    await withTestRequest(
      () =>
        mod.smtp.updateConfig(admin, {
          enabled: true,
          host: "smtp.public-mail.example",
          port: 587,
          tlsMode: "starttls",
          username: "smtp-user",
          password: "synthetic-smtp-password-1234",
          fromAddress: "shared-sender@readypackets.example",
          fromName: "ReadyPackets Notifications",
        }),
      admin,
    );

    await withTestRequest(
      () =>
        mod.graphAdmin.updateConfig(admin, {
          enabled: true,
          tenantId: TENANT_GUID,
          clientId: CLIENT_GUID,
          clientSecret: SYNTHETIC_GRAPH_SECRET,
          senderMailbox: "shared-sender@readypackets.example",
          enableEgressPreset: true,
        }),
      admin,
    );

    const graphTransport = registeredGraphTransport as MailTransport | null;
    expect(graphTransport).not.toBeNull();

    const sender = {
      fromAddress: "shared-sender@readypackets.example",
      fromName: "ReadyPackets Notifications",
      replyToAddress: "support@readypackets.example",
    };
    const inlineLogo = makeInlineLogo();
    const receiptPdf = Buffer.from("%PDF-1.7\nsynthetic receipt\n");
    const plainHtml = "<!doctype html><html><body><p>Your packet is ready.</p></body></html>";
    const embeddedHtml = `<!doctype html><html><body><img src="cid:${MAIL_LOGO_CID}" width="200" height="60" alt="ReadyPackets"><p>Your packet is ready.</p></body></html>`;

    // 1. No inline part when `inlineImages` is absent
    expect(
      await mod.smtp.send({
        sender,
        to: "customer@example.com",
        subject: "Packet ready",
        text: "Your packet is ready.",
        html: plainHtml,
        signal: new AbortController().signal,
      }),
    ).toEqual({ outcome: "accepted" });
    expect("attachments" in capturedSmtpMessages[0]!).toBe(false);
    expect(capturedSmtpMime[0]).not.toContain("Content-ID:");
    expect(capturedSmtpMime[0]).not.toContain("Content-Disposition: inline");

    expect(
      await graphTransport!.send({
        sender,
        to: "customer@example.com",
        subject: "Packet ready",
        text: "Your packet is ready.",
        html: plainHtml,
        signal: new AbortController().signal,
      }),
    ).toMatchObject({ outcome: "accepted" });
    expect("attachments" in (capturedGraphBodies[0]!.message as Record<string, unknown>)).toBe(false);

    // 2. Inline-only branded PNG on SMTP and Graph
    expect(
      await mod.smtp.send({
        sender,
        to: "customer@example.com",
        subject: "Packet ready",
        text: "Your packet is ready.",
        html: embeddedHtml,
        inlineImages: [inlineLogo],
        signal: new AbortController().signal,
      }),
    ).toEqual({ outcome: "accepted" });
    expect(capturedSmtpMessages[1]!.attachments).toEqual([
      {
        filename: DARK_LOGO_BASENAME,
        contentType: "image/png",
        content: inlineLogo.content,
        cid: MAIL_LOGO_CID,
        contentDisposition: "inline",
      },
    ]);
    expect(capturedSmtpMime[1]).toContain("Content-Type: image/png");
    expect(capturedSmtpMime[1]).toContain("Content-Disposition: inline");
    expect(capturedSmtpMime[1]).toContain(`Content-ID: <${MAIL_LOGO_CID}>`);

    expect(
      await graphTransport!.send({
        sender,
        to: "customer@example.com",
        subject: "Packet ready",
        text: "Your packet is ready.",
        html: embeddedHtml,
        inlineImages: [inlineLogo],
        signal: new AbortController().signal,
      }),
    ).toMatchObject({ outcome: "accepted" });
    expect((capturedGraphBodies[1]!.message as Record<string, unknown>).attachments).toEqual([
      {
        "@odata.type": "#microsoft.graph.fileAttachment",
        name: DARK_LOGO_BASENAME,
        contentType: "image/png",
        contentBytes: inlineLogo.content.toString("base64"),
        isInline: true,
        contentId: MAIL_LOGO_CID,
      },
    ]);

    // 3. Regular receipt PDF attachment + inline brand PNG together on SMTP and Graph
    expect(
      await mod.smtp.send({
        sender,
        to: "customer@example.com",
        subject: "Payment receipt",
        text: "Receipt attached.",
        html: embeddedHtml,
        attachments: [{ filename: "RPR-2026-000041.pdf", contentType: "application/pdf", content: receiptPdf }],
        inlineImages: [inlineLogo],
        signal: new AbortController().signal,
      }),
    ).toEqual({ outcome: "accepted" });
    expect(capturedSmtpMessages[2]!.attachments).toEqual([
      {
        filename: "RPR-2026-000041.pdf",
        contentType: "application/pdf",
        content: receiptPdf,
      },
      {
        filename: DARK_LOGO_BASENAME,
        contentType: "image/png",
        content: inlineLogo.content,
        cid: MAIL_LOGO_CID,
        contentDisposition: "inline",
      },
    ]);
    expect(capturedSmtpMime[2]).toContain("Content-Type: application/pdf");
    expect(capturedSmtpMime[2]).toContain("RPR-2026-000041.pdf");
    expect(capturedSmtpMime[2]).toContain(`Content-ID: <${MAIL_LOGO_CID}>`);

    expect(
      await graphTransport!.send({
        sender,
        to: "customer@example.com",
        subject: "Payment receipt",
        text: "Receipt attached.",
        html: embeddedHtml,
        attachments: [{ filename: "RPR-2026-000041.pdf", contentType: "application/pdf", content: receiptPdf }],
        inlineImages: [inlineLogo],
        signal: new AbortController().signal,
      }),
    ).toMatchObject({ outcome: "accepted" });
    expect((capturedGraphBodies[2]!.message as Record<string, unknown>).attachments).toEqual([
      {
        "@odata.type": "#microsoft.graph.fileAttachment",
        name: "RPR-2026-000041.pdf",
        contentType: "application/pdf",
        contentBytes: receiptPdf.toString("base64"),
      },
      {
        "@odata.type": "#microsoft.graph.fileAttachment",
        name: DARK_LOGO_BASENAME,
        contentType: "image/png",
        contentBytes: inlineLogo.content.toString("base64"),
        isInline: true,
        contentId: MAIL_LOGO_CID,
      },
    ]);

    // 4. Pre-wire rejection on CID <-> inline-part mismatch touches neither SMTP nor Graph wire
    const smtpCountBeforeInvalid = capturedSmtpMessages.length;
    const graphCountBeforeInvalid = capturedGraphBodies.length;
    expect(
      await mod.smtp.send({
        sender,
        to: "customer@example.com",
        subject: "Invalid",
        text: "Mismatch",
        html: embeddedHtml,
        signal: new AbortController().signal,
      }),
    ).toEqual({ outcome: "rejected", retryable: false });
    expect(
      await graphTransport!.send({
        sender,
        to: "customer@example.com",
        subject: "Invalid",
        text: "Mismatch",
        html: plainHtml,
        inlineImages: [inlineLogo],
        signal: new AbortController().signal,
      }),
    ).toMatchObject({ outcome: "rejected", retryable: false, safeDetail: "graph_cid_inline_mismatch" });
    expect(capturedSmtpMessages.length).toBe(smtpCountBeforeInvalid);
    expect(capturedGraphBodies.length).toBe(graphCountBeforeInvalid);
  });

  it("renders SMTP and Graph connection-test messages with saved branding, degrades before wire, enforces Graph JSON cap on inline-only & test sends, and never retries post-wire unknown outcomes", async () => {
    const admin = makeStepUpAdmin(h);
    const capturedSmtpMessages: SmtpTransportMessage[] = [];
    const capturedGraphBodies: Array<Record<string, unknown>> = [];
    let smtpWireMode: "accept" | "ambiguous_drop" = "accept";
    let graphWireMode: "202" | "502" = "202";
    let smtpWireCalls = 0;
    let graphSendMailWireCalls = 0;

    const dnsMap = new Map<string, Array<{ address: string; family: 4 | 6 }>>([
      ["smtp.public-mail.example", [{ address: "93.184.216.34", family: 4 }]],
      ["login.microsoftonline.com", [{ address: "40.126.32.10", family: 4 }]],
      ["graph.microsoft.com", [{ address: "20.190.159.2", family: 4 }]],
    ]);

    const makeMod = (maxSendMailJsonBytes?: number) => {
      let registeredTransport: MailTransport | null = null;
      const instance = createIntegrationsModule(h.deps, {
        ...(maxSendMailJsonBytes !== undefined ? { graph: { maxSendMailJsonBytes } } : {}),
        egress: {
          dnsLookup: async (host) => {
            const hit = dnsMap.get(host);
            if (!hit) throw new Error(`ENOTFOUND ${host}`);
            return hit;
          },
          httpsRequester: async (_pinned, url, opts): Promise<EgressFetchResponse> => {
            if (url.hostname === "login.microsoftonline.com") {
              return {
                status: 200,
                headers: { "content-type": "application/json" },
                body: Buffer.from(
                  JSON.stringify({ token_type: "Bearer", expires_in: 3600, access_token: SYNTHETIC_BEARER }),
                ),
              };
            }
            if (url.pathname.endsWith("/sendMail")) {
              graphSendMailWireCalls += 1;
              capturedGraphBodies.push(JSON.parse(String(opts.body)) as Record<string, unknown>);
              if (graphWireMode === "502") {
                return { status: 502, headers: {}, body: Buffer.from("Bad Gateway") };
              }
              return { status: 202, headers: {}, body: Buffer.alloc(0) };
            }
            return { status: 200, headers: {}, body: Buffer.from("{}") };
          },
        },
        smtpTransportFactory: () => ({
          sendMail: async (msg) => {
            smtpWireCalls += 1;
            capturedSmtpMessages.push(msg);
            if (smtpWireMode === "ambiguous_drop") {
              throw Object.assign(new Error("Socket closed after DATA"), { code: "ESOCKET", command: "DATA" });
            }
            return { accepted: [msg.to], rejected: [] };
          },
          close: () => {},
        }),
      });
      h.services.integrations = instance;
      (h.services as unknown as { jobAdmin: unknown }).jobAdmin = {
        registerMailTransport(transport: MailTransport) {
          registeredTransport = transport;
        },
        async getMailSenderIdentity() {
          return {
            fromAddress: "shared-sender@readypackets.example",
            fromName: "ReadyPackets Notifications",
          };
        },
      };
      instance.init();
      return { instance, graphTransport: registeredTransport! };
    };

    const { instance: mod } = makeMod();

    await h.deps.settings.set("jobs.mail.sender", {
      fromAddress: "shared-sender@readypackets.example",
      fromName: "ReadyPackets Notifications",
      replyToAddress: "",
    });
    await withTestRequest(
      () =>
        mod.smtp.updateConfig(admin, {
          enabled: true,
          host: "smtp.public-mail.example",
          port: 587,
          tlsMode: "starttls",
          username: "smtp-user",
          password: "synthetic-smtp-password-1234",
          fromAddress: "shared-sender@readypackets.example",
          fromName: "ReadyPackets Notifications",
        }),
      admin,
    );
    await withTestRequest(
      () =>
        mod.graphAdmin.updateConfig(admin, {
          enabled: true,
          tenantId: TENANT_GUID,
          clientId: CLIENT_GUID,
          clientSecret: SYNTHETIC_GRAPH_SECRET,
          senderMailbox: "shared-sender@readypackets.example",
          enableEgressPreset: true,
        }),
      admin,
    );

    const warnSpy = vi.spyOn(h.deps.logger, "warn");
    // 1. Missing optional embedded logo on disk resolves BEFORE wire (degrades to linked logo, zero cid:, single send)
    const logoSpy = vi.spyOn(brandLogoModule, "loadAllowlistedBrandPng").mockReturnValueOnce(null);
    try {
      await h.deps.settings.set("jobs.mail.branding", {
        enabled: true,
        headerStyle: "navy",
        logoDelivery: "embedded",
        accentColor: "#137568",
        fontFamily: "brand",
        loadWebFont: true,
        showTagline: true,
        showPortalLink: true,
        supportEmail: "help@readypackets.example",
        footerNote: "Synthetic test footer.",
      });
      const degradedSmtp = await withTestRequest(() => mod.smtp.sendTestMessage(admin), admin);
      expect(degradedSmtp.outcome).toBe("accepted");
      const degradedMsg = capturedSmtpMessages.at(-1)!;
      expect(degradedMsg.html).toContain(MAIL_SHELL_MARKER);
      expect(degradedMsg.html).not.toContain(`cid:${MAIL_LOGO_CID}`);
      expect("attachments" in degradedMsg).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith(
        "mail.branding.fallback",
        expect.objectContaining({
          reasonCode: "MAIL_BRANDING_LOGO_UNAVAILABLE",
          template: "integration.smtp.test",
        }),
      );
    } finally {
      logoSpy.mockRestore();
    }

    // 2. Embedded branding attaches matching allowlisted 500x150 PNG on BOTH SMTP and Graph test sends
    await h.deps.settings.set("jobs.mail.branding", {
      enabled: true,
      headerStyle: "light",
      logoDelivery: "embedded",
      accentColor: "#137568",
      fontFamily: "brand",
      loadWebFont: true,
      showTagline: true,
      showPortalLink: true,
      supportEmail: "help@readypackets.example",
      footerNote: "Synthetic test footer.",
    });

    const smtpEmbeddedTest = await withTestRequest(() => mod.smtp.sendTestMessage(admin), admin);
    expect(smtpEmbeddedTest.outcome).toBe("accepted");
    const smtpEmbeddedMsg = capturedSmtpMessages.at(-1)!;
    expect(smtpEmbeddedMsg.subject).toBe("ReadyPackets Portal — SMTP TLS Verification");
    expect(smtpEmbeddedMsg.html).toContain(MAIL_SHELL_MARKER);
    expect(smtpEmbeddedMsg.html).toContain(`src="cid:${MAIL_LOGO_CID}"`);
    expect(smtpEmbeddedMsg.text).toContain("Ready Packets Consulting LLC");
    expect(smtpEmbeddedMsg.attachments).toEqual([
      expect.objectContaining({
        filename: LIGHT_LOGO_BASENAME,
        contentType: "image/png",
        cid: MAIL_LOGO_CID,
        contentDisposition: "inline",
      }),
    ]);

    const graphEmbeddedTest = await withTestRequest(() => mod.graphAdmin.sendTestMessage(admin), admin);
    expect(graphEmbeddedTest.outcome).toBe("accepted");
    const graphEmbeddedMessage = capturedGraphBodies.at(-1)!.message as Record<string, unknown>;
    expect(graphEmbeddedMessage.subject).toBe("ReadyPackets Portal — Microsoft Graph Mail Verification");
    expect((graphEmbeddedMessage.body as { content: string }).content).toContain(MAIL_SHELL_MARKER);
    expect((graphEmbeddedMessage.body as { content: string }).content).toContain(`src="cid:${MAIL_LOGO_CID}"`);
    expect(graphEmbeddedMessage.attachments).toEqual([
      expect.objectContaining({
        "@odata.type": "#microsoft.graph.fileAttachment",
        name: LIGHT_LOGO_BASENAME,
        contentType: "image/png",
        isInline: true,
        contentId: MAIL_LOGO_CID,
      }),
    ]);

    // 3. Break-glass `enabled: false` sends bare delivery HTML without shell or inline attachments
    await h.deps.settings.set("jobs.mail.branding", {
      enabled: false,
      headerStyle: "navy",
      logoDelivery: "embedded",
      accentColor: "#137568",
      fontFamily: "brand",
      loadWebFont: true,
      showTagline: true,
      showPortalLink: true,
      supportEmail: "",
      footerNote: "",
    });

    await withTestRequest(() => mod.smtp.sendTestMessage(admin), admin);
    expect(capturedSmtpMessages.at(-1)!.html).not.toContain(MAIL_SHELL_MARKER);
    expect("attachments" in capturedSmtpMessages.at(-1)!).toBe(false);

    await withTestRequest(() => mod.graphAdmin.sendTestMessage(admin), admin);
    const graphBareMsg = capturedGraphBodies.at(-1)!.message as Record<string, unknown>;
    expect((graphBareMsg.body as { content: string }).content).not.toContain(MAIL_SHELL_MARKER);
    expect("attachments" in graphBareMsg).toBe(false);

    // 4. Corrupt persisted `jobs.mail.branding` setting fails open before wire and still delivers test message
    await tdb.db
      .update(platformSettings)
      .set({ valueJson: { enabled: "corrupt-not-boolean" }, updatedAt: h.clock.now() })
      .where(eq(platformSettings.settingKey, "jobs.mail.branding"));
    h.clock.advance(60_000);

    const corruptFallbackRes = await withTestRequest(() => mod.smtp.sendTestMessage(admin), admin);
    expect(corruptFallbackRes.outcome).toBe("accepted");
    expect(capturedSmtpMessages.at(-1)!.html).not.toContain(MAIL_SHELL_MARKER);
    expect(warnSpy).toHaveBeenCalledWith(
      "mail.branding.fallback",
      expect.objectContaining({
        reasonCode: "MAIL_BRANDING_SETTING_INVALID",
        template: "integration.smtp.test",
      }),
    );

    // Restore valid embedded branding and verify post-wire ambiguous failures return `unknown` with ZERO retries
    await h.deps.settings.set("jobs.mail.branding", {
      enabled: true,
      headerStyle: "navy",
      logoDelivery: "embedded",
      accentColor: "#137568",
      fontFamily: "brand",
      loadWebFont: true,
      showTagline: true,
      showPortalLink: true,
      supportEmail: "",
      footerNote: "",
    });

    const smtpBeforeDrop = smtpWireCalls;
    smtpWireMode = "ambiguous_drop";
    const smtpUnknownRes = await withTestRequest(() => mod.smtp.sendTestMessage(admin), admin);
    expect(smtpUnknownRes.outcome).toBe("unknown");
    expect(smtpWireCalls - smtpBeforeDrop).toBe(1);
    smtpWireMode = "accept";

    const graphBeforeDrop = graphSendMailWireCalls;
    graphWireMode = "502";
    const graphUnknownRes = await withTestRequest(() => mod.graphAdmin.sendTestMessage(admin), admin);
    expect(graphUnknownRes.outcome).toBe("unknown");
    expect(graphSendMailWireCalls - graphBeforeDrop).toBe(1);
    graphWireMode = "202";

    // 5. Graph final serialised JSON cap applies to inline-only `MailTransport.send` AND to `graphAdmin.sendTestMessage`
    //    Set cap above the HTML-only JSON size (~12 KB) and below the HTML + base64 inline PNG JSON size (~34 KB)
    const { instance: cappedMod, graphTransport: cappedGraphTransport } = makeMod(15_000);
    const graphCallsBeforeCapChecks = graphSendMailWireCalls;

    const inlineOnlyCapped = await cappedGraphTransport.send({
      sender: { fromAddress: "shared-sender@readypackets.example", fromName: "ReadyPackets Notifications" },
      to: "customer@example.com",
      subject: "Inline-only cap check",
      text: "Hello",
      html: `<!doctype html><html><body><img src="cid:${MAIL_LOGO_CID}" width="200" height="60" alt="ReadyPackets"><p>Hello</p></body></html>`,
      inlineImages: [makeInlineLogo({ content: makeValidPngBuffer(16_384) })],
      signal: new AbortController().signal,
    });
    expect(inlineOnlyCapped).toEqual({
      outcome: "rejected",
      retryable: true,
      safeDetail: "graph_mail_payload_too_large",
    });

    const testSendCapped = await withTestRequest(() => cappedMod.graphAdmin.sendTestMessage(admin), admin);
    expect(testSendCapped).toMatchObject({
      outcome: "rejected",
      reasonCode: "GRAPH_MAIL_PAYLOAD_TOO_LARGE",
    });
    expect(graphSendMailWireCalls).toBe(graphCallsBeforeCapChecks);
  });

  it("allows literal cid: and cid:logo@brand.readypackets in subject, names, body, footerNote, and https links with and without inline PNG on SMTP and Graph while rejecting wrong-tag, CSS, comment, entity, and foreign cid URLs", async () => {
    const admin = makeStepUpAdmin(h);
    let registeredGraphTransport: MailTransport | null = null;
    const capturedSmtpMessages: SmtpTransportMessage[] = [];
    const capturedGraphBodies: Array<Record<string, unknown>> = [];

    const dnsMap = new Map<string, Array<{ address: string; family: 4 | 6 }>>([
      ["smtp.public-mail.example", [{ address: "93.184.216.34", family: 4 }]],
      ["login.microsoftonline.com", [{ address: "40.126.32.10", family: 4 }]],
      ["graph.microsoft.com", [{ address: "20.190.159.2", family: 4 }]],
    ]);

    const mod = createIntegrationsModule(h.deps, {
      egress: {
        dnsLookup: async (host) => {
          const hit = dnsMap.get(host);
          if (!hit) throw new Error(`ENOTFOUND ${host}`);
          return hit;
        },
        httpsRequester: async (_pinned, url, opts): Promise<EgressFetchResponse> => {
          if (url.hostname === "login.microsoftonline.com") {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(
                JSON.stringify({ token_type: "Bearer", expires_in: 3600, access_token: SYNTHETIC_BEARER }),
              ),
            };
          }
          if (url.pathname.endsWith("/sendMail")) {
            capturedGraphBodies.push(JSON.parse(String(opts.body)) as Record<string, unknown>);
            return { status: 202, headers: {}, body: Buffer.alloc(0) };
          }
          return { status: 200, headers: {}, body: Buffer.from("{}") };
        },
      },
      smtpTransportFactory: () => ({
        sendMail: async (msg) => {
          capturedSmtpMessages.push(msg);
          return { accepted: [msg.to], rejected: [] };
        },
        close: () => {},
      }),
    });

    h.services.integrations = mod;
    (h.services as unknown as { jobAdmin: unknown }).jobAdmin = {
      registerMailTransport(transport: MailTransport) {
        registeredGraphTransport = transport;
      },
      async getMailSenderIdentity() {
        return {
          fromAddress: "shared-sender@readypackets.example",
          fromName: `ReadyPackets CID:Desk (${MAIL_EMBEDDED_LOGO_SRC})`,
          replyToAddress: "support@readypackets.example",
        };
      },
    };
    mod.init();

    await h.deps.settings.set("jobs.mail.sender", {
      fromAddress: "shared-sender@readypackets.example",
      fromName: `ReadyPackets CID:Desk (${MAIL_EMBEDDED_LOGO_SRC})`,
      replyToAddress: "support@readypackets.example",
    });

    await withTestRequest(
      () =>
        mod.smtp.updateConfig(admin, {
          enabled: true,
          host: "smtp.public-mail.example",
          port: 587,
          tlsMode: "starttls",
          username: "smtp-user",
          password: "synthetic-smtp-password-1234",
          fromAddress: "shared-sender@readypackets.example",
          fromName: `ReadyPackets CID:Desk (${MAIL_EMBEDDED_LOGO_SRC})`,
        }),
      admin,
    );

    await withTestRequest(
      () =>
        mod.graphAdmin.updateConfig(admin, {
          enabled: true,
          tenantId: TENANT_GUID,
          clientId: CLIENT_GUID,
          clientSecret: SYNTHETIC_GRAPH_SECRET,
          senderMailbox: "shared-sender@readypackets.example",
          enableEgressPreset: true,
        }),
      admin,
    );

    const graphTransport = registeredGraphTransport as MailTransport | null;
    expect(graphTransport).not.toBeNull();

    const senderWithLiteralCid = {
      fromAddress: "shared-sender@readypackets.example",
      fromName: `ReadyPackets CID:Desk (${MAIL_EMBEDDED_LOGO_SRC})`,
      replyToAddress: "support@readypackets.example",
    };

    const subjectWithLiteralCid = `Order CID:9001 — ${MAIL_EMBEDDED_LOGO_SRC}`;
    const httpsLinkWithLiteralCid =
      `https://portal.readypackets.example/orders/cid:9001?ref=${MAIL_EMBEDDED_LOGO_SRC}&code=CID:42`;
    const bodyTextWithLiteralCid = [
      `Hello Cid: Avery (Project CID:North / ${MAIL_EMBEDDED_LOGO_SRC}),`,
      `Your ticket cid:9001 and reference ${MAIL_EMBEDDED_LOGO_SRC} are ready.`,
      httpsLinkWithLiteralCid,
    ].join("\n\n");
    const bodyHtmlWithLiteralCid = wrapDeliveryHtmlDocument(
      [
        `<p>Hello ${escapeHtmlText(`Cid: Avery (Project CID:North / ${MAIL_EMBEDDED_LOGO_SRC})`)}</p>`,
        `<p>Reference <code>CID:9001</code> and literal <code>${escapeHtmlText(MAIL_EMBEDDED_LOGO_SRC)}</code>.</p>`,
        `<p><a href="${escapeHtmlText(httpsLinkWithLiteralCid)}" data-rp-button="primary" rel="noopener noreferrer">Open cid:9001 (${escapeHtmlText(MAIL_EMBEDDED_LOGO_SRC)})</a></p>`,
      ].join(""),
    );
    const footerWithLiteralCid = `Quote CID:42 or ${MAIL_EMBEDDED_LOGO_SRC} when contacting support.`;

    // Positive 1: Unbranded mail containing literal `cid:` and `cid:logo@brand.readypackets` in subject, names, body, and https href
    const unbranded = brandMailContent(
      h.deps,
      {
        enabled: false,
        headerStyle: "navy",
        logoDelivery: "embedded",
        accentColor: "#137568",
        fontFamily: "brand",
        loadWebFont: true,
        showTagline: true,
        showPortalLink: true,
        supportEmail: "",
        footerNote: footerWithLiteralCid,
      },
      {
        subject: subjectWithLiteralCid,
        text: bodyTextWithLiteralCid,
        html: bodyHtmlWithLiteralCid,
      },
      { template: "orders.phase_update", correlationId: "corr-cid-unbranded" },
    );
    expect(
      await mod.smtp.send({
        sender: senderWithLiteralCid,
        to: "customer@example.com",
        ...unbranded,
        signal: new AbortController().signal,
      }),
    ).toEqual({ outcome: "accepted" });
    expect(
      await graphTransport!.send({
        sender: senderWithLiteralCid,
        to: "customer@example.com",
        ...unbranded,
        signal: new AbortController().signal,
      }),
    ).toEqual({ outcome: "accepted", safeDetail: "graph_accepted" });

    // Positive 2: Branded mail WITHOUT inline part (`linked` and `none`) containing literal `cid:` / `cid:logo@brand.readypackets` in subject/title, names, body, footerNote, and https href
    for (const logoDelivery of ["linked", "none"] as const) {
      const brandedNoInline = brandMailContent(
        h.deps,
        {
          enabled: true,
          headerStyle: "navy",
          logoDelivery,
          accentColor: "#137568",
          fontFamily: "brand",
          loadWebFont: true,
          showTagline: true,
          showPortalLink: true,
          supportEmail: "support@readypackets.example",
          footerNote: footerWithLiteralCid,
        },
        {
          subject: subjectWithLiteralCid,
          text: bodyTextWithLiteralCid,
          html: bodyHtmlWithLiteralCid,
        },
        { template: `orders.phase_update`, correlationId: `corr-cid-${logoDelivery}` },
      );
      expect(brandedNoInline.html).toContain(MAIL_SHELL_MARKER);
      expect("inlineImages" in brandedNoInline).toBe(false);
      expect(
        await mod.smtp.send({
          sender: senderWithLiteralCid,
          to: "customer@example.com",
          ...brandedNoInline,
          signal: new AbortController().signal,
        }),
      ).toEqual({ outcome: "accepted" });
      expect(
        await graphTransport!.send({
          sender: senderWithLiteralCid,
          to: "customer@example.com",
          ...brandedNoInline,
          signal: new AbortController().signal,
        }),
      ).toEqual({ outcome: "accepted", safeDetail: "graph_accepted" });
    }

    // Positive 3: Branded mail WITH embedded inline PNG + literal `cid:` / `cid:logo@brand.readypackets` in subject/title, names, body, footerNote, and https href
    const brandedEmbedded = brandMailContent(
      h.deps,
      {
        enabled: true,
        headerStyle: "navy",
        logoDelivery: "embedded",
        accentColor: "#137568",
        fontFamily: "brand",
        loadWebFont: true,
        showTagline: true,
        showPortalLink: true,
        supportEmail: "support@readypackets.example",
        footerNote: footerWithLiteralCid,
      },
      {
        subject: subjectWithLiteralCid,
        text: bodyTextWithLiteralCid,
        html: bodyHtmlWithLiteralCid,
      },
      { template: "orders.phase_update", correlationId: "corr-cid-embedded" },
    );
    expect(brandedEmbedded.inlineImages).toHaveLength(1);
    expect(
      await mod.smtp.send({
        sender: senderWithLiteralCid,
        to: "customer@example.com",
        ...brandedEmbedded,
        signal: new AbortController().signal,
      }),
    ).toEqual({ outcome: "accepted" });
    expect(
      await graphTransport!.send({
        sender: senderWithLiteralCid,
        to: "customer@example.com",
        ...brandedEmbedded,
        signal: new AbortController().signal,
      }),
    ).toEqual({ outcome: "accepted", safeDetail: "graph_accepted" });

    // Positive 4: Connection tests (`smtp.sendTestMessage` and `graphAdmin.sendTestMessage`) succeed when saved `footerNote` contains `CID:` and `cid:logo@brand.readypackets` (both `linked` and `embedded`)
    for (const logoDelivery of ["linked", "embedded"] as const) {
      await h.deps.settings.set("jobs.mail.branding", {
        enabled: true,
        headerStyle: "navy",
        logoDelivery,
        accentColor: "#137568",
        fontFamily: "brand",
        loadWebFont: true,
        showTagline: true,
        showPortalLink: true,
        supportEmail: "support@readypackets.example",
        footerNote: footerWithLiteralCid,
      });
      const smtpTest = await withTestRequest(() => mod.smtp.sendTestMessage(admin), admin);
      expect(smtpTest.outcome).toBe("accepted");
      const graphTest = await withTestRequest(() => mod.graphAdmin.sendTestMessage(admin), admin);
      expect(graphTest.outcome).toBe("accepted");
    }

    // Negative: Wrong tag, wrong attribute, CSS url(...), conditional comment, entity-obfuscated scheme, single-quoted/uppercase/duplicate src, and foreign cid values are rejected permanently
    const invalidCidMarkupCases = [
      `<a href="${MAIL_EMBEDDED_LOGO_SRC}">Download</a>`,
      `<td background="${MAIL_EMBEDDED_LOGO_SRC}">Cell</td>`,
      `<link rel="stylesheet" href="${MAIL_EMBEDDED_LOGO_SRC}">`,
      `<object data="${MAIL_EMBEDDED_LOGO_SRC}"></object>`,
      `<img srcset="${MAIL_EMBEDDED_LOGO_SRC} 2x" alt="Logo">`,
      `<div style="background-image:url(${MAIL_EMBEDDED_LOGO_SRC})"></div>`,
      `<style>body{background:url('${MAIL_EMBEDDED_LOGO_SRC}')}</style><p>Body</p>`,
      `<!--[if mso]><img src="${MAIL_EMBEDDED_LOGO_SRC}"><![endif]--><p>Body</p>`,
      `<img src="cid:foreign@brand.readypackets" alt="Logo">`,
      `<img src="CID:${MAIL_LOGO_CID}" alt="Logo">`,
      `<img src='${MAIL_EMBEDDED_LOGO_SRC}' alt="Logo">`,
      `<img src="&#99;id:${MAIL_LOGO_CID}" alt="Logo">`,
      `<img src="https://portal.readypackets.example/a.png" src="${MAIL_EMBEDDED_LOGO_SRC}" alt="Logo">`,
    ];

    for (const snippet of invalidCidMarkupCases) {
      const badHtml = `<!doctype html><html><body>${snippet}</body></html>`;
      expect(
        validateOutboundMailParts({
          text: "Body",
          html: badHtml,
          inlineImages: [makeInlineLogo()],
        }),
      ).toEqual({ ok: false, reason: "invalid_cid_reference" });
      expect(
        validateOutboundMailParts({
          text: "Body",
          html: badHtml,
        }),
      ).toEqual({ ok: false, reason: "invalid_cid_reference" });
    }

    expect(
      await mod.smtp.send({
        sender: senderWithLiteralCid,
        to: "customer@example.com",
        subject: "Wrong tag cid",
        text: "Body",
        html: `<!doctype html><html><body><a href="${MAIL_EMBEDDED_LOGO_SRC}">Link</a></body></html>`,
        signal: new AbortController().signal,
      }),
    ).toEqual({
      outcome: "rejected",
      retryable: false,
    });

    expect(
      await graphTransport!.send({
        sender: senderWithLiteralCid,
        to: "customer@example.com",
        subject: "Foreign img src cid",
        text: "Body",
        html: `<!doctype html><html><body><img src="cid:foreign@brand.readypackets" alt="Logo"></body></html>`,
        inlineImages: [makeInlineLogo()],
        signal: new AbortController().signal,
      }),
    ).toEqual({
      outcome: "rejected",
      retryable: false,
      safeDetail: "graph_invalid_cid_reference",
    });

    // Escaped `<img src="cid:logo@brand.readypackets">` text in body does NOT count as a real `<img>` tag when `inlineImages` is supplied
    const escapedImgTextHtml = wrapDeliveryHtmlDocument(
      `<p>${escapeHtmlText(`<img src="${MAIL_EMBEDDED_LOGO_SRC}">`)}</p>`,
    );
    expect(
      validateOutboundMailParts({
        text: "Escaped tag text",
        html: escapedImgTextHtml,
        inlineImages: [makeInlineLogo()],
      }),
    ).toEqual({ ok: false, reason: "cid_inline_mismatch" });
  });

  it("delivers near-limit receipt and order-context messages exceeding template caps via server-owned appendices when branding is disabled or falls back on SMTP and Graph", async () => {
    const admin = makeStepUpAdmin(h);
    let registeredGraphTransport: MailTransport | null = null;
    const warnSpy = vi.spyOn(h.deps.logger, "warn");

    const dnsMap = new Map<string, Array<{ address: string; family: 4 | 6 }>>([
      ["smtp.public-mail.example", [{ address: "93.184.216.34", family: 4 }]],
      ["login.microsoftonline.com", [{ address: "40.126.32.10", family: 4 }]],
      ["graph.microsoft.com", [{ address: "20.190.159.2", family: 4 }]],
    ]);

    const mod = createIntegrationsModule(h.deps, {
      egress: {
        dnsLookup: async (host) => {
          const hit = dnsMap.get(host);
          if (!hit) throw new Error(`ENOTFOUND ${host}`);
          return hit;
        },
        httpsRequester: async (_pinned, url): Promise<EgressFetchResponse> => {
          if (url.hostname === "login.microsoftonline.com") {
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(
                JSON.stringify({ token_type: "Bearer", expires_in: 3600, access_token: SYNTHETIC_BEARER }),
              ),
            };
          }
          return { status: 202, headers: {}, body: Buffer.alloc(0) };
        },
      },
      smtpTransportFactory: () => ({
        sendMail: async (msg) => ({ accepted: [msg.to], rejected: [] }),
        close: () => {},
      }),
    });

    h.services.integrations = mod;
    (h.services as unknown as { jobAdmin: unknown }).jobAdmin = {
      registerMailTransport(transport: MailTransport) {
        registeredGraphTransport = transport;
      },
      async getMailSenderIdentity() {
        return {
          fromAddress: "shared-sender@readypackets.example",
          fromName: "ReadyPackets Notifications",
          replyToAddress: "support@readypackets.example",
        };
      },
    };
    mod.init();

    await withTestRequest(
      () =>
        mod.smtp.updateConfig(admin, {
          enabled: true,
          host: "smtp.public-mail.example",
          port: 587,
          tlsMode: "starttls",
          username: "smtp-user",
          password: "synthetic-smtp-password-1234",
          fromAddress: "shared-sender@readypackets.example",
          fromName: "ReadyPackets Notifications",
        }),
      admin,
    );

    await withTestRequest(
      () =>
        mod.graphAdmin.updateConfig(admin, {
          enabled: true,
          tenantId: TENANT_GUID,
          clientId: CLIENT_GUID,
          clientSecret: SYNTHETIC_GRAPH_SECRET,
          senderMailbox: "shared-sender@readypackets.example",
          enableEgressPreset: true,
        }),
      admin,
    );

    const graphTransport = registeredGraphTransport as MailTransport | null;
    expect(graphTransport).not.toBeNull();

    // Build a maximum-length template body (`MAX_TEXT_BODY_LENGTH = 65_536`, `html` right at `MAX_RENDERED_HTML_BYTES = 512 KiB`)
    // and then append the server-owned order-context + customer-receipt portal footer (`jobs/mail.ts:139-157,542-554`).
    const orderPrefixText = "Order Reference: ORD-2026-99001\nProject: Harbor Modernization Phase 4\n\n";
    const templateTextAtCap = `${orderPrefixText}${"R".repeat(MAX_TEXT_BODY_LENGTH - orderPrefixText.length)}`;
    expect(templateTextAtCap.length).toBe(MAX_TEXT_BODY_LENGTH);

    const shellSample = wrapDeliveryHtmlDocument("<p></p>");
    const innerPadLength = MAX_RENDERED_HTML_BYTES - Buffer.byteLength(shellSample, "utf8");
    const templateHtmlAtCap = wrapDeliveryHtmlDocument(`<p>${"H".repeat(innerPadLength)}</p>`);
    expect(Buffer.byteLength(templateHtmlAtCap, "utf8")).toBe(MAX_RENDERED_HTML_BYTES);

    const receiptUrl = "https://portal.readypackets.example/invoices?tab=receipts";
    const receiptDetail = "The PDF is attached. You can also download it in the portal.";
    const receiptFooterHtml = `<p>${receiptDetail} <a href="${receiptUrl}" data-rp-button="primary" rel="noopener noreferrer">Open Receipts in ReadyPackets</a>.</p>`;
    const appendedReceiptContent = {
      subject: "Your ReadyPackets payment receipt",
      text: `${templateTextAtCap}\n\n${receiptDetail}\nOpen Receipts in ReadyPackets:\n${receiptUrl}`,
      html: templateHtmlAtCap.replace("</body></html>", `${receiptFooterHtml}</body></html>`),
      attachments: [
        {
          filename: "receipt-ORD-2026-99001.pdf",
          contentType: "application/pdf" as const,
          content: Buffer.from("%PDF-1.7\nsynthetic customer payment receipt\n"),
        },
      ],
    };
    expect(appendedReceiptContent.text.length).toBeGreaterThan(MAX_TEXT_BODY_LENGTH);
    expect(Buffer.byteLength(appendedReceiptContent.html, "utf8")).toBeGreaterThan(MAX_RENDERED_HTML_BYTES);

    const sender = {
      fromAddress: "shared-sender@readypackets.example",
      fromName: "ReadyPackets Notifications",
      replyToAddress: "support@readypackets.example",
    };

    // Case A: Branding disabled (`enabled: false`) -> delivers cleanly on both SMTP and Graph
    const disabledPrepared = brandMailContent(
      h.deps,
      {
        enabled: false,
        headerStyle: "navy",
        logoDelivery: "embedded",
        accentColor: "#137568",
        fontFamily: "brand",
        loadWebFont: true,
        showTagline: true,
        showPortalLink: true,
        supportEmail: "",
        footerNote: "",
      },
      appendedReceiptContent,
      { template: "orders.payment_receipt", correlationId: "corr-receipt-disabled" },
    );
    expect(
      await mod.smtp.send({
        sender,
        to: "customer@example.com",
        ...disabledPrepared,
        signal: new AbortController().signal,
      }),
    ).toEqual({ outcome: "accepted" });
    expect(
      await graphTransport!.send({
        sender,
        to: "customer@example.com",
        ...disabledPrepared,
        signal: new AbortController().signal,
      }),
    ).toEqual({ outcome: "accepted", safeDetail: "graph_accepted" });

    // Case B: Branding enabled with embedded logo -> `brandMailContent` falls open (`MAIL_BRANDING_TOO_LARGE`), drops `inlineImages`, and both SMTP and Graph deliver the unbranded receipt
    warnSpy.mockClear();
    const fallbackPrepared = brandMailContent(
      h.deps,
      {
        enabled: true,
        headerStyle: "navy",
        logoDelivery: "embedded",
        accentColor: "#137568",
        fontFamily: "brand",
        loadWebFont: true,
        showTagline: true,
        showPortalLink: true,
        supportEmail: "support@readypackets.example",
        footerNote: "Thank you for your business.",
      },
      appendedReceiptContent,
      { template: "orders.payment_receipt", correlationId: "corr-receipt-fallback" },
    );
    expect("inlineImages" in fallbackPrepared).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(
      "mail.branding.fallback",
      expect.objectContaining({
        reasonCode: "MAIL_BRANDING_TOO_LARGE",
        template: "orders.payment_receipt",
      }),
    );
    expect(
      await mod.smtp.send({
        sender,
        to: "customer@example.com",
        ...fallbackPrepared,
        signal: new AbortController().signal,
      }),
    ).toEqual({ outcome: "accepted" });
    expect(
      await graphTransport!.send({
        sender,
        to: "customer@example.com",
        ...fallbackPrepared,
        signal: new AbortController().signal,
      }),
    ).toEqual({ outcome: "accepted", safeDetail: "graph_accepted" });

    // Case C: Payloads exceeding the explicit transport + appendix cap (including multi-byte UTF-8 HTML within char limit) fail closed
    expect(MAX_TRANSPORT_HTML_UTF8_BYTES).toBe(
      MAX_RENDERED_HTML_BYTES + SERVER_OWNED_HTML_APPENDIX_ALLOWANCE,
    );
    expect(
      validateOutboundMailParts({
        text: "T".repeat(MAX_TRANSPORT_TEXT_CHARS + 1),
        html: "<p>Body</p>",
      }),
    ).toEqual({ ok: false, reason: "message_too_large" });
    expect(
      validateOutboundMailParts({
        text: "Body",
        html: `<p>${"H".repeat(MAX_TRANSPORT_HTML_CHARS)}</p>`,
      }),
    ).toEqual({ ok: false, reason: "message_too_large" });
    const multiByteHtmlOverByteCap = `<p>${"\u20ac".repeat(200_000)}</p>`;
    expect(multiByteHtmlOverByteCap.length).toBeLessThan(MAX_TRANSPORT_HTML_CHARS);
    expect(Buffer.byteLength(multiByteHtmlOverByteCap, "utf8")).toBeGreaterThan(
      MAX_TRANSPORT_HTML_UTF8_BYTES,
    );
    expect(
      validateOutboundMailParts({
        text: "Body",
        html: multiByteHtmlOverByteCap,
      }),
    ).toEqual({ ok: false, reason: "message_too_large" });

    // Case D: Unicode casefold-expanding characters (`\u0130` -> 2 code units under `.toLowerCase()`) in `<title>` never shift raw-text close-tag offsets
    const unicodeTitlePrefix = "\u0130".repeat(64);
    expect(
      validateOutboundMailParts({
        text: "Body",
        html: `<!doctype html><html><head><title>${unicodeTitlePrefix}</title><style>body{background:url('${MAIL_EMBEDDED_LOGO_SRC}')}</style></head><body><p>Body</p></body></html>`,
      }),
    ).toEqual({ ok: false, reason: "invalid_cid_reference" });
    expect(
      validateOutboundMailParts({
        text: "Body",
        html: `<!doctype html><html><head><TITLE>${unicodeTitlePrefix}</TITLE></head><body><img src="${MAIL_EMBEDDED_LOGO_SRC}" alt="ReadyPackets"><p>Body</p></body></html>`,
        inlineImages: [makeInlineLogo()],
      }).ok,
    ).toBe(true);
  });
});
