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

/** Exact `img[src]` attribute value emitted by `renderBrandedMail` in embedded-logo mode. */
export const MAIL_EMBEDDED_LOGO_SRC = `cid:${MAIL_LOGO_CID}`;

/**
 * Explicit transport headrooms above template-renderer caps (`MAX_TEXT_BODY_LENGTH = 65_536` chars,
 * `MAX_RENDERED_HTML_BYTES = 512 KiB` UTF-8 bytes) so pre-brand / fallback messages carrying bounded
 * server-owned appendices (`prependOrderContext` and `MailEngine.#customerReceiptLink` in
 * `jobs/mail.ts`) remain deliverable when branding is disabled or falls open.
 */
export const SERVER_OWNED_TEXT_APPENDIX_ALLOWANCE = 8_192;
export const SERVER_OWNED_HTML_APPENDIX_ALLOWANCE = 16_384;
export const MAX_TRANSPORT_TEXT_CHARS = MAX_TEXT_BODY_LENGTH + SERVER_OWNED_TEXT_APPENDIX_ALLOWANCE;
export const MAX_TRANSPORT_HTML_UTF8_BYTES = MAX_RENDERED_HTML_BYTES + SERVER_OWNED_HTML_APPENDIX_ALLOWANCE;
export const MAX_TRANSPORT_HTML_CHARS = MAX_TRANSPORT_HTML_UTF8_BYTES;

const TEXT_UTF8_MAX_BYTES = MAX_TRANSPORT_TEXT_CHARS * 4;
const MAX_COMBINED_BINARY_ATTACHMENT_BYTES = RECEIPT_PDF_MAX_BYTES + MAX_MAIL_INLINE_IMAGE_BYTES;
export const SMTP_MAX_RAW_MESSAGE_BYTES =
  MAX_TRANSPORT_HTML_UTF8_BYTES + TEXT_UTF8_MAX_BYTES + MAX_COMBINED_BINARY_ATTACHMENT_BYTES;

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

const URL_BEARING_HTML_ATTRS: ReadonlySet<string> = new Set([
  "src",
  "href",
  "xlink:href",
  "action",
  "formaction",
  "data",
  "poster",
  "background",
  "cite",
  "longdesc",
  "usemap",
  "profile",
  "codebase",
  "archive",
  "icon",
  "manifest",
  "ping",
  "dynsrc",
  "lowsrc",
]);

const NAMED_SCHEME_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  colon: ":",
  tab: "\t",
  newline: "\n",
  quot: '"',
  apos: "'",
  lt: "<",
  gt: ">",
};

function isAsciiAlpha(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isSchemeChar(code: number, first: boolean): boolean {
  if (isAsciiAlpha(code)) return true;
  if (first) return false;
  return (
    (code >= 0x30 && code <= 0x39) ||
    code === 0x2b /* + */ ||
    code === 0x2d /* - */ ||
    code === 0x2e /* . */
  );
}

function isHtmlWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d;
}

/**
 * Single-pass HTML character reference decoder (numeric decimal/hex with optional semicolon + common named entities)
 * bounded to the prefix needed for URL scheme and CSS inspection.
 */
function decodeHtmlEntitiesBounded(raw: string, maxChars = 4096): string {
  const limit = Math.min(raw.length, maxChars);
  let out = "";
  let i = 0;
  while (i < limit) {
    if (raw.charCodeAt(i) !== 0x26 /* & */) {
      out += raw[i]!;
      i += 1;
      continue;
    }
    if (i + 2 < limit && raw.charCodeAt(i + 1) === 0x23 /* # */) {
      const next = raw.charCodeAt(i + 2);
      if (next === 0x78 /* x */ || next === 0x58 /* X */) {
        let j = i + 3;
        while (j < limit && j - (i + 3) < 6 && /[0-9a-fA-F]/.test(raw[j]!)) j += 1;
        if (j > i + 3) {
          const cp = Number.parseInt(raw.slice(i + 3, j), 16);
          if (j < limit && raw.charCodeAt(j) === 0x3b /* ; */) j += 1;
          out += cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "\ufffd";
          i = j;
          continue;
        }
      } else {
        let j = i + 2;
        while (j < limit && j - (i + 2) < 7 && raw.charCodeAt(j) >= 0x30 && raw.charCodeAt(j) <= 0x39) j += 1;
        if (j > i + 2) {
          const cp = Number.parseInt(raw.slice(i + 2, j), 10);
          if (j < limit && raw.charCodeAt(j) === 0x3b /* ; */) j += 1;
          out += cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "\ufffd";
          i = j;
          continue;
        }
      }
    }
    let semi = i + 1;
    while (semi < limit && semi - (i + 1) < 12 && isAsciiAlpha(raw.charCodeAt(semi))) semi += 1;
    if (semi > i + 1 && semi < limit && raw.charCodeAt(semi) === 0x3b /* ; */) {
      const name = raw.slice(i + 1, semi).toLowerCase();
      const replacement = NAMED_SCHEME_ENTITIES[name];
      if (replacement !== undefined) {
        out += replacement;
        i = semi + 1;
        continue;
      }
    }
    out += "&";
    i += 1;
  }
  return out;
}

/**
 * Extracts the RFC 3986 URL scheme after HTML entity decoding and WHATWG C0/space stripping.
 * Returns `null` when the value has no scheme before path/query/fragment delimiters.
 */
function extractNormalizedUrlScheme(rawValue: string): string | null {
  const decoded = decodeHtmlEntitiesBounded(rawValue, 256);
  let scheme = "";
  for (let i = 0; i < decoded.length; i += 1) {
    const code = decoded.charCodeAt(i);
    if (code <= 0x20) continue;
    if (code === 0x3a /* : */) {
      return scheme.length > 0 ? scheme.toLowerCase() : null;
    }
    if (!isSchemeChar(code, scheme.length === 0) || scheme.length >= 16) {
      return null;
    }
    scheme += decoded[i]!;
  }
  return null;
}

function decodeCssEscapesAndComments(css: string): string {
  let out = "";
  let i = 0;
  while (i < css.length) {
    if (css.charCodeAt(i) === 0x2f /* / */ && css.charCodeAt(i + 1) === 0x2a /* * */) {
      const end = css.indexOf("*/", i + 2);
      i = end === -1 ? css.length : end + 2;
      continue;
    }
    if (css.charCodeAt(i) === 0x5c /* \ */ && i + 1 < css.length) {
      let j = i + 1;
      while (j < css.length && j - (i + 1) < 6 && /[0-9a-fA-F]/.test(css[j]!)) j += 1;
      if (j > i + 1) {
        const cp = Number.parseInt(css.slice(i + 1, j), 16);
        if (j < css.length && isHtmlWhitespace(css.charCodeAt(j))) j += 1;
        out += cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "\ufffd";
        i = j;
        continue;
      }
      out += css[i + 1]!;
      i += 2;
      continue;
    }
    out += css[i]!;
    i += 1;
  }
  return out;
}

function cssContainsCidUrl(rawCss: string): boolean {
  const css = decodeCssEscapesAndComments(rawCss);
  const lower = css.toLowerCase();
  let pos = 0;
  while (pos < lower.length) {
    const idx = lower.indexOf("url(", pos);
    if (idx === -1) break;
    const prev = idx > 0 ? lower.charCodeAt(idx - 1) : 0x20;
    const prevIsIdent = isAsciiAlpha(prev) || (prev >= 0x30 && prev <= 0x39) || prev === 0x2d || prev === 0x5f;
    let cur = idx + 4;
    if (!prevIsIdent) {
      while (cur < css.length && css.charCodeAt(cur) <= 0x20) cur += 1;
      let argEnd = cur;
      if (cur < css.length && (css[cur] === '"' || css[cur] === "'")) {
        const quote = css[cur]!;
        cur += 1;
        argEnd = css.indexOf(quote, cur);
        if (argEnd === -1) argEnd = css.length;
      } else {
        while (argEnd < css.length && css[argEnd] !== ")" && css.charCodeAt(argEnd) > 0x20) argEnd += 1;
      }
      if (extractNormalizedUrlScheme(css.slice(cur, argEnd)) === "cid") {
        return true;
      }
    }
    pos = idx + 4;
  }
  return false;
}

function trimLeadingAsciiControlsAndSpaces(value: string, alsoStripQuotes = false): string {
  let idx = 0;
  while (idx < value.length) {
    const code = value.charCodeAt(idx);
    if (code <= 0x20 || (alsoStripQuotes && (code === 0x22 /* " */ || code === 0x27 /* ' */))) {
      idx += 1;
      continue;
    }
    break;
  }
  return idx === 0 ? value : value.slice(idx);
}

function srcsetContainsCidUrl(rawValue: string): boolean {
  const candidates = rawValue.split(",");
  for (const candidate of candidates) {
    const trimmed = trimLeadingAsciiControlsAndSpaces(candidate);
    let end = 0;
    while (end < trimmed.length && trimmed.charCodeAt(end) > 0x20) end += 1;
    if (end > 0 && extractNormalizedUrlScheme(trimmed.slice(0, end)) === "cid") {
      return true;
    }
  }
  return false;
}

function metaRefreshContainsCidUrl(rawValue: string): boolean {
  const decoded = decodeHtmlEntitiesBounded(rawValue, 512);
  const semi = decoded.indexOf(";");
  if (semi === -1) return false;
  let rest = trimLeadingAsciiControlsAndSpaces(decoded.slice(semi + 1));
  if (rest.slice(0, 4).toLowerCase() === "url=") {
    rest = trimLeadingAsciiControlsAndSpaces(rest.slice(4), true);
  }
  return extractNormalizedUrlScheme(rest) === "cid";
}

function findRawTextCloseTag(html: string, fromIndex: number, tagName: "title" | "style"): number {
  let searchFrom = fromIndex;
  while (searchFrom < html.length) {
    const idx = html.indexOf("</", searchFrom);
    if (idx === -1) return -1;
    const nameStart = idx + 2;
    const after = nameStart + tagName.length;
    if (after > html.length) return -1;
    let matched = true;
    for (let k = 0; k < tagName.length; k += 1) {
      const ch = html.charCodeAt(nameStart + k);
      const folded = ch >= 0x41 && ch <= 0x5a ? ch + 0x20 : ch;
      if (folded !== tagName.charCodeAt(k)) {
        matched = false;
        break;
      }
    }
    if (matched) {
      const nextCode = after < html.length ? html.charCodeAt(after) : 0;
      if (isHtmlWhitespace(nextCode) || nextCode === 0x3e /* > */ || nextCode === 0x2f /* / */) {
        return idx;
      }
    }
    searchFrom = nameStart;
  }
  return -1;
}

/**
 * Canonical-output transport guard scoped to trusted server-generated mail HTML (`sanitizer.ts`
 * and `brandLayout.ts` — not a general untrusted-HTML sanitizer or browser-equivalent parser).
 * Inspects URL-bearing HTML attributes, `srcset`, `<meta>` refresh directives, and CSS `url(...)`
 * tokens while ignoring plain text nodes, `<title>` text, and path/query substrings of `https:` /
 * `mailto:` URLs. Accepts `cid:` if and only if it appears as a single
 * `<img src="cid:logo@brand.readypackets">` attribute outside conditional comments.
 */
function inspectHtmlCidState(
  html: string,
  insideConditionalComment = false,
): { valid: true; hasEmbeddedLogoCid: boolean } | { valid: false } {
  let embeddedLogoCount = 0;
  let i = 0;

  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;

    // HTML comment (`<!-- ... -->`), including MSO conditional comments (`<!--[if mso]>...<![endif]-->`)
    if (html.slice(lt, lt + 4) === "<!--") {
      const commentEnd = html.indexOf("-->", lt + 4);
      const inner = commentEnd === -1 ? html.slice(lt + 4) : html.slice(lt + 4, commentEnd);
      if (/^\[if\b/i.test(inner)) {
        const openEnd = inner.indexOf("]>");
        if (openEnd !== -1) {
          const endifIdx = inner.toLowerCase().lastIndexOf("<![endif]");
          const conditionalHtml = inner.slice(openEnd + 2, endifIdx === -1 ? inner.length : endifIdx);
          const nested = inspectHtmlCidState(conditionalHtml, true);
          if (!nested.valid || nested.hasEmbeddedLogoCid) {
            return { valid: false };
          }
        }
      }
      if (commentEnd === -1) break;
      i = commentEnd + 3;
      continue;
    }

    const nextCode = lt + 1 < html.length ? html.charCodeAt(lt + 1) : 0;
    // Declaration (`<!doctype ...>` / `<![endif]-->`) or processing instruction (`<?...?>`)
    if (nextCode === 0x21 /* ! */ || nextCode === 0x3f /* ? */) {
      const gt = html.indexOf(">", lt + 2);
      if (gt === -1) break;
      i = gt + 1;
      continue;
    }

    // Closing tag (`</...>`)
    if (nextCode === 0x2f /* / */) {
      const gt = html.indexOf(">", lt + 2);
      if (gt === -1) break;
      i = gt + 1;
      continue;
    }

    // Plain `<` in text (if not starting a tag name)
    if (!isAsciiAlpha(nextCode)) {
      i = lt + 1;
      continue;
    }

    // Opening / self-closing element tag
    let cur = lt + 1;
    while (
      cur < html.length &&
      !isHtmlWhitespace(html.charCodeAt(cur)) &&
      html.charCodeAt(cur) !== 0x3e /* > */ &&
      html.charCodeAt(cur) !== 0x2f /* / */
    ) {
      cur += 1;
    }
    const tagName = html.slice(lt + 1, cur).toLowerCase();
    let seenImgSrc = false;
    let tagHasEmbeddedLogoSrc = false;
    let selfClosing = false;

    while (cur < html.length) {
      while (cur < html.length && isHtmlWhitespace(html.charCodeAt(cur))) cur += 1;
      if (cur >= html.length) break;
      const ch = html.charCodeAt(cur);
      if (ch === 0x3e /* > */) {
        cur += 1;
        break;
      }
      if (ch === 0x2f /* / */) {
        selfClosing = true;
        cur += 1;
        if (cur < html.length && html.charCodeAt(cur) === 0x3e /* > */) {
          cur += 1;
          break;
        }
        continue;
      }

      // Attribute name
      const attrStart = cur;
      while (
        cur < html.length &&
        !isHtmlWhitespace(html.charCodeAt(cur)) &&
        html.charCodeAt(cur) !== 0x3d /* = */ &&
        html.charCodeAt(cur) !== 0x3e /* > */ &&
        html.charCodeAt(cur) !== 0x2f /* / */
      ) {
        cur += 1;
      }
      const attrName = html.slice(attrStart, cur).toLowerCase();
      while (cur < html.length && isHtmlWhitespace(html.charCodeAt(cur))) cur += 1;

      let quoteChar: '"' | "'" | "" = "";
      let quoteClosed = true;
      let rawValue = "";
      if (cur < html.length && html.charCodeAt(cur) === 0x3d /* = */) {
        cur += 1;
        while (cur < html.length && isHtmlWhitespace(html.charCodeAt(cur))) cur += 1;
        if (cur < html.length) {
          const q = html[cur]!;
          if (q === '"' || q === "'") {
            quoteChar = q;
            cur += 1;
            const endQuote = html.indexOf(q, cur);
            if (endQuote === -1) {
              quoteClosed = false;
              rawValue = html.slice(cur);
              cur = html.length;
            } else {
              rawValue = html.slice(cur, endQuote);
              cur = endQuote + 1;
            }
          } else {
            const valStart = cur;
            while (
              cur < html.length &&
              !isHtmlWhitespace(html.charCodeAt(cur)) &&
              html.charCodeAt(cur) !== 0x3e /* > */
            ) {
              cur += 1;
            }
            rawValue = html.slice(valStart, cur);
          }
        }
      }

      if (tagName === "img" && attrName === "src") {
        if (seenImgSrc && (tagHasEmbeddedLogoSrc || extractNormalizedUrlScheme(rawValue) === "cid")) {
          return { valid: false };
        }
        seenImgSrc = true;
      }

      if (attrName === "style") {
        if (cssContainsCidUrl(decodeHtmlEntitiesBounded(rawValue, 8192))) {
          return { valid: false };
        }
      } else if (attrName === "srcset" || attrName === "imagesrcset") {
        if (srcsetContainsCidUrl(rawValue)) {
          return { valid: false };
        }
      } else if (tagName === "meta" && attrName === "content") {
        if (metaRefreshContainsCidUrl(rawValue)) {
          return { valid: false };
        }
      } else if (URL_BEARING_HTML_ATTRS.has(attrName)) {
        if (extractNormalizedUrlScheme(rawValue) === "cid") {
          if (
            insideConditionalComment ||
            tagName !== "img" ||
            attrName !== "src" ||
            quoteChar !== '"' ||
            !quoteClosed ||
            rawValue !== MAIL_EMBEDDED_LOGO_SRC
          ) {
            return { valid: false };
          }
          tagHasEmbeddedLogoSrc = true;
          embeddedLogoCount += 1;
          if (embeddedLogoCount > 1) {
            return { valid: false };
          }
        }
      }
    }

    // Raw-text elements: `<title>` (plain text, e.g. escaped subject) and `<style>` (CSS rules)
    if (!selfClosing && (tagName === "title" || tagName === "style")) {
      const closeIdx = findRawTextCloseTag(html, cur, tagName);
      const rawContent = closeIdx === -1 ? html.slice(cur) : html.slice(cur, closeIdx);
      if (tagName === "style" && cssContainsCidUrl(rawContent)) {
        return { valid: false };
      }
      if (closeIdx === -1) break;
      const closeGt = html.indexOf(">", closeIdx + 2);
      if (closeGt === -1) break;
      i = closeGt + 1;
      continue;
    }

    i = cur;
  }

  return { valid: true, hasEmbeddedLogoCid: embeddedLogoCount === 1 };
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

  if (
    input.text.length > MAX_TRANSPORT_TEXT_CHARS ||
    input.html.length > MAX_TRANSPORT_HTML_CHARS
  ) {
    return { ok: false, reason: "message_too_large" };
  }

  const textBytes = Buffer.byteLength(input.text, "utf8");
  const htmlBytes = Buffer.byteLength(input.html, "utf8");
  if (
    textBytes > TEXT_UTF8_MAX_BYTES ||
    htmlBytes > MAX_TRANSPORT_HTML_UTF8_BYTES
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
