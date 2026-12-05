# Increment 14 contract — company-branded e-mail for every outgoing message

Lead: /root. Branch: `feat/increment-14` (from `main` 056934c). Migration: none expected (the setting lives in the settings registry). If an owner finds a migration is needed, stop and tell the lead first.

## Request (owner, 2026-12-05, message 46)

> I want to make all emails that go out from the platform be company branded with the logo, color scheme and font

## Findings (lead, read from code at 056934c)

1. Every customer and staff message is built in `MailEngine.#deliver` (`server/modules/jobs/mail.ts`): `#content()` renders the template, `withOrderContext` may put a block after `<body>`, `#customerReceiptLink` may add a paragraph before `</body></html>`. The HTML part is the bare document from `wrapDeliveryHtmlDocument` (`server/modules/mailTemplates/sanitizer.ts`): no styles, no logo, no layout. Built-in templates are plain text turned into `<p>` paragraphs.
2. The sanitizer serialiser emits a small allow-listed tag set with no `style` attributes. `a[data-rp-button="primary"]` marks a call-to-action link but nothing styles it.
3. Two messages bypass the engine: the SMTP connection test (`server/modules/integrations/smtp.ts` near line 713) and the Microsoft Graph connection test.
4. Brand assets already ship with the portal: `shared/brand.ts` (`BRAND`, `BRAND_COLORS`, `BRAND_ASSETS`, versioned PNG lockups under `/brand/`), Inter 400/500/600/700 under `/fonts/`, and the token table in `client/src/styles/index.css`. `loadAllowlistedBrandLogo` in `server/modules/compliance/invoicePdf.ts` already resolves allow-listed brand PNGs across native, Docker and source layouts.
5. Mail settings use `defineSetting` in `server/modules/jobs/mailSettings.ts` (capability `mail.manage`, managed page link). The template editor shows `previewHtml`, an inert projection with no images or outbound links, in a sandboxed frame.
6. Transports take `{subject, text, html, attachments?}`; attachments are limited to one server-generated file and travel encrypted through the outbox. There is no inline-image support.

## What mail clients allow (drives the design)

- Custom fonts load only in some clients (Apple Mail, iOS Mail, Thunderbird, Samsung Email); Gmail, Yahoo and the Outlook family show the next font in the stack. The stack must therefore be chosen deliberately and the design must look right in Arial/Helvetica.
- Many clients drop `<style>` blocks or classes. Every visual property that matters must be an inline `style` attribute written by the server.
- Classic Outlook for Windows renders with the Word engine: table layout, no `max-width` on `div`, no border-radius, no background images.
- Remote images may be blocked until the reader allows them. The header must still read as ReadyPackets with the image off (band colour plus styled `alt` text).
- Dark mode may recolour light areas. A dark header band with the dark-appearance lockup survives both modes better than a transparent logo on white.

## Decisions

### D1 — one branded layout, applied at the single delivery point

Every message the portal sends gets the same shell: header band with the logo, body card, call-to-action button style, footer. It is applied as the last content step in the engine, after order-context and receipt additions, to the normal message, the redacted audit copy, retained content, captured dev mail, `[TEST]` sends and template "send test to me". The two connection-test messages (finding 3) use the same renderer. Subjects do not change. No template, override or custom template has to be edited.

### D2 — settings (`jobs.mail.branding`)

`shared/mailBranding.ts` (pure; owner jobs_engineer; land first so others can import):

```ts
export const mailBrandingSchema = z.strictObject({
  enabled: z.boolean(),                              // off = today's bare HTML (break-glass)
  headerStyle: z.enum(["navy", "light"]),            // navy band + dark-appearance lockup | white band + light-appearance lockup with a teal rule
  logoDelivery: z.enum(["linked", "embedded", "none"]),
  accentColor: /^#[0-9A-F]{6}$/ upper-cased,         // buttons and links
  fontFamily: z.enum(["brand", "system"]),           // brand = Inter stack; system = Helvetica/Arial stack
  loadWebFont: z.boolean(),                          // adds @font-face for Inter from the portal origin
  showTagline: z.boolean(),
  showPortalLink: z.boolean(),
  supportEmail: "" | e-mail (max 254, no control characters),
  footerNote: string, max 300, no control characters, no line breaks,
});
export const MAIL_BRANDING_DEFAULT = { enabled: true, headerStyle: "navy", logoDelivery: "linked", accentColor: "#137568",
  fontFamily: "brand", loadWebFont: true, showTagline: true, showPortalLink: true, supportEmail: "", footerNote: "" };
```

- `accentColor` is refused unless its WCAG contrast against `#FFFFFF` is at least 4.5:1 (it is used as link text on white and as the button background under white text). Export `contrastRatio(hexA, hexB)` and `mailAccentIssue(hex)`; the client uses the same functions for live feedback.
- No free header colour and no logo upload in this increment: the two header styles use the approved lockups unchanged (brand guide: never recolour, redraw or re-typeset). A logo upload is recorded as a follow-up.
- Setting definition in `mailSettings.ts`: key `jobs.mail.branding`, `writeCapability: "mail.manage"`, `managedBy: { href: "/admin/email-branding", label: "E-mail branding" }`, `exportable: true` (no secrets in it) unless the settings owner finds a reason against.
- Default after upgrade is `enabled: true`: mail is branded without any configuration.

### D3 — the renderer (pure, server-owned styles)

`server/modules/mailTemplates/brandLayout.ts`, owner ui_foundation_engineer.

```ts
export const MAIL_LOGO_CID = "logo@brand.readypackets";            // fixed, never recipient-specific
export type BrandedLogo =
  | { mode: "linked"; url: string }      // absolute https URL on the canonical origin, versioned file name
  | { mode: "embedded" }                 // <img src="cid:MAIL_LOGO_CID">
  | { mode: "data"; dataUri: string }    // admin preview only
  | { mode: "none" };
export function renderBrandedMail(input: {
  subject: string; html: string; text: string;      // html = delivery document from wrapDeliveryHtmlDocument, already sanitised
  branding: MailBranding; canonicalOrigin: string; logo: BrandedLogo; year: number;
}): { html: string; text: string };
```

- Input body is re-parsed with the strict sanitizer parser (`parseHtmlToAst`, `allowPlaceholders: false`) and serialised by a branded serialiser that adds inline styles from a fixed map keyed by tag. No style, class, colour or URL from a template author, a variable or a recipient ever reaches a `style` attribute. The only non-constant values in styles are `accentColor` (already schema-checked, re-checked against `^#[0-9A-F]{6}$` at use) and the two font stacks (constants).
- Layout: `<!doctype html>`, `<html lang="en" dir="ltr">`, `<title>` = escaped subject, `<meta name="color-scheme" content="light dark">` and `supported-color-schemes`, a 600 px-max centred `role="presentation"` table that is fluid down to 320 px, logical reading order header → body → footer, no layout images, no background images, no hidden text other than nothing (no preheader in this increment), no tracking pixel, no per-recipient URL anywhere in the shell.
- Header: band `#0D1B2A` with the dark-appearance horizontal lockup (500x150 file shown at 200x60) or white band with the light-appearance lockup and a 3 px `#20A090` rule. `alt` = `BRAND.logoAccessibleName`, with `alt` text styled so the band still reads as ReadyPackets when images are off. `logo.mode === "none"` shows the wordmark text `BRAND.wordmark` in the band instead.
- Body: card `#FFFFFF`, text `#0D1B2A`/`#4A5568`, 16 px base, line-height 1.5 or more, headings in the same stack, links underlined in `accentColor`, tables/lists/blockquote/code styled from the map. Left-aligned text.
- Button: `a[data-rp-button="primary"]` becomes a padded table-cell button (`bgcolor` + inline background `accentColor`, text `#FFFFFF`, bold, at least 44 px tall, readable when CSS is stripped because it stays a real link with its text).
- Footer: `Ready Packets Consulting LLC`, tagline (optional), `footerNote` (optional, escaped), support address as a `mailto:` link (optional), portal link to the canonical origin (optional), copyright line. Small text is at least 13 px and at least 4.5:1 against its background.
- `<style>` block is an enhancement only: `@font-face` for Inter 400/600/700 from `${canonicalOrigin}/fonts/…` when `fontFamily === "brand" && loadWebFont`, `prefers-color-scheme: dark` colours, and a small-screen padding rule. The message must look correct with the whole block removed.
- Font stacks: brand `Inter, "Helvetica Neue", Helvetica, Arial, sans-serif`; system `"Helvetica Neue", Helvetica, Arial, sans-serif`.
- Plain-text part: the original text plus a signature block (`-- ` line, legal name, tagline if shown, footer note, support address, portal URL). Nothing else in the text changes.
- Size: throws if the result exceeds the existing 512 KB HTML or 65,536-character text limits. Throws on any parse or invariant failure. Never logs content.
- Tests: unit tests for every allowed tag, button, both header styles, all logo modes, both fonts, option switches, escaping of subject/footer/support address, hostile input (already-sanitised but adversarial: nested tables, long words, RTL text, `data-rp-button` on odd parents), size limits, determinism. Add the renderer to the sanitizer fuzz invariants: output has no `<script`, no event handler attribute, no `style` value outside the fixed map, no URL scheme other than `https:`, `mailto:` and `cid:` (and `data:image/png;base64,` only in preview mode).
- A dev script `scripts/dev/mail-samples.ts` (or a test helper) writes a sample of each layout variant to a folder so the lead can open them in Chromium at 320 to 1440 px, light and dark.

### D4 — engine integration (fail open, logged)

Owner jobs_engineer (`server/modules/jobs/`).

- Read `jobs.mail.branding` once per delivery. When `enabled`, call `renderBrandedMail` for the message and, separately, for the redacted copy. The branded result is what is sent, retained and captured.
- Logo: `linked` → `${canonicalOrigin}/brand/<versioned file>` (file chosen by `headerStyle`; same URL for every recipient). `embedded` → load the PNG through an allow-list loader shared with the invoice PDF code (move/re-export it rather than copy it), cache in memory, pass to the transport as an inline image; if the file cannot be loaded, fall back to `linked` and log. `none` → no image.
- New optional field on the deliverable content: `inlineImages?: readonly { cid: string; filename: string; contentType: "image/png"; content: Buffer }[]` (at most one, at most 64 KB). It never goes through the outbox payload or the attachment store and is not counted as an attachment in the mail centre.
- Fail open: if branding throws for any reason, send the unbranded content exactly as today. Mail such as password resets, MFA codes and receipts must never be lost because of presentation. Record a structured warning `mail.branding.fallback` with `mailId`, `correlationId`, `template`, fixed `reasonCode`; no content, no address. Show the fact on the mail detail in the mail centre if a field for it exists cheaply; otherwise log only.
- Server procedures (namespace chosen to match the existing mail routers; document in API.md):
  - `preview` (query or mutation, `mail.manage`): input = a candidate branding object (validated with the schema) and `sample: "notice" | "button" | "long"`; output `{ html, text }` rendered with fixed synthetic sample content (`Zeus Greene`, `RPCUS-A1B2CJJG5`, project `Ice Queen`) and the logo as a `data:` URI. No customer data, no settings write.
  - `sendTest` (mutation, `mail.manage`, step-up, rate-limited like the existing template test): sends the fixed sample to the signed-in administrator's own verified address through the normal engine with the saved branding. Subject starts `[TEST]`.
  - Reading and saving the setting use the existing settings API (step-up and audit already apply). If the generic API cannot express the contrast check error per field, say so and add a thin `update` procedure.

### D5 — transports

Owner integrations_engineer.

- SMTP (`integrations/smtp.ts`): pass `inlineImages` to nodemailer as `attachments` with `cid`, `contentDisposition: "inline"`, fixed file name and content type. Graph (`integrations/graph/service.ts`): `fileAttachment` with `isInline: true` and `contentId`. Existing size and count checks stay; add the inline image to the size check.
- The SMTP and Graph connection-test messages are rendered through `renderBrandedMail` with the saved branding (fail open in the same way).
- Unit tests for both transports: MIME/JSON shape, no inline part when `inlineImages` is absent, regular attachment plus inline image together.

### D6 — admin page "E-mail branding"

Owner recovery_ops_engineer (client), route `/admin/email-branding`, nav entry next to "E-mail delivery" and "E-mail templates", capability `mail.manage`.

- Sections: on/off switch with a plain explanation; header style (two radio cards showing the real lockups); logo delivery (linked / embedded / none, each with one sentence on the trade-off); accent colour (hex field + native colour input, live contrast result, "Reset to brand colour"); font (brand / system) and "Load Inter from the portal for mail apps that support it"; footer (tagline, portal link, support address, footer note with a character count).
- Live preview beside (desktop) or below (mobile) the form: sandboxed `iframe` using the server `preview` output for the unsaved values, debounced; switches for sample (notice / button / long), width (phone 360 / desktop 640) and "dark background" framing. The frame has a title, is not a keyboard trap, and a text note explains that Gmail and Outlook will show Arial/Helvetica in place of Inter.
- Save (step-up), "Send a test to me", "Reset all to brand defaults" (confirm dialog). Unsaved-changes guard. Errors shown per field and in a summary, announced politely. Works at 320 px and at 400 % zoom, keyboard only, both themes.
- Template editor (`MailTemplateEditorPage.tsx`): the preview shows the branded shell when branding is on; update the helper text under the preview so it stays true.
- Component tests with Testing Library (labels carry "(required)": use `^Label` regexes).

### D7 — template centre preview

Owner engagement_engineer (`server/modules/mailTemplates/service.ts`, `sanitizer.ts` only where needed, `API.md`).

- `previewHtml` returned for template previews is the inert projection of the body wrapped by `renderBrandedMail` with `logo.mode = "data"` when branding is enabled, so the editor shows what recipients get. The projection must stay inert: no outbound link, no remote image, no remote font (omit `@font-face` in preview mode or point nowhere).
- Check the page CSP and the frame sandbox allow a `data:image/png` image inside the preview frame; if not, agree the smallest change with http_security_engineer.

### D8 — static assets

Owner portable_ops_engineer.

- `/fonts/*.woff2` and `/brand/*.png` are served with long-lived immutable caching (versioned names) and, for the fonts only, `Access-Control-Allow-Origin: *` and `Cross-Origin-Resource-Policy: cross-origin` so mail apps can load Inter. Nothing else on the origin changes its CORS or CORP policy. These requests are never recorded as message opens and carry no identifiers.
- Confirm the brand PNGs and fonts are present and readable by the service user in the native install, the Docker image and the source layout, and that the loader finds them (`RP_STATIC_DIR`). Add a `/readyz`-independent startup log line if the mail logo cannot be found (not fatal).
- Update `deploy/` docs and the reverse-proxy examples if they set headers for static files.

### D9 — audit, logging, SIEM

Owner audit_engineer (with siem_engineer if mapping work is needed).

- Setting changes already produce audit events through the settings registry: confirm the event for `jobs.mail.branding` carries before/after values (none are secret), appears in the audit centre with a usable filter, and maps to SIEM. Add catalogue entries for `mail.branding.test_sent` and the `mail.branding.fallback` log event (fixed reason codes: `MAIL_BRANDING_RENDER_FAILED`, `MAIL_BRANDING_TOO_LARGE`, `MAIL_BRANDING_LOGO_UNAVAILABLE`, `MAIL_BRANDING_SETTING_INVALID`).
- No message content, recipient address or footer text in logs.

### D10 — security review

Owner http_security_engineer (source only): design review of this contract first (reply with BLOCKER / SHOULD / NOTE within the first pass), then code review of D3, D4, D5, D7, D8 at a named commit. Points to check: style injection, HTML injection through subject/footer/support address, header injection, `cid` handling, preview frame sandbox and CSP, font CORS scope, fail-open path cannot leak unredacted content into the redacted copy, size limits, capability and step-up on every new procedure, isolation sweep probes for every new mutation, CodeQL patterns (no `startsWith` URL checks, no partially anchored regex alternations, also in tests).

### D11 — assurance

Owner assurance_engineer.

- Integration test that iterates every registered template (built-in catalogue, a template-centre HTML override, a `custom.<slug>` template, automation `email.send_template`, receipt with and without PDF, policy notice, audit copy, `[TEST]` send) with sample variables and asserts the delivered message is branded: shell marker present once, logo per setting, button styled, text signature present, subject unchanged, redacted copy branded and still redacted.
- `enabled: false` gives byte-identical output to `main` for the same input. Forced renderer failure delivers unbranded and logs the fallback.
- Capability, step-up and isolation coverage for the new procedures; rate limit on `sendTest`.

### D12 — documents

Owner platform_engineer.

- `docs/session-logs/2026-12-05-session-01.md`: message 45 (question about workflow transitions and the answer given) and message 46 (this increment), filled in as work lands; verification and merge sections left for the lead.
- CHANGELOG, STATUS, application context file, administrator guide section "E-mail branding" (what each option does, what mail apps do with fonts and images, how to test), `server/modules/jobs` and `mailTemplates` API.md cross-links, go-live rows `EML-01` onward (send a test to Gmail, Outlook for Windows, Apple Mail / iPhone; check images-off; check dark mode; check a receipt with PDF; check the plain-text part).
- Follow-ups to record: custom logo upload; per-template opt-out; preheader text; localisation of the shell.

## Rules for everyone

- Synthetic data only. Never print or log secrets, codes or message content. The repository is public.
- Commit only your own paths with `scripts/dev/commit.sh "<message>" <paths>` (it adds the co-author trailer; never add a second). Do not push; the lead pushes. No `git stash`, no force pushes, no branch switches in the shared tree.
- `source scripts/dev/env.sh`; type-check with `scripts/dev/tc.sh [filter]`; eslint and vitest under `NO_COLOR=1 flock /tmp/rp-light.lock pnpm exec …` on your own files only. Do not run the full suite; the lead does.
- Report to the lead with: commit hashes, files, what you ran and its result, what you did not run, open questions. Say plainly what is not verified.
- If this contract is wrong or two parts collide, tell the lead before working around it.

## Amendments

**A1 (D1/D4, development capture):** Preserve the existing captured text unchanged. Store the final HTML
alongside it in the same encrypted capture envelope, with the same profile and access guards. Old captures
can omit HTML. Receipt capture still uses only the synthetic placeholder, branded when enabled, with no
PDF, receipt data or inline image bytes.

**A2 (D8, public mail assets):** The real bundled filenames `/fonts/inter-{400,600,700}-v2026101502.woff2`
are immutable and have `Access-Control-Allow-Origin: *` and `Cross-Origin-Resource-Policy: cross-origin`.
The existing unversioned portal fonts keep revalidation and their existing access policy. Only the two
versioned 500×150 horizontal mail PNGs get `Cross-Origin-Resource-Policy: cross-origin` for direct
cross-site image display; they do not get CORS. Keep the OFL license beside the fonts. The mail renderer
and server use the shared paths from `shared/brand.ts`. Do not widen API, HTML, missing-resource or other
static responses.

**A3 (D3, delivery envelope):** The strict parser rejects the delivery envelope's `<head>` and
`<meta>`; do not relax the sanitizer. Export the exact prefix and suffix constants used by
`wrapDeliveryHtmlDocument` from `sanitizer.ts` alongside `unwrapDeliveryHtmlDocument(html): string | null`.
Unwrap by exact string prefix/suffix match, not by a relaxed regex. The renderer unwraps and strictly
parses the body as a fragment; an envelope mismatch throws so the engine can fall back to the original
safe content. Engine additions (the order-context block and receipt paragraph) must leave the envelope
byte-exact. Test that an ordinary built-in customer message is branded rather than silently falling
back. Owners: ui_foundation_engineer (renderer), engagement_engineer (sanitizer exports), jobs_engineer
(engine additions).

**A4 (D6/D7, dedicated inert preview response):** The page's inherited `style-src 'self'` blocks the
inline styles in `srcdoc`, and the existing frame policy blocks data PNGs. Do not weaken the page CSP or
feed delivery documents into `srcdoc`. Use the same dedicated preview response for the branding page and
the template editor. An authenticated `mail.manage` mutation renders an inert document with no link
targets, remote fonts or network resources. The only image is a bounded data PNG from the bundled
allow-listed file. Keep the document in a small in-process store bound to the signed-in user and
session, with a short TTL (about 60 seconds), small per-user and global caps, and a document size cap.
Return an unguessable preview ID. The iframe loads `GET <preview path>/<id>` with the same session and
capability checks. The response is `Content-Type: text/html`, `Cache-Control: no-store`,
`X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer`, with its own CSP:
`sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`.
Keep `sandbox=""` and `referrerPolicy="no-referrer"` on the iframe. An expired ID shows a short “Preview expired”
note and the page re-requests it. A stateless variant requires the same guarantees and agreement with
the security reviewer and lead notification. Owners: jobs_engineer (mutation, store and GET route),
engagement_engineer (template-preview integration), recovery_ops_engineer (shared client frame),
http_security_engineer (review).

**A5 (security first pass):**

- **D4 (jobs_engineer):** Brand the normal message and redacted copy independently; each falls back to
  its own already-sanitised original on failure. If masking fails, drop the redacted copy as before;
  never substitute unredacted content. Explicitly project retained and captured fields; inline image
  bytes, receipt variables and PDF never enter the redacted copy, retention or capture. The A1 capture
  HTML remains in the existing encrypted development-profile envelope with role and TTL guards: no
  new raw-HTML route, DOM mount or `srcdoc`. Preview is a POST mutation so candidate footer/support
  values never enter a URL. Require live `mail.manage` on the mutation and GET route. SendTest goes
  only to the caller's own verified address with live step-up and rate limiting.
- **D5 (integrations_engineer):** Use a fixed generated CID, filename and MIME type and exactly one
  bounded PNG Buffer. Bind the inline part to the renderer's embedded mode: no CID without a part and
  no part without a CID. Keep Nodemailer's `disableFileAccess` and `disableUrlAccess`. Apply Graph's
  final serialised size cap (in `service.ts`) to inline-only messages and test sends, too. Resolve a
  missing optional logo before the wire without changing unknown-outcome/no-retry behaviour.
- **D3 (ui_foundation_engineer):** Parse and validate the canonical origin using URL (HTTPS, bare
  origin); on a non-HTTPS development origin, emit no remote assets (wordmark text, no `@font-face`)
  without failing delivery. Derive URLs from shared brand constants, encode fixed CSS URLs, and
  escape title, attributes and footer independently. Render the support address as a simple mailto
  without header parameters. Use an explicit `delivery | preview` mode; preview remains inert even
  if the logo is missing, none is selected, or branding is off. Test strict re-parsing of the
  serialised `rel` attributes, including the receipt link.
- **D9 (audit_engineer):** Keep `value_changed` for object settings. Do not add before/after footer
  text or support addresses to audit or SIEM. This supersedes D9's before/after values wording.
  Changed field names without values are acceptable if cheap.
- **D12 (platform_engineer):** Linked logo and remote-font URLs are shared by all recipients and
  have no message or recipient identifier. Mail apps that request them can still disclose IP and
  app details. To avoid those requests, choose embedded or no logo and turn remote fonts off.
  Do not describe the requests as anonymous or say that tracking is impossible.
- **D8 (portable_ops_engineer):** Asset requests are not recorded as message opens. Negative tests
  must verify that the CORS and CORP grants only apply to the exact intended files.

**A5 (accepted from the security first pass):**

- D4 (jobs_engineer): brand the normal message and the redacted copy independently; each falls back to
  its own already-sanitised original on failure. If masking fails the redacted copy is dropped as today,
  never replaced by unredacted content. Explicit field projection for retained and captured content;
  inline image bytes, receipt variables and the PDF never enter the redacted copy, retention or capture.
  Capture HTML (A1) stays inside the existing encrypted dev-profile envelope with its role and TTL
  guards: no new raw-HTML route, no DOM mount, no `srcdoc`.
- D4 (jobs_engineer): preview is a POST mutation, so a candidate footer note or support address is never
  in a URL; live `mail.manage` check on the mutation and on the GET route; `sendTest` goes only to the
  caller's own verified address with live step-up and a rate limit.
- D5 (integrations_engineer): fixed generated `cid`, file name and MIME type; exactly one bounded PNG
  `Buffer`; the inline part is bound to the renderer's embedded mode (no `cid` image without the part
  and no part without the `cid`); keep nodemailer `disableFileAccess` and `disableUrlAccess`; the Graph
  final serialised size cap also applies to inline-only messages and to test sends; a missing optional
  logo is resolved before the wire and does not change the existing unknown-outcome / no-retry behaviour.
- D3 (ui_foundation_engineer): parse and validate the canonical origin with `URL` (https, bare origin);
  on a non-https development origin emit no remote assets (wordmark text, no `@font-face`) rather than
  failing delivery; derive the selected asset URLs internally from `shared/brand.ts` constants; fixed
  encoded URLs in CSS; escape title, attributes and footer independently; the support address is a
  simple `mailto:` with no header parameters; an explicit mode discriminant (`delivery` | `preview`)
  rather than inferring inertness from the logo mode, so the preview is inert also when the logo is
  missing, set to none, or branding is off; test strict re-parse of serialiser-produced `rel` attributes
  including the receipt link.
- D9 (audit_engineer): keep the existing settings audit behaviour (`value_changed` for object settings).
  Do not add before/after footer text or the support address to audit or SIEM. This overrides the
  "before/after values" wording in D9. Changed-field names without values are acceptable.
- D12 (platform_engineer): wording for the linked logo and remote font: the URLs are the same for every
  recipient and carry no message or recipient identifier, but the recipient's mail app still makes a
  request to the portal that reveals its IP address and app details. Administrators who do not want that
  choose embedded or none and switch off the remote font. Do not write "anonymous" or "no tracking
  possible".
- D8 (portable_ops_engineer): brand asset and mail font requests are not recorded as message opens;
  negative tests show the CORS/CORP changes apply to the exact files only.
