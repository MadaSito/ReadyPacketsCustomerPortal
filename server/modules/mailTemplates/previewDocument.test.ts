import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { MAIL_BRANDING_DEFAULT } from "../../../shared/mailBranding.js";
import { brandingSample } from "../jobs/mailBrandingSamples.js";
import { renderBrandedMail, type BrandedLogo } from "./brandLayout.js";
import {
  MAIL_PREVIEW_FOCUS_CLASS,
  MAIL_PREVIEW_FOCUS_LABEL,
  wrapInertPreviewFallbackDocument,
} from "./previewDocument.js";
import { inertPlainTextToDeliveryHtml, projectInertMailPreviewHtml, wrapDeliveryHtmlDocument } from "./sanitizer.js";

type JsdomModule = { JSDOM: new (html: string) => { window: { document: Document } } };
const { JSDOM } = createRequire(import.meta.url)("jsdom") as JsdomModule;
const dom = (html: string) => new JSDOM(html).window.document;
const ORIGIN = "https://portal.example.test";
const SAMPLES = ["notice", "button", "long"] as const;

/** Exactly one tabindex in the document, on the named wrapper that holds all the body content. */
function expectSingleFocusWrapper(html: string): Element {
  expect(html.match(/tabindex/gi)).toHaveLength(1);
  const doc = dom(html);
  const focusables = doc.querySelectorAll("[tabindex]");
  expect(focusables).toHaveLength(1);
  const wrapper = focusables[0]!;
  expect(wrapper.tagName).toBe("DIV");
  expect(wrapper.classList.contains(MAIL_PREVIEW_FOCUS_CLASS)).toBe(true);
  expect(wrapper.getAttribute("tabindex")).toBe("0");
  expect(wrapper.getAttribute("role")).toBe("region");
  expect(wrapper.getAttribute("aria-label")).toBe(MAIL_PREVIEW_FOCUS_LABEL);
  expect(wrapper.parentElement).toBe(doc.body);
  expect(doc.body.children).toHaveLength(1);
  expect(doc.querySelectorAll("a, button, input, select, textarea, [href]")).toHaveLength(0);
  const css = Array.from(doc.querySelectorAll("style")).map((s) => s.textContent).join("");
  expect(css).toContain(`.${MAIL_PREVIEW_FOCUS_CLASS}:focus-visible{outline:3px solid #0D1B2A;`);
  return wrapper;
}

describe("preview documents have exactly one keyboard focus target (F4)", () => {
  for (const sample of SAMPLES) {
    it(`branded preview (${sample}) wraps the shell in the single focus region`, () => {
      const content = brandingSample(sample, ORIGIN, { preview: true });
      const { html } = renderBrandedMail({
        ...content, branding: MAIL_BRANDING_DEFAULT, canonicalOrigin: ORIGIN, year: 2026, logo: { mode: "none" }, mode: "preview",
      });
      const wrapper = expectSingleFocusWrapper(html);
      expect(wrapper.querySelector("[data-rp-mail-shell]")).not.toBeNull();
    });

    it(`delivery output (${sample}) has no tabindex and no preview wrapper`, () => {
      const content = brandingSample(sample, ORIGIN);
      for (const logo of [{ mode: "linked" }, { mode: "embedded" }, { mode: "none" }] as BrandedLogo[]) {
        const { html } = renderBrandedMail({
          ...content, branding: MAIL_BRANDING_DEFAULT, canonicalOrigin: ORIGIN, year: 2026, logo, mode: "delivery",
        });
        expect(html).not.toMatch(/tabindex/i);
        expect(html).not.toContain(MAIL_PREVIEW_FOCUS_CLASS);
        expect(html).not.toContain(MAIL_PREVIEW_FOCUS_LABEL);
      }
    });

    it(`unbranded fallback previews (${sample}) get the single focus region and keep their content`, () => {
      const content = brandingSample(sample, ORIGIN, { preview: true });
      const inert = projectInertMailPreviewHtml(content.html);
      expect(inert).not.toBe("");
      const html = wrapInertPreviewFallbackDocument(wrapDeliveryHtmlDocument(inert));
      const wrapper = expectSingleFocusWrapper(html);
      expect(wrapper.innerHTML).toBe(inert);
      expect(dom(html).title).toBe("Message preview");
    });
  }

  it("the plain-text fallback preview gets the single focus region", () => {
    const html = wrapInertPreviewFallbackDocument(inertPlainTextToDeliveryHtml("Hello Zeus Greene,\n\nProject Ice Queen <RPCUS-A1B2CJJG5>"));
    const wrapper = expectSingleFocusWrapper(html);
    expect(wrapper.textContent).toContain("Project Ice Queen <RPCUS-A1B2CJJG5>");
  });

  it("returns anything that is not a delivery-shaped document unchanged", () => {
    for (const input of ["", "<p>Hi</p>", "<!doctype html><html><body>x</body></html>"]) {
      expect(wrapInertPreviewFallbackDocument(input)).toBe(input);
    }
  });

  it("the delivery wrappers themselves stay free of tabindex", () => {
    expect(wrapDeliveryHtmlDocument("<p>Hi</p>")).not.toMatch(/tabindex/i);
    expect(inertPlainTextToDeliveryHtml("Hi")).not.toMatch(/tabindex/i);
  });
});
