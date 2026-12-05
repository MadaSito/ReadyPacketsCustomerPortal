import { z } from "zod";
import { wrapDeliveryHtmlDocument } from "../mailTemplates/sanitizer.js";

export const MAIL_BRANDING_TEST_TEMPLATE = "jobs.mail.branding_test";
export const mailBrandingSampleSchema = z.enum(["notice", "button", "long"]);
export type MailBrandingSample = z.infer<typeof mailBrandingSampleSchema>;

export function brandingSample(sample: MailBrandingSample, canonicalOrigin: string) {
  const subject = "[TEST] ReadyPackets e-mail branding";
  const opening = "Hello Zeus Greene,";
  const details = "There is an update for project Ice Queen (RPCUS-A1B2CJJG5).";
  const intro = `<p>${opening}</p><p>${details}</p>`;
  if (sample === "button") {
    const url = new URL("/orders", canonicalOrigin);
    const safe = url.protocol === "https:" && !url.username && !url.password;
    const href = url.href.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const link = safe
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
      subject, text: `${opening}\n\n${details}\n\nNext steps\n${guidance}\n\nProject: Ice Queen\nReference: RPCUS-A1B2CJJG5`,
      html: wrapDeliveryHtmlDocument(`${intro}<h2>Next steps</h2><p>${guidance}</p><ul><li>Project: Ice Queen</li><li>Reference: RPCUS-A1B2CJJG5</li></ul>`),
    };
  }
  return { subject, text: `${opening}\n\n${details}`, html: wrapDeliveryHtmlDocument(intro) };
}
