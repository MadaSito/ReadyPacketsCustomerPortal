import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { MAIL_BRANDING_DEFAULT, type MailBranding } from "../../../shared/mailBranding.js";
import { renderBrandedMail } from "../mailTemplates/brandLayout.js";
import { loadMailPreviewLogo } from "./mailBranding.js";
import { MAIL_BRANDING_PREVIEW_SYNTHETIC_HREF, brandingSample } from "./mailBrandingSamples.js";

type JsdomModule = { JSDOM: new (html: string) => { window: { document: Document } } };
const { JSDOM } = createRequire(import.meta.url)("jsdom") as JsdomModule;

const ORIGINS = ["http://127.0.0.1:3000", "http://localhost:5000", "https://portal.example.test"] as const;
const ACCENT = "#1F4E79";

function preview(origin: string, branding: MailBranding) {
  const content = brandingSample("button", origin, { preview: true });
  return renderBrandedMail({
    ...content, branding, canonicalOrigin: origin, year: 2026, logo: loadMailPreviewLogo(branding), mode: "preview",
  });
}

describe("mail branding samples (F1: button sample preview)", () => {
  for (const origin of ORIGINS) {
    it(`preview of the button sample on ${origin} shows the inert accent button cell and no href`, () => {
      const branding = { ...MAIL_BRANDING_DEFAULT, accentColor: ACCENT };
      const { html, text } = preview(origin, branding);
      const doc = new JSDOM(html).window.document;
      const cell = doc.querySelector(`td[bgcolor="${ACCENT}"]`);
      expect(cell).not.toBeNull();
      expect(cell!.getAttribute("style")).toContain(`background-color:${ACCENT}`);
      const button = cell!.querySelector("span.rp-btn");
      expect(button?.textContent).toBe("Open ReadyPackets");
      expect(button!.getAttribute("style")).toContain("padding:12px 24px");
      expect(doc.querySelector("a")).toBeNull();
      expect(html).not.toMatch(/href/i);
      expect(html).not.toContain("example.invalid");
      expect(text).not.toContain("example.invalid");
    });
  }

  it("test sends on a non-https origin keep the honest no-link text and never use the synthetic href", () => {
    for (const options of [undefined, {}, { preview: false }]) {
      const content = brandingSample("button", "http://127.0.0.1:3000", options);
      expect(content.html).not.toContain("<a ");
      expect(content.html).not.toContain(MAIL_BRANDING_PREVIEW_SYNTHETIC_HREF);
      expect(content.html).toContain("Open ReadyPackets");
      expect(content.text).toContain("Open ReadyPackets.");
    }
  });

  it("https origins use the real portal link for test sends and previews alike", () => {
    for (const options of [undefined, { preview: true }]) {
      const content = brandingSample("button", "https://portal.example.test", options);
      expect(content.html).toContain('href="https://portal.example.test/orders"');
      expect(content.html).not.toContain(MAIL_BRANDING_PREVIEW_SYNTHETIC_HREF);
    }
  });

  it("the synthetic href is https on the reserved .invalid TLD", () => {
    const url = new URL(MAIL_BRANDING_PREVIEW_SYNTHETIC_HREF);
    expect(url.protocol).toBe("https:");
    expect(url.hostname.endsWith(".invalid")).toBe(true);
  });
});
