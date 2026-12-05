import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { createTestDeps } from "../../../tests/helpers/fakes.js";
import { BRAND, MAIL_BRAND_FONT_PATHS, MAIL_BRAND_LOGO_PATHS } from "../../../shared/brand.js";
import { MAIL_BRANDING_DEFAULT, contrastRatio, type MailBranding } from "../../../shared/mailBranding.js";
import { registerComplianceMailTemplates } from "../compliance/mail.js";
import { registerEngagementMailTemplates } from "../engagement/mail.js";
import { IDENTITY_MAIL_TEMPLATES } from "../identity/mail.js";
import { createMailer, mailEngineFor } from "../jobs/mail.js";
import { registerRefundNotice } from "../jobs/refundSupport.js";
import { registerOrderMailTemplates } from "../orders/mail.js";
import { registerReferralsMailTemplates } from "../referrals/mail.js";
import { ensureGenericAutomationTemplateRegistered } from "./automationAction.js";
import {
  MAIL_LOGO_CID,
  MAIL_SHELL_MARKER,
  MailBrandingRenderError,
  brandedMailStyleValues,
  mailContrastPairs,
  renderBrandedMail,
  type BrandedLogo,
  type RenderBrandedMailInput,
} from "./brandLayout.js";
import {
  ALLOWED_DELIVERY_TAGS,
  MAX_TEXT_BODY_LENGTH,
  isMailUrlVariable,
  sanitizeTemplateHtmlOnSave,
  wrapDeliveryHtmlDocument,
} from "./sanitizer.js";
import { buildSystemTemplateMetadata, registerAdditionalShippedMailTemplates, renderShippedMail } from "./systemCatalogue.js";

interface JsdomModule {
  JSDOM: new (html: string) => { window: { document: Document } };
}
const { JSDOM } = createRequire(import.meta.url)("jsdom") as JsdomModule;

const ORIGIN = "https://portal.example.test";
const darkPng = readFileSync(new URL(`../../../client/public/${MAIL_BRAND_LOGO_PATHS.dark}`, import.meta.url));
const DATA_URI = `data:image/png;base64,${darkPng.toString("base64")}`;

const doc = (body: string) => wrapDeliveryHtmlDocument(sanitizeTemplateHtmlOnSave(body).html);
const SAMPLE_BODY =
  "<h1>Welcome, Zeus Greene</h1><p>Your order for project <strong>Ice Queen</strong> is ready.</p>" +
  '<p><a href="https://portal.example.test/orders/1" data-rp-button="primary">View your order</a></p>' +
  '<p>Read the <a href="https://portal.example.test/help">help centre</a>.</p>';

const base = (over: Partial<RenderBrandedMailInput> = {}, branding: Partial<MailBranding> = {}): RenderBrandedMailInput => ({
  mode: "delivery",
  subject: "Your order is ready",
  html: doc(SAMPLE_BODY),
  text: "Your order for project Ice Queen is ready.",
  branding: { ...MAIL_BRANDING_DEFAULT, ...branding },
  canonicalOrigin: ORIGIN,
  logo: { mode: "linked" },
  year: 2026,
  ...over,
});

const dom = (html: string) => new JSDOM(html).window.document;
const styleValues = (html: string) => Array.from(dom(html).querySelectorAll("[style]")).map((el) => el.getAttribute("style")!);

function expectRenderError(fn: () => unknown, code: MailBrandingRenderError["reasonCode"]) {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(MailBrandingRenderError);
    expect((error as MailBrandingRenderError).reasonCode).toBe(code);
    expect((error as Error).message).not.toMatch(/Zeus|Ice Queen|<|@/);
    return;
  }
  throw new Error("expected renderBrandedMail to throw");
}

describe("renderBrandedMail shell", () => {
  it("emits a lang/dir/title document with one marked presentation shell and header → body → footer order", () => {
    const { html } = renderBrandedMail(base({ subject: 'Order <b>"Ice Queen"</b> & more' }));
    expect(html.startsWith('<!doctype html><html lang="en" dir="ltr">')).toBe(true);
    expect(html).toContain("<title>Order &lt;b&gt;&quot;Ice Queen&quot;&lt;/b&gt; &amp; more</title>");
    expect(html).toContain('<meta name="color-scheme" content="light dark">');
    expect(html).toContain('<meta name="supported-color-schemes" content="light dark">');
    expect(html.split(MAIL_SHELL_MARKER)).toHaveLength(2);
    const d = dom(html);
    const shell = d.querySelector("[data-rp-mail-shell]")!;
    expect(shell.getAttribute("role")).toBe("presentation");
    const text = d.body.textContent!;
    expect(text.indexOf("Welcome, Zeus Greene")).toBeGreaterThan(-1);
    expect(text.indexOf("Welcome, Zeus Greene")).toBeLessThan(text.indexOf(BRAND.companyLegalName));
    expect(d.querySelector("img")!.compareDocumentPosition(d.querySelector("h1")!) & 4).toBe(4);
    expect(html).toContain("max-width:600px");
  });

  it("has no hidden text, preheader, background image or tracking pixel", () => {
    const { html } = renderBrandedMail(base());
    expect(html).not.toMatch(/display:\s*none|visibility:\s*hidden|mso-hide|background-image|url\((?!'https:\/\/portal\.example\.test\/fonts\/)/i);
    expect(html).not.toMatch(/width="1"|height="1"/);
    expect(dom(html).querySelectorAll("img")).toHaveLength(1);
  });

  it("is deterministic", () => {
    expect(renderBrandedMail(base())).toEqual(renderBrandedMail(base()));
  });

  it("strictly re-parses serialiser output including rel attributes and keeps them on links", () => {
    const { html } = renderBrandedMail(base({ html: wrapDeliveryHtmlDocument('<p><a href="https://portal.example.test/r" rel="noopener noreferrer">Receipt</a></p>') }));
    expect(html).toContain('<a href="https://portal.example.test/r" rel="noopener noreferrer" class="rp-link"');
  });

  it("throws when the delivery envelope is not byte-exact", () => {
    const good = doc("<p>Hello</p>");
    for (const bad of [good.replace("<!doctype html>", "<!DOCTYPE html>"), `${good} `, "<p>Hello</p>", good.replace("<head>", "<head><style></style>")]) {
      expectRenderError(() => renderBrandedMail(base({ html: bad })), "MAIL_BRANDING_RENDER_FAILED");
    }
  });
});

describe("header and logo", () => {
  it("navy + linked uses the dark lockup at 200x60 from the canonical origin, alt styled for images-off", () => {
    const { html, embeddedLogo } = renderBrandedMail(base());
    const img = dom(html).querySelector("img")!;
    expect(img.getAttribute("src")).toBe(`${ORIGIN}/${MAIL_BRAND_LOGO_PATHS.dark}`);
    expect(img.getAttribute("alt")).toBe(BRAND.logoAccessibleName);
    expect([img.getAttribute("width"), img.getAttribute("height")]).toEqual(["200", "60"]);
    expect(img.getAttribute("style")).toContain("color:#F2F8F8");
    expect(img.closest("td")!.getAttribute("bgcolor")).toBe("#0D1B2A");
    expect(embeddedLogo).toBeNull();
  });

  it("light header uses the light lockup on white with a 3 px teal rule", () => {
    const { html } = renderBrandedMail(base({}, { headerStyle: "light" }));
    const img = dom(html).querySelector("img")!;
    expect(img.getAttribute("src")).toBe(`${ORIGIN}/${MAIL_BRAND_LOGO_PATHS.light}`);
    expect(img.closest("td")!.getAttribute("style")).toContain("border-bottom:3px solid #20A090");
    expect(img.getAttribute("style")).toContain("color:#0D1B2A");
  });

  it.each(["navy", "light"] as const)("embedded logo (%s) references the fixed cid and reports the one part to attach", (headerStyle) => {
    const { html, embeddedLogo } = renderBrandedMail(base({ logo: { mode: "embedded" } }, { headerStyle }));
    expect(html).toContain(`src="cid:${MAIL_LOGO_CID}"`);
    expect(html.split(`cid:${MAIL_LOGO_CID}`)).toHaveLength(2);
    const variant = headerStyle === "navy" ? "dark" : "light";
    expect(embeddedLogo).toEqual({ cid: MAIL_LOGO_CID, variant, path: MAIL_BRAND_LOGO_PATHS[variant] });
  });

  it("none shows the wordmark as text and no image", () => {
    const { html, embeddedLogo } = renderBrandedMail(base({ logo: { mode: "none" } }));
    expect(dom(html).querySelector("img")).toBeNull();
    expect(html).toContain(">ReadyPackets\u2122</p>");
    expect(embeddedLogo).toBeNull();
  });

  it("rejects a data logo in delivery and linked/embedded logos in preview", () => {
    expectRenderError(() => renderBrandedMail(base({ logo: { mode: "data", dataUri: DATA_URI } })), "MAIL_BRANDING_RENDER_FAILED");
    for (const logo of [{ mode: "linked" }, { mode: "embedded" }] as BrandedLogo[]) {
      expectRenderError(() => renderBrandedMail(base({ mode: "preview", logo })), "MAIL_BRANDING_RENDER_FAILED");
    }
  });

  it("validates preview data URIs as a bounded 500x150 PNG", () => {
    const bad = [
      "data:image/svg+xml;base64,PHN2Zz4=",
      "data:image/png;base64,AAAA",
      `data:image/png;base64,${Buffer.from("not a png at all, just text").toString("base64")}`,
      `${DATA_URI}"onerror="x`,
      `data:image/png;base64,${"A".repeat(300_000)}`,
    ];
    for (const dataUri of bad) {
      expectRenderError(() => renderBrandedMail(base({ mode: "preview", logo: { mode: "data", dataUri } })), "MAIL_BRANDING_RENDER_FAILED");
    }
    const { html } = renderBrandedMail(base({ mode: "preview", logo: { mode: "data", dataUri: DATA_URI } }));
    expect(dom(html).querySelector("img")!.getAttribute("src")).toBe(DATA_URI);
  });
});

describe("canonical origin", () => {
  it.each(["https://portal.example.test/", "https://portal.example.test/app", "https://portal.example.test?", "https://portal.example.test#", " https://portal.example.test", "https://portal.example.test\\x", "https://@portal.example.test", "https://u:p@portal.example.test", "javascript:alert(1)", "not a url", "ftp://portal.example.test"])(
    "rejects %s",
    (canonicalOrigin) => expectRenderError(() => renderBrandedMail(base({ canonicalOrigin })), "MAIL_BRANDING_RENDER_FAILED"),
  );

  it.each([
    ["https://PORTAL.Example.TEST", "https://portal.example.test"],
    ["HTTPS://portal.example.test", "https://portal.example.test"],
    ["https://portal.example.test:443", "https://portal.example.test"],
    ["https://portal.example.test:8443", "https://portal.example.test:8443"],
  ])("normalises the env-accepted spelling %s to %s for every asset and link", (canonicalOrigin, normalised) => {
    const { html, text } = renderBrandedMail(base({ canonicalOrigin }));
    expect(html.split(MAIL_SHELL_MARKER)).toHaveLength(2);
    expect(dom(html).querySelector("img")!.getAttribute("src")).toBe(`${normalised}/${MAIL_BRAND_LOGO_PATHS.dark}`);
    expect(html).toContain(`url('${normalised}/${MAIL_BRAND_FONT_PATHS[400]}')`);
    expect(html).toContain(`href="${normalised}/"`);
    expect(text.endsWith(`\n${normalised}/`)).toBe(true);
    if (canonicalOrigin !== normalised) expect(html).not.toContain(canonicalOrigin);
  });

  it("normalises an http dev origin with an explicit default port and still emits no remote assets", () => {
    const { html } = renderBrandedMail(base({ canonicalOrigin: "http://LOCALHOST:80" }));
    expect(html).not.toMatch(/http:\/\/|@font-face/i);
  });

  it("a non-https dev origin emits no remote assets and no portal link instead of failing", () => {
    const { html, text } = renderBrandedMail(base({ canonicalOrigin: "http://localhost:5173" }));
    expect(html).not.toContain("http://localhost");
    expect(html).not.toContain("@font-face");
    expect(dom(html).querySelector("img")).toBeNull();
    expect(html).toContain(">ReadyPackets\u2122</p>");
    expect(text).not.toContain("localhost");
  });
});

describe("body styling from the fixed map", () => {
  const allTags =
    "<h1>H1</h1><h2>H2</h2><h3>H3</h3><h4>H4</h4><p>Para <strong>bold</strong> <em>it</em> <span>sp</span> <code>c()</code><br>line</p>" +
    "<ul><li>One</li></ul><ol><li>Two</li></ol><blockquote>Quote</blockquote><pre><code>pre code</code></pre><hr>" +
    '<p><a href="https://portal.example.test/x">link</a> <img src="https://portal.example.test/i.png" alt="Chart"></p>' +
    '<table><thead><tr><th scope="col">Head</th></tr></thead><tbody><tr><td colspan="2">Cell</td></tr></tbody></table>';

  it("styles every allowed delivery tag and only with values from the closed set", () => {
    const { html } = renderBrandedMail(base({ html: doc(allTags) }));
    const d = dom(html);
    for (const tag of ALLOWED_DELIVERY_TAGS) expect(d.querySelector(`.rp-card ${tag}`), tag).not.toBeNull();
    const allowed = brandedMailStyleValues(MAIL_BRANDING_DEFAULT);
    for (const value of styleValues(html)) expect(allowed.has(value), value).toBe(true);
    expect(d.querySelector(".rp-card a")!.getAttribute("style")).toBe("color:#137568;text-decoration:underline;");
    expect(d.querySelector(".rp-card p")!.getAttribute("style")).toMatch(/font-size:16px;line-height:1\.5;/);
    expect(d.querySelector(".rp-card th")!.getAttribute("scope")).toBe("col");
    expect(d.querySelector(".rp-card td")!.getAttribute("colspan")).toBe("2");
  });

  it("drops author style, class and colour attributes", () => {
    const { html } = renderBrandedMail(base({ html: wrapDeliveryHtmlDocument('<p style="color:red" class="x" bgcolor="#FF0000" onclick="x()">Hi</p>') }));
    expect(html).not.toMatch(/color:red|class="x"|#FF0000|onclick/);
  });

  it("uses both font stacks exactly", () => {
    expect(renderBrandedMail(base()).html).toContain("font-family:Inter, 'Helvetica Neue', Helvetica, Arial, sans-serif;");
    const system = renderBrandedMail(base({}, { fontFamily: "system" })).html;
    expect(system).not.toContain("Inter");
    expect(system).toContain("font-family:'Helvetica Neue', Helvetica, Arial, sans-serif;");
  });

  it("loads Inter only for brand + loadWebFont in delivery, from the versioned paths", () => {
    const withFont = renderBrandedMail(base()).html;
    for (const weight of [400, 600, 700] as const) expect(withFont).toContain(`url('${ORIGIN}/${MAIL_BRAND_FONT_PATHS[weight]}')`);
    expect(renderBrandedMail(base({}, { loadWebFont: false })).html).not.toContain("@font-face");
    expect(renderBrandedMail(base({}, { fontFamily: "system" })).html).not.toContain("@font-face");
    expect(renderBrandedMail(base({ mode: "preview", logo: { mode: "none" } })).html).not.toContain("@font-face");
  });

  it("applies the accent to links and the button and rejects an unsafe accent", () => {
    const { html } = renderBrandedMail(base({}, { accentColor: "#1A6FA8" }));
    expect(html).toContain("color:#1A6FA8;text-decoration:underline;");
    expect(html).toContain('bgcolor="#1A6FA8"');
    for (const accentColor of ["#20A090", "#137568;background:url(x)", "#13756", "#1a6fa8", "red"]) {
      expectRenderError(() => renderBrandedMail(base({}, { accentColor })), "MAIL_BRANDING_RENDER_FAILED");
    }
  });
});

describe("primary button", () => {
  it("is a bulletproof table-cell button that stays a real link with its text, at least 44 px tall", () => {
    const { html } = renderBrandedMail(base());
    const d = dom(html);
    const link = d.querySelector("a.rp-btn")!;
    expect(link.textContent).toBe("View your order");
    expect(link.getAttribute("href")).toBe("https://portal.example.test/orders/1");
    const cell = link.closest("td")!;
    expect(cell.getAttribute("bgcolor")).toBe("#137568");
    expect(cell.getAttribute("style")).toContain("background-color:#137568");
    const style = link.getAttribute("style")!;
    expect(style).toContain("color:#FFFFFF");
    expect(style).toContain("font-weight:700");
    const [, pad] = /padding:(\d+)px/.exec(style)!;
    const [, lineHeight] = /line-height:(\d+)px/.exec(style)!;
    expect(2 * Number(pad) + Number(lineHeight)).toBeGreaterThanOrEqual(44);
    expect(link.closest("p")).toBeNull();
  });

  it("renders inline on odd parents (heading, list item text, table cell) without breaking structure", () => {
    const body =
      '<h2>Go <a href="https://portal.example.test/a" data-rp-button="primary">now</a></h2>' +
      '<p>Text then <a href="https://portal.example.test/b" data-rp-button="primary">inline</a> more</p>' +
      '<ul><li><a href="https://portal.example.test/c" data-rp-button="primary">In list</a></li></ul>' +
      '<table><tbody><tr><td><a href="https://portal.example.test/d" data-rp-button="primary">In cell</a></td></tr></tbody></table>';
    const { html } = renderBrandedMail(base({ html: doc(body) }));
    const d = dom(html);
    const buttons = Array.from(d.querySelectorAll("a.rp-btn"));
    expect(buttons.map((b) => b.textContent)).toEqual(["now", "inline", "In list", "In cell"]);
    expect(d.querySelector("h2 table")).toBeNull();
    expect(d.querySelector("p table")).toBeNull();
    const allowed = brandedMailStyleValues(MAIL_BRANDING_DEFAULT);
    for (const value of styleValues(html)) expect(allowed.has(value), value).toBe(true);
  });
});

describe("footer and text signature", () => {
  it("shows legal name, tagline, escaped note, mailto support and portal link, copyright", () => {
    const { html, text } = renderBrandedMail(base({}, { footerNote: 'Note <script>x</script> & "quotes"', supportEmail: "help@example.test" }));
    const footer = dom(html).querySelector(".rp-footer")!;
    expect(footer.textContent).toContain(BRAND.companyLegalName);
    expect(footer.textContent).toContain(BRAND.tagline);
    expect(html).toContain("Note &lt;script&gt;x&lt;/script&gt; &amp; &quot;quotes&quot;");
    expect(footer.querySelector('a[href="mailto:help@example.test"]')!.textContent).toBe("help@example.test");
    expect(footer.querySelector(`a[href="${ORIGIN}/"]`)!.textContent).toBe("Open the ReadyPackets portal");
    expect(footer.textContent).toContain(BRAND.copyright(2026));
    for (const el of Array.from(footer.querySelectorAll("[style]"))) {
      const size = /font-size:(\d+)px/.exec(el.getAttribute("style")!);
      if (size) expect(Number(size[1])).toBeGreaterThanOrEqual(13);
    }
    expect(text).toBe(
      [
        "Your order for project Ice Queen is ready.",
        "",
        "-- ",
        BRAND.companyLegalName,
        BRAND.tagline,
        'Note <script>x</script> & "quotes"',
        "Questions? Email help@example.test",
        `${ORIGIN}/`,
      ].join("\n"),
    );
  });

  it("honours the option switches", () => {
    const { html, text } = renderBrandedMail(base({}, { showTagline: false, showPortalLink: false }));
    expect(html).not.toContain(BRAND.tagline);
    expect(html).not.toContain(`href="${ORIGIN}/"`);
    expect(html).not.toContain("mailto:");
    expect(text).toBe(`Your order for project Ice Queen is ready.\n\n-- \n${BRAND.companyLegalName}`);
  });

  it("refuses support addresses that would carry header parameters", () => {
    for (const supportEmail of ["a@example.test?cc=b@example.test", "a@example.test&bcc=x", "a b@example.test"]) {
      expectRenderError(() => renderBrandedMail(base({}, { supportEmail })), "MAIL_BRANDING_RENDER_FAILED");
    }
  });
});

describe("preview mode is inert", () => {
  it.each<BrandedLogo>([{ mode: "data", dataUri: DATA_URI }, { mode: "none" }])("has no href, remote URL or font (logo $mode)", (logo) => {
    const { html, embeddedLogo } = renderBrandedMail(
      base({ mode: "preview", logo, html: doc(`${SAMPLE_BODY}<p><img src="https://portal.example.test/i.png" alt="Chart"></p>`) }, { supportEmail: "help@example.test" }),
    );
    expect(html).not.toMatch(/href=|https?:\/\/|@font-face|cid:/);
    expect(html).toContain("[Image: Chart]");
    expect(dom(html).querySelector(".rp-btn")!.textContent).toBe("View your order");
    expect(embeddedLogo).toBeNull();
  });
});

describe("hostile input", () => {
  it("keeps long words, RTL text and structure contained", () => {
    const body = `<p>${"W".repeat(2000)}</p><p>\u05E9\u05DC\u05D5\u05DD \u0645\u0631\u062D\u0628\u0627</p>`;
    const { html } = renderBrandedMail(base({ html: doc(body) }));
    expect(dom(html).querySelector(".rp-card")!.getAttribute("style")).toContain("overflow-wrap:anywhere");
    expect(html).toContain('<p dir="auto"');
  });

  it("refuses nested tables (strict re-parse) instead of passing them through", () => {
    const nested = wrapDeliveryHtmlDocument("<table><tbody><tr><td><table><tbody><tr><td>x</td></tr></tbody></table></td></tr></tbody></table>");
    expectRenderError(() => renderBrandedMail(base({ html: nested })), "MAIL_BRANDING_RENDER_FAILED");
  });

  it("refuses script or placeholder-bearing bodies", () => {
    for (const body of ["<script>alert(1)</script>", '<p><a href="{{link}}">x</a></p>', '<p><a href="javascript:alert(1)">x</a></p>']) {
      expectRenderError(() => renderBrandedMail(base({ html: wrapDeliveryHtmlDocument(body) })), "MAIL_BRANDING_RENDER_FAILED");
    }
  });

  it("enforces the text and HTML size limits with the TOO_LARGE reason", () => {
    expectRenderError(() => renderBrandedMail(base({ text: "x".repeat(MAX_TEXT_BODY_LENGTH) })), "MAIL_BRANDING_TOO_LARGE");
    // Under the 128 KB input and node caps, but apostrophes escape to &#39; and every block gains its inline style.
    const big = Array.from({ length: 1100 }, () => `<p>${"'".repeat(100)}</p>`).join("");
    expectRenderError(() => renderBrandedMail(base({ html: wrapDeliveryHtmlDocument(big) })), "MAIL_BRANDING_TOO_LARGE");
  });

  it("rejects an invalid year", () => {
    expectRenderError(() => renderBrandedMail(base({ year: 1999.5 })), "MAIL_BRANDING_RENDER_FAILED");
  });
});

describe("WCAG 2.2 AA contrast", () => {
  it.each(["#137568", "#1A6FA8", "#0D1B2A", "#B3261E", "#767676"])("every text/background pair passes for accent %s", (accent) => {
    for (const pair of mailContrastPairs(accent)) {
      const ratio = contrastRatio(pair.fg, pair.bg);
      expect(ratio, `${pair.name} ${pair.fg} on ${pair.bg} = ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(pair.minimum);
    }
  });
});

describe("every built-in customer mail comes out branded (A3)", () => {
  const h = createTestDeps();
  const origin = h.config.canonicalOrigin.startsWith("https://") ? h.config.canonicalOrigin : ORIGIN;
  const mailer = createMailer(h.deps);
  const registry = mailEngineFor(mailer)!;
  for (const template of IDENTITY_MAIL_TEMPLATES) mailer.registerTemplate(template);
  registerOrderMailTemplates(mailer);
  registerComplianceMailTemplates(mailer);
  registerEngagementMailTemplates(mailer);
  registerReferralsMailTemplates(mailer);
  registerRefundNotice(mailer);
  ensureGenericAutomationTemplateRegistered(mailer);
  registerAdditionalShippedMailTemplates(mailer, new Set(registry.getBuiltinMailTemplates().map(({ key }) => key)));

  it.each(registry.getBuiltinMailTemplates().map((template) => [template.key, template] as const))("%s", (_key, template) => {
    const metadata = buildSystemTemplateMetadata(template);
    const vars = Object.fromEntries(metadata.declaredVars.map(({ name, sampleValue }) =>
      [name, isMailUrlVariable(name) ? (name === "portalPath" ? "/orders/1" : `${origin}/orders/1`) : sampleValue]));
    const rendered = renderShippedMail(template, metadata, vars, origin);
    const { html, text } = renderBrandedMail(base({ subject: rendered.subject, html: rendered.html, text: rendered.text, canonicalOrigin: origin }));
    expect(html.split(MAIL_SHELL_MARKER)).toHaveLength(2);
    expect(text.startsWith(rendered.text.trimEnd())).toBe(true);
    const allowed = brandedMailStyleValues(MAIL_BRANDING_DEFAULT);
    for (const value of styleValues(html)) expect(allowed.has(value), value).toBe(true);
  });
});
