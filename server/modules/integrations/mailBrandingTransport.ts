/**
 * Outbound mail inline-image validation, size bounds, transport mapping, and
 * fail-open branded connection-test preparation (`server/modules/integrations/mailBrandingTransport.ts`).
 *
 * Security invariants (Increment 14 D5 / Amendment A5):
 *  - Accepts at most one regular receipt PDF (`application/pdf`, `Buffer`, `%PDF-`, <= 690 KiB)
 *    and at most one branded inline PNG (`image/png`, `Buffer`, valid PNG + IHDR signature, <= 64 KiB).
 *  - Fixed `cid` (`MAIL_LOGO_CID`), MIME (`image/png`), and allowlisted versioned brand lockup basename;
 *    never accepts file paths, URLs, or string attachment bodies.
 *  - Bidirectional binding between HTML `cid:` image references and `inlineImages`:
 *    no `cid:` reference without the inline PNG part, and no inline PNG part without
 *    `src="cid:logo@brand.readypackets"` in the HTML body.
 *  - Connection-test branding resolves and degrades (fail-open) strictly before wire I/O so
 *    ambiguous post-wire `unknown` outcomes are never retried or re-rendered.
 */
import path from "node:path";
import { MAIL_BRAND_LOGO_PATHS } from "../../../shared/brand.js";
import { getRequestContext } from "../../core/requestContext.js";
import type { Clock, Logger, OutboundMailAttachment, SettingsStore } from "../../core/types.js";
import { brandMailContent, readDeliveryMailBranding } from "../jobs/mailBranding.js";
import { MAX_MAIL_INLINE_IMAGE_BYTES, type MailInlineImage } from "../jobs/mailPorts.js";
import { RECEIPT_PDF_MAX_BYTES } from "../jobs/receiptMail.js";
import { MAIL_LOGO_CID } from "../mailTemplates/brandLayout.js";
import {
  MAX_RENDERED_HTML_BYTES,
  MAX_TEXT_BODY_LENGTH,
  escapeHtmlText,
  wrapDeliveryHtmlDocument,
} from "../mailTemplates/sanitizer.js";
import { hasNoHeaderInjection } from "./settings.js";

/** Microsoft Graph direct `POST /users/{id}/sendMail` JSON request cap (4 MB). */
export const GRAPH_SENDMAIL_MAX_JSON_BYTES = 4_000_000;

const TEXT_UTF8_MAX_BYTES = MAX_TEXT_BODY_LENGTH * 4;
const MAX_COMBINED_BINARY_ATTACHMENT_BYTES = RECEIPT_PDF_MAX_BYTES + MAX_MAIL_INLINE_IMAGE_BYTES;
export const SMTP_MAX_RAW_MESSAGE_BYTES =
  MAX_RENDERED_HTML_BYTES + TEXT_UTF8_MAX_BYTES + MAX_COMBINED_BINARY_ATTACHMENT_BYTES;

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PDF_SIGNATURE = Buffer.from("%PDF-", "ascii");
const MIN_PNG_HEADER_BYTES = 33;

export const ALLOWLISTED_MAIL_LOGO_FILENAMES: ReadonlySet<string> = new Set(
  Object.values(MAIL_BRAND_LOGO_PATHS).map((assetPath) => path.posix.basename(assetPath)),
);

export type SmtpTransportAttachment =
  | OutboundMailAttachment
  | {
      filename: string;
      contentType: "image/png";
      content: Buffer;
      cid: string;
      contentDisposition: "inline";
    };

export type GraphMailFileAttachmentPayload =
  | {
      "@odata.type": "#microsoft.graph.fileAttachment";
      name: string;
      contentType: string;
      contentBytes: string;
    }
  | {
      "@odata.type": "#microsoft.graph.fileAttachment";
      name: string;
      contentType: "image/png";
      contentBytes: string;
      isInline: true;
      contentId: string;
    };

export type OutboundMailValidationFailureReason =
  | "invalid_body"
  | "message_too_large"
  | "invalid_attachments"
  | "invalid_inline_images"
  | "invalid_cid_reference"
  | "cid_inline_mismatch"
  | "attachments_too_large";

export type OutboundMailPartsValidationResult =
  | {
      ok: true;
      attachments: OutboundMailAttachment[] | undefined;
      inlineImages: MailInlineImage[] | undefined;
    }
  | {
      ok: false;
      reason: OutboundMailValidationFailureReason;
    };

function isSafeFilenameBasename(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 128 &&
    hasNoHeaderInjection(name) &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("..") &&
    path.posix.basename(name) === name
  );
}

function hasForbiddenTransportKeys(obj: object): boolean {
  return "path" in obj || "href" in obj || "raw" in obj || "encoding" in obj;
}

export function isValidBoundedInlinePng(buffer: Buffer): boolean {
  return (
    Buffer.isBuffer(buffer) &&
    buffer.byteLength >= MIN_PNG_HEADER_BYTES &&
    buffer.byteLength <= MAX_MAIL_INLINE_IMAGE_BYTES &&
    buffer.subarray(0, PNG_SIGNATURE.byteLength).equals(PNG_SIGNATURE) &&
    buffer.readUInt32BE(8) === 13 &&
    buffer.toString("ascii", 12, 16) === "IHDR"
  );
}

function inspectHtmlCidState(html: string): { valid: true; hasEmbeddedLogoCid: boolean } | { valid: false } {
  const matches = Array.from(html.matchAll(/\bcid:([^\s"'<>)]*)/gi));
  if (matches.length === 0) {
    return { valid: true, hasEmbeddedLogoCid: false };
  }
  if (matches.length !== 1 || matches[0]?.[1] !== MAIL_LOGO_CID) {
    return { valid: false };
  }
  const exactAttr = `src="cid:${MAIL_LOGO_CID}"`;
  if (!html.includes(exactAttr)) {
    return { valid: false };
  }
  return { valid: true, hasEmbeddedLogoCid: true };
}

export function validateOutboundMailParts(input: {
  text: string;
  html: string;
  attachments?: readonly OutboundMailAttachment[];
  inlineImages?: readonly MailInlineImage[];
}): OutboundMailPartsValidationResult {
  if (typeof input.text !== "string" || typeof input.html !== "string") {
    return { ok: false, reason: "invalid_body" };
  }

  const textBytes = Buffer.byteLength(input.text, "utf8");
  const htmlBytes = Buffer.byteLength(input.html, "utf8");
  if (
    input.text.length > MAX_TEXT_BODY_LENGTH ||
    textBytes > TEXT_UTF8_MAX_BYTES ||
    htmlBytes > MAX_RENDERED_HTML_BYTES
  ) {
    return { ok: false, reason: "message_too_large" };
  }

  let cleanAttachments: OutboundMailAttachment[] | undefined;
  if (input.attachments !== undefined) {
    if (!Array.isArray(input.attachments) || input.attachments.length > 1) {
      return { ok: false, reason: "invalid_attachments" };
    }
    if (input.attachments.length === 1) {
      const att = input.attachments[0];
      if (
        !att ||
        typeof att !== "object" ||
        hasForbiddenTransportKeys(att) ||
        typeof att.filename !== "string" ||
        !isSafeFilenameBasename(att.filename) ||
        att.contentType !== "application/pdf" ||
        !Buffer.isBuffer(att.content) ||
        att.content.byteLength <= PDF_SIGNATURE.byteLength ||
        att.content.byteLength > RECEIPT_PDF_MAX_BYTES ||
        !att.content.subarray(0, PDF_SIGNATURE.byteLength).equals(PDF_SIGNATURE)
      ) {
        return { ok: false, reason: "invalid_attachments" };
      }
      cleanAttachments = [
        {
          filename: att.filename,
          contentType: "application/pdf",
          content: att.content,
        },
      ];
    }
  }

  if (input.inlineImages !== undefined && (!Array.isArray(input.inlineImages) || input.inlineImages.length > 1)) {
    return { ok: false, reason: "invalid_inline_images" };
  }

  const cidState = inspectHtmlCidState(input.html);
  if (!cidState.valid) {
    return { ok: false, reason: "invalid_cid_reference" };
  }

  const rawInline = input.inlineImages && input.inlineImages.length === 1 ? input.inlineImages[0] : undefined;
  if (cidState.hasEmbeddedLogoCid !== Boolean(rawInline)) {
    return { ok: false, reason: "cid_inline_mismatch" };
  }

  let cleanInlineImages: MailInlineImage[] | undefined;
  if (rawInline !== undefined) {
    if (
      typeof rawInline !== "object" ||
      rawInline === null ||
      hasForbiddenTransportKeys(rawInline) ||
      rawInline.cid !== MAIL_LOGO_CID ||
      rawInline.contentType !== "image/png" ||
      typeof rawInline.filename !== "string" ||
      !isSafeFilenameBasename(rawInline.filename) ||
      !ALLOWLISTED_MAIL_LOGO_FILENAMES.has(rawInline.filename) ||
      !isValidBoundedInlinePng(rawInline.content)
    ) {
      return { ok: false, reason: "invalid_inline_images" };
    }
    cleanInlineImages = [
      {
        cid: MAIL_LOGO_CID,
        filename: rawInline.filename,
        contentType: "image/png",
        content: rawInline.content,
      },
    ];
  }

  const binaryBytes =
    (cleanAttachments?.[0]?.content.byteLength ?? 0) + (cleanInlineImages?.[0]?.content.byteLength ?? 0);
  if (binaryBytes > MAX_COMBINED_BINARY_ATTACHMENT_BYTES) {
    return { ok: false, reason: "attachments_too_large" };
  }
  if (textBytes + htmlBytes + binaryBytes > SMTP_MAX_RAW_MESSAGE_BYTES) {
    return { ok: false, reason: "message_too_large" };
  }

  return {
    ok: true,
    attachments: cleanAttachments,
    inlineImages: cleanInlineImages,
  };
}

export function toSmtpAttachments(
  attachments: readonly OutboundMailAttachment[] | undefined,
  inlineImages: readonly MailInlineImage[] | undefined,
): SmtpTransportAttachment[] | undefined {
  const combined: SmtpTransportAttachment[] = [];
  if (attachments) {
    for (const { filename, content, contentType } of attachments) {
      combined.push({ filename, content, contentType });
    }
  }
  if (inlineImages) {
    for (const { filename, content, cid } of inlineImages) {
      combined.push({
        filename,
        content,
        contentType: "image/png",
        cid,
        contentDisposition: "inline",
      });
    }
  }
  return combined.length > 0 ? combined : undefined;
}

export function toGraphFileAttachments(
  attachments: readonly OutboundMailAttachment[] | undefined,
  inlineImages: readonly MailInlineImage[] | undefined,
): GraphMailFileAttachmentPayload[] | undefined {
  const combined: GraphMailFileAttachmentPayload[] = [];
  if (attachments) {
    for (const { filename, contentType, content } of attachments) {
      combined.push({
        "@odata.type": "#microsoft.graph.fileAttachment",
        name: filename,
        contentType,
        contentBytes: content.toString("base64"),
      });
    }
  }
  if (inlineImages) {
    for (const { filename, content, cid } of inlineImages) {
      combined.push({
        "@odata.type": "#microsoft.graph.fileAttachment",
        name: filename,
        contentType: "image/png",
        contentBytes: content.toString("base64"),
        isInline: true,
        contentId: cid,
      });
    }
  }
  return combined.length > 0 ? combined : undefined;
}

export interface ConnectionTestMailDeps {
  settings: SettingsStore;
  config: { canonicalOrigin: string };
  clock: Clock;
  logger: Logger;
}

export interface PreparedConnectionTestMail {
  subject: string;
  text: string;
  html: string;
  inlineImages: MailInlineImage[] | undefined;
}

/**
 * Renders an administrative SMTP or Microsoft Graph connection-test message through
 * the saved `jobs.mail.branding` setting before wire I/O, failing open to the
 * unbranded delivery HTML envelope on any settings, logo, or renderer error.
 */
export async function prepareBrandedConnectionTestMail(
  deps: ConnectionTestMailDeps,
  spec: {
    template: "integration.smtp.test" | "integration.graph.test";
    subject: string;
    text: string;
  },
): Promise<PreparedConnectionTestMail> {
  const correlationId = getRequestContext()?.correlationId;
  const context = { correlationId, template: spec.template };
  const base = {
    subject: spec.subject,
    text: spec.text,
    html: wrapDeliveryHtmlDocument(`<p>${escapeHtmlText(spec.text)}</p>`),
  };

  try {
    const branding = await readDeliveryMailBranding(deps, context);
    const rendered = brandMailContent(deps, branding, base, context);
    const validated = validateOutboundMailParts({
      text: rendered.text,
      html: rendered.html,
      inlineImages: rendered.inlineImages,
    });
    if (!validated.ok) {
      deps.logger.warn("mail.branding.fallback", {
        correlationId,
        template: spec.template,
        reasonCode: "MAIL_BRANDING_RENDER_FAILED",
      });
      return { ...base, inlineImages: undefined };
    }
    return {
      subject: spec.subject,
      text: rendered.text,
      html: rendered.html,
      inlineImages: validated.inlineImages,
    };
  } catch {
    deps.logger.warn("mail.branding.fallback", {
      correlationId,
      template: spec.template,
      reasonCode: "MAIL_BRANDING_RENDER_FAILED",
    });
    return { ...base, inlineImages: undefined };
  }
}
