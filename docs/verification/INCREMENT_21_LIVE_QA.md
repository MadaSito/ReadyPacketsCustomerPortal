# Increment 21 live QA record

Code head checked: `1334df96` on `feat/increment-21-policies-order-flow` (base `a52f31e1` plus a print-style change in
`client/src/styles/index.css` only). Live QA by observability_builder on an isolated local installation with synthetic
data only (customers and companies under `example.test`); no outbound e-mail or webhooks. The screenshots, PDFs and
database used are kept outside the repository.

Status of these results: engineer-reported (observability_builder). The lead confirmed on GitHub that `a52f31e1` to
`1334df96` changes only `client/src/styles/index.css`. The other results have not been checked independently.

## Cases

| Case | What was checked | Result |
| --- | --- | --- |
| 1 | A database at migration `0016` upgraded through `0017`, `0018` and `0019` without data loss; `/healthz` and `/readyz` healthy afterwards. | PASS |
| 2 | Exactly one **Start order** button on the dashboard, the orders list and the order header; no "Finish order" or "Start Phase 1" anywhere; 0 axe violations; keyboard Tab order checked. | PASS |
| 3 | A non-owner order member is refused `orders.start` (`FORBIDDEN`) and sees no Start button; an order of another customer gives `NOT_FOUND`. | PASS |
| 4 | Customer-submitted phases: automatic acceptance moves on straight away; a team-reviewed phase on a pinned version refuses leaving before submit (`STAGE_SUBMIT_REQUIRED`) and while waiting for review (`STAGE_REVIEW_PENDING`) and moves on when staff accept; a manual last phase stays below 100 % (66 %) until closed, then 100 %. | PASS |
| 5 | Workflow restore: publish version 1, edit and publish version 2, restore version 1 and publish it as version 3; version 3 matches version 1 exactly and version 2 is unchanged. | PASS |
| 6 | File hide/show and the customer's version on every customer path tried: list, team files, download ticket and download bytes, document status and versions, phase ZIP (a kept original gives the original's bytes only); a hidden phase archive is refused; staff **Files** tab 0 axe violations. | PASS |
| 7 | **Add policies from files** with `.md`, `.txt`, `.docx` and `.pdf`: needs step-up; 50 files accepted, 51 refused (`BAD_REQUEST`); a failing batch creates nothing; 0 axe violations. | PASS |
| 8 | Stamped copy and **Business time zone**: default UTC; change needs step-up; an invalid zone is refused; America/New_York saved; a winter stamp shows `EST (UTC-05:00)` and UTC; the copy is unchanged after a later zone change and a later name change. | PASS |
| 9 | Typed-signature upgrade: a name that differs from the profile is refused (`SIGNER_NAME_MISMATCH`); markup in the name is refused; a replay changes nothing; the customer sees copy 2 only, staff see copy 2 and the earlier copy 1. | PASS |
| 10 | `/terms` before and after a `terms-of-use` policy is published; 0 axe violations. | PASS |
| 11 | **Customer menu**: hidden items absent at 320, 768 and 1280 px; Orders, Security and Account settings cannot be hidden (refused by the API) and stay shown; hidden pages still open by link and keep their server checks; 0 axe violations; keyboard Tab checked. | PASS |
| 12 | **Print or save as PDF** from the customer dialog (light and dark theme) and the staff dialog: 7-page PDFs, page 1 not clipped inside the 16 mm margin, policy formatting kept, the signature block with the copy fingerprint kept whole on the last page, no app chrome; `/terms` and the order page print unharmed by the page margin. | PASS |
| 13 | Audit: every increment 21 action recorded, each with a request id and trace id (and a correlation id on background events). | PASS |

## Migration checks

- `0016` → `0019` on a database with existing rows, including stamped-copy rows, so the `0019` index swap was
  exercised. The order drizzle generated (drop the old unique index first) fails on MySQL with error 1553 because the
  foreign key needs an index; the committed `0019` adds the new index before dropping the old one and passes.
- A second fresh database migrated `0016` → `0019` for the browser run.

## Print: three attempts (lesson)

1. **`a52f31e1`: failed.** The print style reset `transform` on the dialog's ancestors, but the dialog is centred
   with the separate CSS `translate` property (Tailwind v4), which `transform: none` does not touch. Page 1 was
   clipped on the left and top.
2. **`6eb30379`: failed for the dialogs.** The fix added `translate: none`, `rotate: none` and `scale: none` plus a
   16 mm page margin (the margin worked for `/terms` and the order page). The production CSS minifier rewrote the
   three static declarations into a single `transform` and dropped `translate`, so the dialog was still moved off the
   page. The source looked right; only the built bundle showed the problem.
3. **`1334df96`: passed.** The values now go through a custom property (`var(--rp-print-none)`) and the Tailwind
   translate, rotate and scale variables are reset, which the minifier keeps. Checked on the built bundle and on PDFs
   rendered from a clean checkout of `1334df96`.

Lesson: check print and other CSS fixes against the production build output and a real PDF, not only the source
file or the dev server.

## Not tested

- Browsers other than Chromium (Safari and Firefox printing and rendering).
- Physical phones and real touch hardware (phone layouts were checked in Chromium at 320 px and 768 px).
- Screen readers (NVDA, VoiceOver, JAWS); accessibility was checked with axe-core (0 serious or critical) and keyboard
  Tab passes only.
- A summer (EDT, `UTC-04:00`) stamp on a live system clock; it was checked with the same `Intl.DateTimeFormat` call
  the stamp uses, for a July date. The live stamp checked was winter (EST, `UTC-05:00`).
- Outbound e-mail and webhook delivery (held locally; nothing is sent from the QA installation).
