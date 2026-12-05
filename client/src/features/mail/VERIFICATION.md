# `client/src/features/mail` — Verification

Owners: `siem_engineer` (Increment 03, Package E) and `recovery_ops_engineer` (Increment 14, D6 `/admin/email-branding`).

## Automated Verification Run

- `scripts/dev/tc.sh client/` — 0 TypeScript diagnostics.
- `NO_COLOR=1 flock /tmp/rp-light.lock pnpm exec eslint client/src/features/mail client/src/lib/mailPreview client/src/features/mailTemplates/pages/MailTemplateEditorPage.tsx` — 0 lint warnings/errors.
- `NO_COLOR=1 flock /tmp/rp-light.lock pnpm exec vitest run client/src/features/mail/mail.test.tsx` — component + accessibility (`axe-core`) suite for `/admin/email-delivery`.
- `NO_COLOR=1 flock /tmp/rp-light.lock pnpm exec vitest run client/src/features/mail/emailBranding.test.tsx client/src/lib/mailPreview/mailPreviewFrame.test.tsx` — component + accessibility (`axe-core`) suites covering:
  - Route & console navigation registration (`/admin/email-branding`, group `"Integrations"`, order `61.5`, capability `mail.manage`).
  - `pageA11y` (`axe-core`) verification in both light and dark themes (designed and tested against WCAG 2.2 AA).
  - Sandboxed `MailPreviewFrame` (`sandbox=""`, `referrerPolicy="no-referrer"`, `GET /api/mail/preview/<id>`), width (`360 px` / `640 px`) and dark-framing toggles, bounded proactive renewal + `"Preview expired"` recovery, and hosted-demo plain-text fallback.
  - 4.5:1 accent colour contrast validation, per-field errors, polite error summary with focus links, step-up MFA on save / preview / `"Send a test to me"` / `"Reset all to brand defaults"`, and unsaved-changes navigation guard.

## Sandbox & Provider Limitations

- Tested against local Vitest tRPC / step-up mocks only. Never tested against a live SMTP relay, live Microsoft Entra / Exchange Online tenant, or desktop/mobile mail clients (Gmail, Apple Mail, Outlook) in this sandbox. Operators verify live delivery after installation using **Send a test to me**, **Send SMTP test to me**, and **Send Graph test to me**.
