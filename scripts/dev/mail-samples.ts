/**
 * Increment 14 D3 dev helper: writes every branded mail layout variant to a git-ignored folder
 * (default `tmp/mail-samples/`) and, with `--screenshots`, renders each one in headless Chromium
 * at 320/375/600/1024 px in light and dark, with images blocked, and with the `<style>` block
 * stripped, so a reviewer can look at the results.
 *
 *   pnpm exec tsx scripts/dev/mail-samples.ts [--out <dir>] [--screenshots]
 *   (set RP_CHROMIUM_PATH to use an installed Chromium binary)
 *
 * Synthetic content only (Zeus Greene, project Ice Queen). Requests to the sample origin are
 * served from `client/public/`; every other request is aborted, so nothing leaves the machine.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { MAIL_BRAND_LOGO_PATHS } from "../../shared/brand.js";
import { MAIL_BRANDING_DEFAULT, type MailBranding } from "../../shared/mailBranding.js";
import { MAIL_LOGO_CID, renderBrandedMail, type BrandedLogo, type BrandedMailMode } from "../../server/modules/mailTemplates/brandLayout.js";
import { sanitizeTemplateHtmlOnSave, wrapDeliveryHtmlDocument } from "../../server/modules/mailTemplates/sanitizer.js";

const ROOT = resolve(import.meta.dirname, "../..");
const PUBLIC_DIR = join(ROOT, "client/public");
const ORIGIN = "https://portal.example.test";

const args = process.argv.slice(2);
const outIndex = args.indexOf("--out");
const OUT = resolve(ROOT, outIndex >= 0 ? args[outIndex + 1]! : "tmp/mail-samples");
const SCREENSHOTS = args.includes("--screenshots");

const ORDER_BODY =
  "<h1>Your order is ready, Zeus Greene</h1>" +
  "<p>The document packet for project <strong>Ice Queen</strong> has been prepared and is waiting for your review.</p>" +
  '<p><a href="https://portal.example.test/orders/RPCUS-ZEUGREE-A1B2C3D4" data-rp-button="primary">Review your packet</a></p>' +
  "<h2>What happens next</h2>" +
  "<ol><li>Open the packet and check each document.</li><li>Approve it or ask for changes.</li></ol>" +
  '<p>Questions? Read the <a href="https://portal.example.test/help">help centre</a> or reply to this message.</p>';
const ORDER_TEXT =
  "Your order is ready, Zeus Greene\n\nThe document packet for project Ice Queen has been prepared and is waiting for your review.\n\n" +
  "Review your packet: https://portal.example.test/orders/RPCUS-ZEUGREE-A1B2C3D4";

const KITCHEN_BODY =
  "<h1>Heading one</h1><h2>Heading two</h2><h3>Heading three</h3><h4>Heading four</h4>" +
  "<p>Paragraph with <strong>bold</strong>, <em>italic</em>, <span>span</span> and <code>inline_code()</code>.<br>A second line after a break.</p>" +
  "<ul><li>Unordered item</li><li>Another item</li></ul><ol><li>First</li><li>Second</li></ol>" +
  "<blockquote>A quoted note from the Ice Queen project team.</blockquote>" +
  "<pre><code>Order: RPCUS-ZEUGREE-A1B2C3D4\nStatus: ready</code></pre><hr>" +
  '<table><thead><tr><th scope="col">Item</th><th scope="col">Status</th></tr></thead>' +
  "<tbody><tr><td>Operating agreement</td><td>Ready</td></tr><tr><td>EIN letter</td><td>In review</td></tr></tbody></table>" +
  `<p>Long word: ${"Supercalifragilisticexpialidocious".repeat(4)}</p>` +
  "<p>\u05E9\u05DC\u05D5\u05DD \u05E2\u05D5\u05DC\u05DD \u2014 \u0645\u0631\u062D\u0628\u0627 \u0628\u0627\u0644\u0639\u0627\u0644\u0645</p>" +
  '<p>Inline button in a sentence: <a href="https://portal.example.test/x" data-rp-button="primary">Open</a> then more text.</p>' +
  '<p><img src="https://portal.example.test/brand/readypackets-square-light-192-v2026101502.png" alt="ReadyPackets square icon"></p>';

interface Variant {
  name: string;
  mode: BrandedMailMode;
  logo: BrandedLogo;
  branding?: Partial<MailBranding>;
  body?: string;
  origin?: string;
}

const logoData = (variant: "light" | "dark") =>
  `data:image/png;base64,${readFileSync(join(PUBLIC_DIR, MAIL_BRAND_LOGO_PATHS[variant])).toString("base64")}`;

const VARIANTS: Variant[] = [
  { name: "01-navy-linked-brand", mode: "delivery", logo: { mode: "linked" } },
  { name: "02-light-linked-brand", mode: "delivery", logo: { mode: "linked" }, branding: { headerStyle: "light" } },
  { name: "03-navy-embedded", mode: "delivery", logo: { mode: "embedded" }, branding: { logoDelivery: "embedded" } },
  { name: "04-light-none-wordmark", mode: "delivery", logo: { mode: "none" }, branding: { headerStyle: "light", logoDelivery: "none" } },
  {
    name: "05-system-font-options",
    mode: "delivery",
    logo: { mode: "linked" },
    branding: {
      fontFamily: "system", accentColor: "#1A6FA8", showTagline: false, showPortalLink: true,
      supportEmail: "help@example.test", footerNote: "You receive this because you have an active order with Ready Packets Consulting LLC.",
    },
  },
  { name: "06-no-webfont-minimal-footer", mode: "delivery", logo: { mode: "linked" }, branding: { loadWebFont: false, showTagline: false, showPortalLink: false } },
  { name: "07-kitchen-sink", mode: "delivery", logo: { mode: "linked" }, body: KITCHEN_BODY, branding: { supportEmail: "help@example.test" } },
  { name: "08-preview-navy-data", mode: "preview", logo: { mode: "data", dataUri: logoData("dark") }, body: KITCHEN_BODY, branding: { supportEmail: "help@example.test" } },
  { name: "09-preview-light-data", mode: "preview", logo: { mode: "data", dataUri: logoData("light") }, branding: { headerStyle: "light" } },
  { name: "10-http-dev-origin", mode: "delivery", logo: { mode: "linked" }, origin: "http://localhost:5173" },
];

function writeSamples(): string[] {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  const names: string[] = [];
  for (const variant of VARIANTS) {
    const body = variant.body ?? ORDER_BODY;
    const result = renderBrandedMail({
      mode: variant.mode,
      subject: "Your ReadyPackets order is ready",
      html: wrapDeliveryHtmlDocument(sanitizeTemplateHtmlOnSave(body).html),
      text: ORDER_TEXT,
      branding: { ...MAIL_BRANDING_DEFAULT, ...variant.branding },
      canonicalOrigin: variant.origin ?? ORIGIN,
      logo: variant.logo,
      year: 2026,
    });
    writeFileSync(join(OUT, `${variant.name}.html`), result.html);
    writeFileSync(join(OUT, `${variant.name}.txt`), result.text);
    // Browser-viewable copy for embedded mode: point the cid at the bundled file the D5 part carries.
    if (result.embeddedLogo) {
      const viewable = result.html.replace(`cid:${MAIL_LOGO_CID}`, `${ORIGIN}/${result.embeddedLogo.path}`);
      writeFileSync(join(OUT, `${variant.name}.view.html`), viewable);
    }
    // The same message with the <style> block removed (clients that strip it).
    writeFileSync(join(OUT, `${variant.name}.nostyle.html`), (result.embeddedLogo ? result.html.replace(`cid:${MAIL_LOGO_CID}`, `${ORIGIN}/${result.embeddedLogo.path}`) : result.html).replace(/<style>[\s\S]*?<\/style>/g, ""));
    names.push(variant.name);
  }
  return names;
}

async function screenshots(names: string[]): Promise<void> {
  const { chromium } = await import("playwright-core");
  const shots = join(OUT, "screenshots");
  mkdirSync(shots, { recursive: true });
  // RP_CHROMIUM_PATH lets a machine use an already-installed Chromium instead of the pinned download.
  const browser = await chromium.launch(process.env.RP_CHROMIUM_PATH ? { executablePath: process.env.RP_CHROMIUM_PATH } : {});
  try {
    const cases = [
      { suffix: "light", scheme: "light" as const, blockImages: false, file: "" },
      { suffix: "dark", scheme: "dark" as const, blockImages: false, file: "" },
      { suffix: "images-off", scheme: "light" as const, blockImages: true, file: "" },
      { suffix: "nostyle", scheme: "light" as const, blockImages: false, file: ".nostyle" },
    ];
    for (const width of [320, 375, 600, 1024]) {
      for (const c of cases) {
        const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: c.scheme, deviceScaleFactor: 1 });
        await context.route("**/*", async (route) => {
          const url = new URL(route.request().url());
          if (url.protocol === "file:") return route.continue();
          if (url.origin !== ORIGIN) return route.abort();
          if (c.blockImages && route.request().resourceType() === "image") return route.abort();
          try {
            const body = readFileSync(join(PUBLIC_DIR, decodeURIComponent(url.pathname).replace(/^\/+/, "")));
            const type = url.pathname.endsWith(".png") ? "image/png" : url.pathname.endsWith(".woff2") ? "font/woff2" : "application/octet-stream";
            return route.fulfill({ status: 200, body, contentType: type });
          } catch {
            return route.fulfill({ status: 404, body: "" });
          }
        });
        const page = await context.newPage();
        for (const name of names) {
          const file = c.file ? `${name}${c.file}.html` : readFileExists(join(OUT, `${name}.view.html`)) ? `${name}.view.html` : `${name}.html`;
          await page.goto(`file://${join(OUT, file)}`);
          await page.evaluate(() => document.fonts.ready);
          await page.screenshot({ path: join(shots, `${name}-${width}-${c.suffix}.png`), fullPage: true });
        }
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
}

function readFileExists(path: string): boolean {
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
}

const names = writeSamples();
process.stdout.write(`Wrote ${names.length} variants to ${OUT}\n`);
if (SCREENSHOTS) {
  await screenshots(names);
  process.stdout.write(`Screenshots in ${join(OUT, "screenshots")}\n`);
}
