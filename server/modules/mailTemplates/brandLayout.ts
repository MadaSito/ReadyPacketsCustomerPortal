/**
 * Increment 14 D3: the company-branded e-mail layout.
 *
 * A pure, deterministic renderer. It takes the already-sanitised delivery document produced by
 * `wrapDeliveryHtmlDocument`, unwraps the exact envelope (A3), strict-re-parses the body with the
 * shared sanitiser and serialises it again through a branded serialiser whose every `style`
 * value comes from the fixed, server-owned map below. Nothing that an author, a template variable
 * or a recipient supplies ever reaches a `style`, `class`, `bgcolor` or CSS URL: the only variable
 * inputs to styles are `accentColor` (re-validated here) and one of two constant font stacks.
 *
 * Mail-client design notes:
 * - Table layout with `role="presentation"`, 600 px max, fluid down to 320 px; Outlook gets a
 *   fixed 600 px ghost table via conditional comments and an Arial font override.
 * - Every important style is inline; the `<style>` block only adds the web font, dark-mode
 *   colours and a small-screen padding rule, so the message reads correctly with it stripped.
 * - No layout or background images, no hidden text or preheader, no tracking pixel, and no
 *   per-recipient URL anywhere in the shell. Linked assets use the same URL for every recipient.
 * - `mode: "preview"` is inert: no `href`, no remote image, no remote font, only a validated
 *   `data:image/png;base64,` logo; its inertness never depends on the logo choice (A5). It also
 *   wraps the shell in the single keyboard focus target from `previewDocument.ts` (F4).
 *
 * Never logs. Every failure throws `MailBrandingRenderError` with a fixed, content-free message;
 * the delivery engine then falls back to the unbranded original.
 */
import { BRAND, MAIL_BRAND_FONT_PATHS, MAIL_BRAND_LOGO_PATHS } from "../../../shared/brand.js";
import { contrastRatio, mailAccentIssue, type MailBranding } from "../../../shared/mailBranding.js";
import { MAIL_PREVIEW_FOCUS_CLOSE, MAIL_PREVIEW_FOCUS_CSS, MAIL_PREVIEW_FOCUS_OPEN } from "./previewDocument.js";
import {
  MAX_RENDERED_HTML_BYTES,
  MAX_TEXT_BODY_LENGTH,
  escapeHtmlText,
  parseAllowedTemplateUrl,
  parseDeliveryBodyAst,
  unwrapDeliveryHtmlDocument,
  type MailAstNode,
} from "./sanitizer.js";

export const MAIL_LOGO_CID = "logo@brand.readypackets";
/** Exactly one per branded message, on the outer presentation table; never in unbranded output. */
export const MAIL_SHELL_MARKER = 'data-rp-mail-shell="v1"';
/** Upper bound for a preview data-URI logo (the bundled 500x150 PNGs are far smaller). */
export const MAX_PREVIEW_LOGO_DATA_URI_LENGTH = 200_000;

export type BrandedLogo =
  | { mode: "linked" }
  | { mode: "embedded" }
  | { mode: "data"; dataUri: string }
  | { mode: "none" };

export type BrandedMailMode = "delivery" | "preview";

export interface RenderBrandedMailInput {
  /** `delivery` may link or embed; `preview` is always inert. */
  mode: BrandedMailMode;
  subject: string;
  /** The delivery document from `wrapDeliveryHtmlDocument` (byte-exact envelope). */
  html: string;
  text: string;
  branding: MailBranding;
  /** Bare origin such as `https://my.example.test`. Non-https dev origins get no remote assets. */
  canonicalOrigin: string;
  logo: BrandedLogo;
  year: number;
}

export interface EmbeddedLogoRequirement {
  cid: typeof MAIL_LOGO_CID;
  variant: "light" | "dark";
  /** Relative path of the bundled, allow-listed PNG (from `MAIL_BRAND_LOGO_PATHS`). */
  path: string;
}

export interface RenderBrandedMailResult {
  html: string;
  text: string;
  /** Non-null exactly when the HTML references `cid:${MAIL_LOGO_CID}`; attach that one part. */
  embeddedLogo: EmbeddedLogoRequirement | null;
}

export type MailBrandingRenderReason = "MAIL_BRANDING_TOO_LARGE" | "MAIL_BRANDING_RENDER_FAILED";

export class MailBrandingRenderError extends Error {
  readonly reasonCode: MailBrandingRenderReason;
  constructor(reasonCode: MailBrandingRenderReason) {
    super(reasonCode === "MAIL_BRANDING_TOO_LARGE" ? "Branded mail exceeds size limits." : "Branded mail could not be rendered.");
    this.name = "MailBrandingRenderError";
    this.reasonCode = reasonCode;
  }
}

const fail = (): never => {
  throw new MailBrandingRenderError("MAIL_BRANDING_RENDER_FAILED");
};

// ---------------------------------------------------------------------------------------------
// Fixed palette and stacks (shared/brand.ts and client/src/styles/index.css tokens)
// ---------------------------------------------------------------------------------------------

export const MAIL_COLORS = {
  navy: "#0D1B2A",
  onNavy: "#F2F8F8",
  ink: "#0D1B2A",
  body: "#4A5568",
  line: "#DFE5EC",
  surface: "#FFFFFF",
  surfaceSoft: "#F5F7FA",
  surfaceSunken: "#EEF2F7",
  teal: "#20A090",
  onAction: "#FFFFFF",
  // Dark appearance (html.dark tokens): page, card, raised, text, muted, link.
  darkPage: "#071824",
  darkCard: "#12263A",
  darkRaised: "#17304A",
  darkSunken: "#0D2635",
  darkBorder: "#275064",
  darkText: "#F2F8F8",
  darkMuted: "#B8C7D2",
  darkLink: "#8CE8DC",
} as const;

export const MAIL_FONT_STACKS = {
  brand: "Inter, 'Helvetica Neue', Helvetica, Arial, sans-serif",
  system: "'Helvetica Neue', Helvetica, Arial, sans-serif",
} as const;
const MONO_STACK = "ui-monospace, Menlo, Consolas, 'Courier New', monospace";

/**
 * Text/background pairs the layout uses, for the contrast assertions in tests. `minimum` is the
 * WCAG 2.2 AA threshold that applies (4.5 for normal text).
 */
export function mailContrastPairs(accent: string): Array<{ name: string; fg: string; bg: string; minimum: number }> {
  const c = MAIL_COLORS;
  return [
    { name: "body text on card", fg: c.ink, bg: c.surface, minimum: 4.5 },
    { name: "muted text on card", fg: c.body, bg: c.surface, minimum: 4.5 },
    { name: "link on card", fg: accent, bg: c.surface, minimum: 4.5 },
    { name: "button text on accent", fg: c.onAction, bg: accent, minimum: 4.5 },
    { name: "code on sunken", fg: c.ink, bg: c.surfaceSunken, minimum: 4.5 },
    { name: "table header on soft", fg: c.ink, bg: c.surfaceSoft, minimum: 4.5 },
    { name: "footer text on page", fg: c.body, bg: c.surfaceSoft, minimum: 4.5 },
    { name: "footer link on page", fg: c.ink, bg: c.surfaceSoft, minimum: 4.5 },
    { name: "wordmark on navy", fg: c.onNavy, bg: c.navy, minimum: 4.5 },
    { name: "wordmark on white", fg: c.ink, bg: c.surface, minimum: 4.5 },
    { name: "dark: text on card", fg: c.darkText, bg: c.darkCard, minimum: 4.5 },
    { name: "dark: muted on card", fg: c.darkMuted, bg: c.darkCard, minimum: 4.5 },
    { name: "dark: link on card", fg: c.darkLink, bg: c.darkCard, minimum: 4.5 },
    { name: "dark: code on sunken", fg: c.darkText, bg: c.darkSunken, minimum: 4.5 },
    { name: "dark: table header", fg: c.darkText, bg: c.darkRaised, minimum: 4.5 },
    { name: "dark: footer text on page", fg: c.darkMuted, bg: c.darkPage, minimum: 4.5 },
    { name: "dark: footer link on page", fg: c.darkText, bg: c.darkPage, minimum: 4.5 },
  ];
}

// ---------------------------------------------------------------------------------------------
// The fixed style map
// ---------------------------------------------------------------------------------------------

interface StyleMap {
  p: string; h1: string; h2: string; h3: string; h4: string;
  strong: string; em: string; ul: string; ol: string; li: string;
  blockquote: string; pre: string; code: string; preCode: string; hr: string;
  a: string; img: string; table: string; th: string; td: string;
  buttonTable: string; buttonCell: string; buttonLink: string; buttonInline: string;
  body: string; outer: string; outerCell: string; container: string;
  headerNavy: string; headerLight: string; logoNavy: string; logoLight: string;
  wordmarkNavy: string; wordmarkLight: string;
  card: string; footerCell: string; footerP: string; footerStrong: string; footerLink: string;
}

const checkedAccent = (accent: string): string => {
  if (!/^#[0-9A-F]{6}$/.test(accent) || mailAccentIssue(accent) !== undefined) fail();
  return accent;
};

/** All inline style values for one accent/font pair. Exported so tests can assert the closed set. */
export function brandedMailStyleMap(accentColor: string, fontFamily: MailBranding["fontFamily"]): StyleMap {
  const accent = checkedAccent(accentColor);
  const f = fontFamily === "system" ? MAIL_FONT_STACKS.system : MAIL_FONT_STACKS.brand;
  const c = MAIL_COLORS;
  const text = `font-family:${f};font-size:16px;line-height:1.5;color:${c.ink};`;
  const heading = (size: number, margin: string) =>
    `margin:${margin};font-family:${f};font-size:${size}px;line-height:1.3;font-weight:700;color:${c.ink};`;
  return {
    p: `margin:0 0 16px;${text}`,
    h1: heading(26, "0 0 16px"),
    h2: heading(22, "24px 0 12px"),
    h3: heading(19, "20px 0 8px"),
    h4: heading(17, "16px 0 8px"),
    strong: "font-weight:700;",
    em: "font-style:italic;",
    ul: `margin:0 0 16px;padding:0 0 0 24px;${text}`,
    ol: `margin:0 0 16px;padding:0 0 0 24px;${text}`,
    li: `margin:0 0 8px;${text}`,
    blockquote: `margin:0 0 16px;padding:4px 0 4px 16px;border-left:4px solid ${c.teal};font-family:${f};font-size:16px;line-height:1.5;color:${c.body};`,
    pre: `margin:0 0 16px;padding:12px;background-color:${c.surfaceSunken};color:${c.ink};font-family:${MONO_STACK};font-size:14px;line-height:1.5;white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere;`,
    code: `padding:1px 4px;background-color:${c.surfaceSunken};color:${c.ink};font-family:${MONO_STACK};font-size:14px;`,
    preCode: `font-family:${MONO_STACK};font-size:14px;`,
    hr: `margin:24px 0;height:0;border:0;border-top:1px solid ${c.line};`,
    a: `color:${accent};text-decoration:underline;`,
    img: "max-width:100%;height:auto;border:0;",
    table: `width:100%;margin:0 0 16px;border-collapse:collapse;font-family:${f};font-size:15px;line-height:1.5;color:${c.ink};`,
    th: `padding:8px;border:1px solid ${c.line};background-color:${c.surfaceSoft};color:${c.ink};font-weight:700;text-align:left;vertical-align:top;`,
    td: `padding:8px;border:1px solid ${c.line};text-align:left;vertical-align:top;`,
    buttonTable: "margin:8px 0 24px;border-collapse:separate;",
    buttonCell: `background-color:${accent};border-radius:6px;mso-padding-alt:12px 24px;`,
    buttonLink: `display:inline-block;padding:12px 24px;font-family:${f};font-size:16px;line-height:20px;font-weight:700;color:${c.onAction};text-decoration:none;border-radius:6px;`,
    buttonInline: `display:inline-block;padding:12px 24px;background-color:${accent};font-family:${f};font-size:16px;line-height:20px;font-weight:700;color:${c.onAction};text-decoration:none;border-radius:6px;`,
    body: `margin:0;padding:0;width:100%;background-color:${c.surfaceSoft};`,
    outer: `width:100%;background-color:${c.surfaceSoft};`,
    outerCell: "padding:24px 12px;",
    container: "width:100%;max-width:600px;margin:0 auto;",
    headerNavy: `padding:24px 32px;background-color:${c.navy};text-align:left;`,
    headerLight: `padding:24px 32px;background-color:${c.surface};border-bottom:3px solid ${c.teal};text-align:left;`,
    logoNavy: `display:block;width:200px;max-width:100%;height:auto;border:0;font-family:${f};font-size:16px;line-height:1.3;font-weight:700;color:${c.onNavy};`,
    logoLight: `display:block;width:200px;max-width:100%;height:auto;border:0;font-family:${f};font-size:16px;line-height:1.3;font-weight:700;color:${c.ink};`,
    wordmarkNavy: `margin:0;font-family:${f};font-size:22px;line-height:1.3;font-weight:700;color:${c.onNavy};`,
    wordmarkLight: `margin:0;font-family:${f};font-size:22px;line-height:1.3;font-weight:700;color:${c.ink};`,
    card: `padding:32px;background-color:${c.surface};font-family:${f};font-size:16px;line-height:1.5;color:${c.ink};text-align:left;word-break:break-word;overflow-wrap:anywhere;`,
    footerCell: `padding:24px 32px;font-family:${f};font-size:13px;line-height:1.5;color:${c.body};text-align:left;`,
    footerP: `margin:0 0 8px;font-family:${f};font-size:13px;line-height:1.5;color:${c.body};`,
    footerStrong: `font-weight:700;color:${c.ink};`,
    footerLink: `color:${c.ink};text-decoration:underline;`,
  };
}

/** The closed set of every `style` value the renderer can emit for these settings. */
export function brandedMailStyleValues(branding: Pick<MailBranding, "accentColor" | "fontFamily">): ReadonlySet<string> {
  return new Set(Object.values(brandedMailStyleMap(branding.accentColor, branding.fontFamily)));
}

// ---------------------------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------------------------

interface OriginInfo {
  origin: string;
  /** false for http:// dev origins: no remote assets and no portal link. */
  remoteAllowed: boolean;
}

function parseOrigin(raw: string): OriginInfo {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return fail();
  }
  // Same bare-origin rule as server/config/env.ts (no path, query, fragment, credentials or trailing
  // slash), but spellings env.ts accepts (upper-case host or scheme, explicit default port) are
  // normalised through `url.origin` rather than rejected, so they never disable branding.
  const bare =
    /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#\s\\@]+$/.test(raw) &&
    url.pathname === "/" && !url.search && !url.hash && !url.username && !url.password;
  if (!bare || url.origin === "null") fail();
  if (url.protocol === "https:") return { origin: url.origin, remoteAllowed: true };
  if (url.protocol === "http:") return { origin: url.origin, remoteAllowed: false };
  return fail();
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const DATA_PNG_PREFIX = "data:image/png;base64,";

function checkedPreviewDataUri(dataUri: string): string {
  if (dataUri.length > MAX_PREVIEW_LOGO_DATA_URI_LENGTH || !dataUri.startsWith(DATA_PNG_PREFIX)) fail();
  const payload = dataUri.slice(DATA_PNG_PREFIX.length);
  if (!payload || payload.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) fail();
  const bytes = Buffer.from(payload, "base64");
  if (bytes.length < 24 || PNG_SIGNATURE.some((byte, i) => bytes[i] !== byte)) fail();
  // IHDR must declare the 500x150 lockup the layout is designed for.
  if (bytes.toString("latin1", 12, 16) !== "IHDR" || bytes.readUInt32BE(16) !== 500 || bytes.readUInt32BE(20) !== 150) fail();
  return dataUri;
}

function checkedYear(year: number): number {
  if (!Number.isInteger(year) || year < 2000 || year > 9999) fail();
  return year;
}

const CONTROL = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

/** Escapes a value for an HTML attribute or text node. */
const esc = (value: string): string => escapeHtmlText(value);
const attr = (style: string): string => {
  // Style values are server constants; assert they cannot break out of the attribute.
  if (/["<>&]/.test(style)) fail();
  return ` style="${style}"`;
};

// ---------------------------------------------------------------------------------------------
// Body serialiser
// ---------------------------------------------------------------------------------------------

interface SerialiseContext {
  s: StyleMap;
  preview: boolean;
  inPre: boolean;
  inButton: boolean;
}

type ElementNode = Extract<MailAstNode, { kind: "element" }>;

function hrefOf(node: ElementNode): string | null {
  const href = node.attrs.href;
  if (!href) return null;
  if (href.kind !== "url") return fail();
  const checked = parseAllowedTemplateUrl(href.url, { allowMailto: true });
  if (!checked || checked !== href.url) fail();
  return checked;
}

const isWhitespaceText = (node: MailAstNode) => node.kind === "text" && node.text.trim() === "";

/** `<p><a data-rp-button="primary">…</a></p>` (whitespace aside) is promoted to a block button. */
function soleButtonChild(node: ElementNode): ElementNode | null {
  const meaningful = node.children.filter((child) => !isWhitespaceText(child));
  const only = meaningful.length === 1 ? meaningful[0]! : null;
  return only && only.kind === "element" && only.tag === "a" && only.attrs.buttonPrimary ? only : null;
}

function serialiseButton(node: ElementNode, ctx: SerialiseContext, block: boolean): string {
  const inner = serialiseNodes(node.children, { ...ctx, inButton: true });
  const href = ctx.preview ? null : hrefOf(node);
  const open = href ? `<a href="${esc(href)}" rel="noopener noreferrer" class="rp-btn"` : `<span class="rp-btn"`;
  const close = href ? "</a>" : "</span>";
  if (!block) return `${open}${attr(ctx.s.buttonInline)}>${inner}${close}`;
  return (
    `<table role="presentation" border="0" cellpadding="0" cellspacing="0"${attr(ctx.s.buttonTable)}><tr>` +
    `<td bgcolor="${checkedAccentFromStyle(ctx)}"${attr(ctx.s.buttonCell)}>${open}${attr(ctx.s.buttonLink)}>${inner}${close}</td>` +
    "</tr></table>"
  );
}

function checkedAccentFromStyle(ctx: SerialiseContext): string {
  const match = /^background-color:(#[0-9A-F]{6});/.exec(ctx.s.buttonCell);
  return match ? match[1]! : fail();
}

const BLOCK_BUTTON_PARENTS = new Set<string | null>([null, "td", "th", "li", "blockquote"]);

function serialiseNodes(nodes: readonly MailAstNode[], ctx: SerialiseContext, parentTag: string | null = null): string {
  const parts: string[] = [];
  for (const node of nodes) {
    if (node.kind === "text") {
      parts.push(esc(node.text));
      continue;
    }
    parts.push(serialiseElement(node, ctx, parentTag));
  }
  return parts.join("");
}

function tableCellAttrs(node: ElementNode): string {
  let out = "";
  if (node.tag === "th" && node.attrs.scope) out += ` scope="${node.attrs.scope === "row" ? "row" : "col"}"`;
  if (node.attrs.colspan !== undefined) out += ` colspan="${Math.trunc(node.attrs.colspan)}"`;
  if (node.attrs.rowspan !== undefined) out += ` rowspan="${Math.trunc(node.attrs.rowspan)}"`;
  return out;
}

function serialiseElement(node: ElementNode, ctx: SerialiseContext, parentTag: string | null): string {
  const { s } = ctx;
  const children = (next: SerialiseContext = ctx) => serialiseNodes(node.children, next, node.tag);
  switch (node.tag) {
    case "br":
      return "<br>";
    case "hr":
      return `<hr class="rp-hr"${attr(s.hr)}>`;
    case "img": {
      const alt = node.attrs.alt ?? "";
      if (ctx.preview) return alt ? `<em>${esc(`[Image: ${alt}]`)}</em>` : "<em>[Image]</em>";
      const src = node.attrs.src ? parseAllowedTemplateUrl(node.attrs.src, { allowMailto: false }) : null;
      if (!src) return fail();
      return `<img src="${esc(src)}" alt="${esc(alt)}"${attr(s.img)}>`;
    }
    case "a": {
      if (node.attrs.buttonPrimary && !ctx.inButton) {
        return serialiseButton(node, ctx, BLOCK_BUTTON_PARENTS.has(parentTag));
      }
      const inner = children();
      if (ctx.inButton) return inner;
      const href = ctx.preview ? null : hrefOf(node);
      if (!href) return `<span class="rp-link"${attr(s.a)}>${inner}</span>`;
      return `<a href="${esc(href)}" rel="noopener noreferrer" class="rp-link"${attr(s.a)}>${inner}</a>`;
    }
    case "p": {
      const button = ctx.inButton ? null : soleButtonChild(node);
      if (button) return serialiseButton(button, ctx, true);
      return `<p dir="auto" class="rp-ink"${attr(s.p)}>${children()}</p>`;
    }
    case "h1":
    case "h2":
    case "h3":
    case "h4":
      return `<${node.tag} dir="auto" class="rp-ink"${attr(s[node.tag])}>${children()}</${node.tag}>`;
    case "strong":
    case "em":
      return `<${node.tag}${attr(s[node.tag])}>${children()}</${node.tag}>`;
    case "span":
      return `<span>${children()}</span>`;
    case "ul":
    case "ol":
      return `<${node.tag} class="rp-ink"${attr(s[node.tag])}>${children()}</${node.tag}>`;
    case "li":
      return `<li dir="auto" class="rp-ink"${attr(s.li)}>${children()}</li>`;
    case "blockquote":
      return `<blockquote dir="auto" class="rp-muted"${attr(s.blockquote)}>${children()}</blockquote>`;
    case "pre":
      return `<pre class="rp-code"${attr(s.pre)}>${children({ ...ctx, inPre: true })}</pre>`;
    case "code":
      return ctx.inPre ? `<code${attr(s.preCode)}>${children()}</code>` : `<code class="rp-code"${attr(s.code)}>${children()}</code>`;
    case "table":
      return `<table class="rp-ink" cellpadding="0" cellspacing="0"${attr(s.table)}>${children()}</table>`;
    case "thead":
    case "tbody":
    case "tr":
      return `<${node.tag}>${children()}</${node.tag}>`;
    case "th":
      return `<th class="rp-th"${tableCellAttrs(node)}${attr(s.th)}>${children()}</th>`;
    case "td":
      return `<td class="rp-cell"${tableCellAttrs(node)}${attr(s.td)}>${children()}</td>`;
    default:
      return fail();
  }
}

// ---------------------------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------------------------

const FONT_FILE_RE = /^https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?\/fonts\/inter-(?:400|600|700)-v\d{10}\.woff2$/;

function fontFaceCss(origin: string): string {
  const faces = ([400, 600, 700] as const).map((weight) => {
    const url = new URL(MAIL_BRAND_FONT_PATHS[weight], `${origin}/`).href;
    if (!FONT_FILE_RE.test(url)) fail();
    return `@font-face{font-family:'Inter';font-style:normal;font-weight:${weight};font-display:swap;src:url('${url}') format('woff2');}`;
  });
  return `@media screen{${faces.join("")}}`;
}

const c = MAIL_COLORS;
const DARK_CSS =
  "@media (prefers-color-scheme: dark){" +
  `.rp-bg{background-color:${c.darkPage} !important;}` +
  `.rp-card{background-color:${c.darkCard} !important;color:${c.darkText} !important;}` +
  `.rp-ink{color:${c.darkText} !important;}` +
  `.rp-muted{color:${c.darkMuted} !important;}` +
  `.rp-link{color:${c.darkLink} !important;}` +
  `.rp-code{background-color:${c.darkSunken} !important;color:${c.darkText} !important;}` +
  `.rp-th{background-color:${c.darkRaised} !important;color:${c.darkText} !important;border-color:${c.darkBorder} !important;}` +
  `.rp-cell{border-color:${c.darkBorder} !important;}` +
  `.rp-hr{border-top-color:${c.darkBorder} !important;}` +
  `.rp-footer,.rp-footer p{color:${c.darkMuted} !important;}` +
  `.rp-footer strong,.rp-footer a{color:${c.darkText} !important;}` +
  "}";
const SMALL_CSS =
  "@media only screen and (max-width:480px){" +
  ".rp-outer{padding:12px 0 !important;}" +
  ".rp-pad{padding-left:20px !important;padding-right:20px !important;}" +
  "}";
const BASE_CSS =
  ":root{color-scheme:light dark;supported-color-schemes:light dark;}" +
  "body{margin:0;padding:0;-webkit-text-size-adjust:100%;text-size-adjust:100%;}" +
  "table{border-collapse:collapse;}" +
  "img{-ms-interpolation-mode:bicubic;}";
const MSO_STYLE =
  "<!--[if mso]><style>body,table,td,th,p,a,li,h1,h2,h3,h4,blockquote,span,strong,em{font-family:Arial,Helvetica,sans-serif !important;}</style><![endif]-->";

function headerHtml(
  s: StyleMap,
  branding: MailBranding,
  logoSrc: string | null,
): string {
  const navy = branding.headerStyle === "navy";
  const cellStyle = navy ? s.headerNavy : s.headerLight;
  const bg = navy ? c.navy : c.surface;
  const content = logoSrc
    ? `<img src="${esc(logoSrc)}" width="200" height="60" alt="${esc(BRAND.logoAccessibleName)}"${attr(navy ? s.logoNavy : s.logoLight)}>`
    : `<p${attr(navy ? s.wordmarkNavy : s.wordmarkLight)}>${esc(BRAND.wordmark)}</p>`;
  return `<tr><td class="rp-pad" bgcolor="${bg}"${attr(cellStyle)}>${content}</td></tr>`;
}

function footerHtml(s: StyleMap, branding: MailBranding, origin: OriginInfo, preview: boolean, year: number): string {
  const lines: string[] = [];
  lines.push(`<p${attr(s.footerP)}><strong${attr(s.footerStrong)}>${esc(BRAND.companyLegalName)}</strong></p>`);
  if (branding.showTagline) lines.push(`<p${attr(s.footerP)}>${esc(BRAND.tagline)}</p>`);
  if (branding.footerNote) {
    if (branding.footerNote.length > 300 || CONTROL.test(branding.footerNote)) fail();
    lines.push(`<p${attr(s.footerP)}>${esc(branding.footerNote)}</p>`);
  }
  if (branding.supportEmail) {
    const mailto = supportMailto(branding.supportEmail);
    const address = esc(branding.supportEmail);
    const link = preview ? `<span${attr(s.footerLink)}>${address}</span>` : `<a href="${esc(mailto)}"${attr(s.footerLink)}>${address}</a>`;
    lines.push(`<p${attr(s.footerP)}>Questions? Email ${link}</p>`);
  }
  if (branding.showPortalLink && origin.remoteAllowed) {
    const label = "Open the ReadyPackets portal";
    const link = preview ? `<span${attr(s.footerLink)}>${label}</span>` : `<a href="${esc(`${origin.origin}/`)}"${attr(s.footerLink)}>${label}</a>`;
    lines.push(`<p${attr(s.footerP)}>${link}</p>`);
  }
  lines.push(`<p${attr(s.footerP)}>${esc(BRAND.copyright(year))}</p>`);
  return `<tr><td class="rp-footer rp-pad"${attr(s.footerCell)}>${lines.join("")}</td></tr>`;
}

function supportMailto(address: string): string {
  if (address.length > 254 || CONTROL.test(address) || /[?#&%\s]/.test(address)) fail();
  const mailto = parseAllowedTemplateUrl(`mailto:${address}`, { allowMailto: true });
  if (mailto !== `mailto:${address}`) fail();
  return mailto!;
}

function textSignature(text: string, branding: MailBranding, origin: OriginInfo): string {
  const lines = ["-- ", BRAND.companyLegalName];
  if (branding.showTagline) lines.push(BRAND.tagline);
  if (branding.footerNote) lines.push(branding.footerNote);
  if (branding.supportEmail) lines.push(`Questions? Email ${branding.supportEmail}`);
  if (branding.showPortalLink && origin.remoteAllowed) lines.push(`${origin.origin}/`);
  return `${text.replace(/\s+$/u, "")}\n\n${lines.join("\n")}`;
}

/**
 * Wraps one already-sanitised delivery message in the company-branded layout. Pure and
 * deterministic for equal input. Throws `MailBrandingRenderError` on any failure.
 */
export function renderBrandedMail(input: RenderBrandedMailInput): RenderBrandedMailResult {
  try {
    return renderUnchecked(input);
  } catch (error) {
    if (error instanceof MailBrandingRenderError) throw error;
    throw new MailBrandingRenderError("MAIL_BRANDING_RENDER_FAILED");
  }
}

function renderUnchecked(input: RenderBrandedMailInput): RenderBrandedMailResult {
  const { branding, logo } = input;
  if (input.mode !== "delivery" && input.mode !== "preview") fail();
  const preview = input.mode === "preview";
  const origin = parseOrigin(input.canonicalOrigin);
  const year = checkedYear(input.year);
  const s = brandedMailStyleMap(branding.accentColor, branding.fontFamily);
  if (contrastRatio(branding.accentColor, MAIL_COLORS.onAction) < 4.5) fail();
  if (typeof input.subject !== "string" || typeof input.text !== "string") fail();
  if (input.text.length > MAX_TEXT_BODY_LENGTH) throw new MailBrandingRenderError("MAIL_BRANDING_TOO_LARGE");

  const body = unwrapDeliveryHtmlDocument(input.html);
  if (body === null) fail();
  const roots = parseDeliveryBodyAst(body!);

  // Logo: preview accepts only data/none; delivery accepts only linked/embedded/none.
  const variant = branding.headerStyle === "navy" ? "dark" : "light";
  let logoSrc: string | null = null;
  let embeddedLogo: EmbeddedLogoRequirement | null = null;
  if (preview) {
    if (logo.mode === "data") logoSrc = checkedPreviewDataUri(logo.dataUri);
    else if (logo.mode !== "none") fail();
  } else if (logo.mode === "linked") {
    if (origin.remoteAllowed) {
      logoSrc = new URL(MAIL_BRAND_LOGO_PATHS[variant], `${origin.origin}/`).href;
      if (parseAllowedTemplateUrl(logoSrc, { allowMailto: false }) !== logoSrc) fail();
    }
  } else if (logo.mode === "embedded") {
    logoSrc = `cid:${MAIL_LOGO_CID}`;
    embeddedLogo = { cid: MAIL_LOGO_CID, variant, path: MAIL_BRAND_LOGO_PATHS[variant] };
  } else if (logo.mode !== "none") {
    fail();
  }

  const ctx: SerialiseContext = { s, preview, inPre: false, inButton: false };
  const bodyHtml = serialiseNodes(roots, ctx);
  if (!bodyHtml) fail();

  const webFont = !preview && origin.remoteAllowed && branding.fontFamily === "brand" && branding.loadWebFont;
  const css = `${webFont ? fontFaceCss(origin.origin) : ""}${BASE_CSS}${DARK_CSS}${SMALL_CSS}${preview ? MAIL_PREVIEW_FOCUS_CSS : ""}`;
  const head =
    '<head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta name="x-apple-disable-message-reformatting">' +
    '<meta name="color-scheme" content="light dark">' +
    '<meta name="supported-color-schemes" content="light dark">' +
    `<title>${esc(input.subject)}</title>` +
    `<style>${css}</style>${MSO_STYLE}</head>`;

  const html =
    `<!doctype html><html lang="en" dir="ltr">${head}` +
    `<body class="rp-bg"${attr(s.body)}>` +
    (preview ? MAIL_PREVIEW_FOCUS_OPEN : "") +
    `<table role="presentation" ${MAIL_SHELL_MARKER} class="rp-bg" width="100%" border="0" cellpadding="0" cellspacing="0" bgcolor="${c.surfaceSoft}"${attr(s.outer)}>` +
    `<tr><td class="rp-outer" align="center"${attr(s.outerCell)}>` +
    '<!--[if mso]><table role="presentation" width="600" align="center" border="0" cellpadding="0" cellspacing="0"><tr><td><![endif]-->' +
    `<table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0"${attr(s.container)}>` +
    headerHtml(s, branding, logoSrc) +
    `<tr><td class="rp-card rp-pad" bgcolor="${c.surface}"${attr(s.card)}>${bodyHtml}</td></tr>` +
    footerHtml(s, branding, origin, preview, year) +
    "</table>" +
    "<!--[if mso]></td></tr></table><![endif]-->" +
    "</td></tr></table>" +
    (preview ? MAIL_PREVIEW_FOCUS_CLOSE : "") +
    "</body></html>";

  const text = textSignature(input.text, branding, origin);
  if (Buffer.byteLength(html, "utf8") > MAX_RENDERED_HTML_BYTES || text.length > MAX_TEXT_BODY_LENGTH) {
    throw new MailBrandingRenderError("MAIL_BRANDING_TOO_LARGE");
  }
  return { html, text, embeddedLogo };
}
