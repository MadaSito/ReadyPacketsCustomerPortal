/**
 * Keyboard access for inert preview documents served at `GET /api/mail/preview/<id>`.
 *
 * Preview documents are inert: no links, no scripts. That means they have no focusable content.
 * Chromium treats an iframe as a focus scope and only stops on focusable content inside it, so a
 * keyboard user could not reach the frame or scroll a message taller than the frame. In preview
 * mode only, every preview document gets exactly one focus target: a named region wrapping the
 * message. When it has focus, arrow keys, PageUp/PageDown and Space scroll the frame document.
 * The focus ring is two-tone (navy edge, white inner ring), so it shows on light and dark
 * backgrounds. The styling comes from the document `<style>` block, which the preview CSP allows
 * (`style-src 'unsafe-inline'`). Delivery output never uses this module.
 */
import { DELIVERY_HTML_PREFIX, DELIVERY_HTML_SUFFIX, unwrapDeliveryHtmlDocument } from "./sanitizer.js";

export const MAIL_PREVIEW_FOCUS_CLASS = "rp-focus";
export const MAIL_PREVIEW_FOCUS_LABEL = "Message preview, scrollable";

/** Opening tag of the single keyboard focus target in a preview document. */
export const MAIL_PREVIEW_FOCUS_OPEN =
  `<div class="${MAIL_PREVIEW_FOCUS_CLASS}" tabindex="0" role="region" aria-label="${MAIL_PREVIEW_FOCUS_LABEL}">`;
export const MAIL_PREVIEW_FOCUS_CLOSE = "</div>";

/** Focus-ring CSS for the preview wrapper; navy #0D1B2A edge plus a white inner ring. */
export const MAIL_PREVIEW_FOCUS_CSS =
  `.${MAIL_PREVIEW_FOCUS_CLASS}{display:block;min-height:100vh;outline:none;}` +
  `.${MAIL_PREVIEW_FOCUS_CLASS}:focus-visible{outline:3px solid #0D1B2A;outline-offset:-3px;box-shadow:inset 0 0 0 6px #FFFFFF;}`;

/**
 * Turn an unbranded preview fallback (a `wrapDeliveryHtmlDocument` / `inertPlainTextToDeliveryHtml`
 * document whose body is already inert) into a preview document with the single focus target.
 * Anything that is not exactly that shape is returned unchanged, because callers only pass
 * documents they built from those wrappers.
 */
export function wrapInertPreviewFallbackDocument(deliveryShapedDocument: string): string {
  const body = unwrapDeliveryHtmlDocument(deliveryShapedDocument);
  if (body === null) return deliveryShapedDocument;
  const head = DELIVERY_HTML_PREFIX.replace(
    "</head>",
    `<title>Message preview</title><style>body{margin:0;}${MAIL_PREVIEW_FOCUS_CSS}.${MAIL_PREVIEW_FOCUS_CLASS}{box-sizing:border-box;padding:8px;}</style></head>`,
  );
  return `${head}${MAIL_PREVIEW_FOCUS_OPEN}${body}${MAIL_PREVIEW_FOCUS_CLOSE}${DELIVERY_HTML_SUFFIX}`;
}
