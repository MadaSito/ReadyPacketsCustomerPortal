import { z } from "zod";
import { wrapDeliveryHtmlDocument } from "../mailTemplates/sanitizer.js";

export const MAIL_BRANDING_TEST_TEMPLATE = "jobs.mail.branding_test";
export const mailBrandingSampleSchema = z.enum(["notice", "button", "long"]);
export type MailBrandingSample = z.infer<typeof mailBrandingSampleSchema>;

/**
 * Synthetic button target for previews on non-https origins (for example an http loopback dev
 * build). It uses the reserved `.invalid` TLD (RFC 6761) and never reaches the frame: preview
 * rendering removes every href. Delivered test mail never uses it.
 */
export const MAIL_BRANDING_PREVIEW_SYNTHETIC_HREF = "https://portal.example.invalid/orders";

export type BrandingSampleOptions = {
  /** Inert preview only: keep the branded button even when the canonical origin is not https. */
  preview?: boolean;
};

export function brandingSample(sample: MailBrandingSample, canonicalOrigin: string, options: BrandingSampleOptions = {}) {
  const subject = "[TEST] ReadyPackets e-mail branding";
  const opening = "Hello Zeus Greene,";
  const details = "There is an update for project Ice Queen (RPCUS-ZEUGREE-A1B2C3D4).";
  const intro = `<p>${opening}</p><p>${details}</p>`;
  if (sample === "button") {
    const url = new URL("/orders", canonicalOrigin);
    const safe = url.protocol === "https:" && !url.username && !url.password;
    const target = safe ? url.href : options.preview === true ? MAIL_BRANDING_PREVIEW_SYNTHETIC_HREF : null;
    const href = (target ?? "").replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const link = target
      ? `<a href="${href}" data-rp-button="primary" rel="noopener noreferrer">Open ReadyPackets</a>`
      : "Open ReadyPackets";
    return {
      subject, text: `${opening}\n\n${details}\n\nOpen ReadyPackets${safe ? `:\n${url.href}` : "."}`,
      html: wrapDeliveryHtmlDocument(`${intro}<p>${link}</p>`),
    };
  }
  if (sample === "long") {
    const guidance = "Review the current details, confirm your preferred contact information, and send us any questions through the portal.";
    return {
      subject, text: `${opening}\n\n${details}\n\nNext steps\n${guidance}\n\nProject: Ice Queen\nReference: RPCUS-ZEUGREE-A1B2C3D4`,
      html: wrapDeliveryHtmlDocument(`${intro}<h2>Next steps</h2><p>${guidance}</p><ul><li>Project: Ice Queen</li><li>Reference: RPCUS-ZEUGREE-A1B2C3D4</li></ul>`),
    };
  }
  return { subject, text: `${opening}\n\n${details}`, html: wrapDeliveryHtmlDocument(intro) };
}
