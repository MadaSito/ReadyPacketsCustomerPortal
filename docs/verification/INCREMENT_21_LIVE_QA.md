# Increment 21 live QA record

Code head checked first: `1334df96` on `feat/increment-21-policies-order-flow` (base `a52f31e1` plus a print-style change in
`client/src/styles/index.css` only). Final code head: `435aadbd` (tree `baecb62d`), see [On the final head](#on-the-final-head). Live QA by observability maintainer on an isolated local installation with synthetic
data only (customers and companies under `example.test`); no outbound e-mail or webhooks. The screenshots, PDFs and
database used are kept outside the repository.

Status of these results: engineer-reported (observability maintainer), for the first run and for the click-through pass. The lead confirmed on GitHub that `a52f31e1` to
`1334df96` changes only `client/src/styles/index.css`. The other results have not been checked independently.

How the first run was driven: mostly through the API. Most screens were rendered, screenshotted and checked with axe
and the keyboard, but not operated by clicking; only cases 7 and 12, and parts of cases 2 and 8, were clicked. The
settings in cases 8 and 11 were written through the API (`platform.admin.settings.update`). The column "How it was
driven" gives the detail per case. A second pass operated by real clicks is recorded under
[Click-through pass](#click-through-pass).

## Cases

| Case | What was checked | How it was driven (first run) | Result |
| --- | --- | --- | --- |
| 1 | A database at migration `0016` upgraded through `0017`, `0018` and `0019` without data loss; `/healthz` and `/readyz` healthy afterwards. | CLI and database only (migrations, `/healthz`, `/readyz`). | PASS |
| 2 | Exactly one **Start order** button on the dashboard, the orders list and the order header; no "Finish order" or "Start Phase 1" anywhere; 0 axe violations; keyboard Tab order checked. | Mixed: **Start order** clicked on the order page; the order itself created through the API; dashboard, list and detail screens rendered and checked, not operated. | PASS |
| 3 | A non-owner order member is refused `orders.start` (`FORBIDDEN`) and sees no Start button; an order of another customer gives `NOT_FOUND`. | API (`orders.start` refusal); the non-owner screens rendered and checked, not operated. | PASS |
| 4 | Customer-submitted phases: automatic acceptance moves on straight away; a team-reviewed phase on a pinned version refuses leaving before submit (`STAGE_SUBMIT_REQUIRED`) and while waiting for review (`STAGE_REVIEW_PENDING`) and moves on when staff accept; a manual last phase stays below 100 % (66 %) until closed, then 100 %. | API only (workflow set-up, submits, staff acceptance); the 66 % and 100 % screens rendered. | PASS |
| 5 | Workflow restore: publish version 1, edit and publish version 2, restore version 1 and publish it as version 3; version 3 matches version 1 exactly and version 2 is unchanged. | API only (`workflows.admin.restoreVersion`, publish); the **Versions** page and restore dialog were not clicked. | PASS |
| 6 | File hide/show and the customer's version on every customer path tried: list, team files, download ticket and download bytes, document status and versions, phase ZIP (a kept original gives the original's bytes only); a hidden phase archive is refused; staff **Files** tab 0 axe violations. | API (hide, show, `setCustomerVersion`, downloads); the staff **Files** tab opened for the axe check and screenshots. | PASS |
| 7 | **Add policies from files** with `.md`, `.txt`, `.docx` and `.pdf`: needs step-up; 50 files accepted, 51 refused (`BAD_REQUEST`); a failing batch creates nothing; 0 axe violations. | UI clicked: **Add policies from files**, file picker, preview, create. | PASS |
| 8 | Stamped copy and **Business time zone**: default UTC; change needs step-up; an invalid zone is refused; America/New_York saved; a winter stamp shows `EST (UTC-05:00)` and UTC; the copy is unchanged after a later zone change and a later name change. | Mixed: acceptance through the API; time zone written through the API (`platform.admin.settings.update`), the **Edit Business time zone** dialog not clicked; **Your accepted copy** opened by clicking. | PASS |
| 9 | Typed-signature upgrade: a name that differs from the profile is refused (`SIGNER_NAME_MISMATCH`); markup in the name is refused; a replay changes nothing; the customer sees copy 2 only, staff see copy 2 and the earlier copy 1. | API (name change, typed-signature upgrade, replay); copy views rendered. | PASS |
| 10 | `/terms` before and after a `terms-of-use` policy is published; 0 axe violations. | Page loaded in the browser before and after; the policy published through the API. | PASS |
| 11 | **Customer menu**: hidden items absent at 320, 768 and 1280 px; **My orders**, **Settings** and **Security** cannot be hidden (refused by the API) and stay shown; hidden pages still open by link and keep their server checks; 0 axe violations; keyboard Tab checked. | Setting written through the API (`platform.admin.settings.update`); the **Customer menu** switches on the Sign-in page tab were not clicked; the menu rendered at three widths and walked with the keyboard. | PASS |
| 12 | **Print or save as PDF** from the customer dialog (light and dark theme) and the staff dialog: 7-page PDFs, page 1 not clipped inside the 16 mm margin, policy formatting kept, the signature block with the copy fingerprint kept whole on the last page, no app chrome; `/terms` and the order page print unharmed by the page margin. | UI clicked: **Your accepted copy** → **Print or save as PDF** (customer, light and dark), **View evidence** → **View stamped copy** → **Print or save as PDF** (staff). | PASS |
| 13 | Audit: every increment 21 action recorded, each with a request id and trace id (and a correlation id on background events). | Database and API inspection. | PASS |

## Click-through pass

A second pass by observability maintainer operated the screens by real clicks in Chromium. Each result below is
recorded against the exact code it ran on. Results count for the merge only once they are re-run on the final head.

### On `3d314197` (no fixes applied)

| Item | What was clicked | Result |
| --- | --- | --- |
| 6 | Staff **Files** tab: **Hide from customer** / **Show to customer**, then **Show this version to the customer**; customer download checked by SHA-256 | Hide and show PASS (the customer got the exact bytes of version 1). The version choice PASS when the version was already visible. DEFECT A: on a **Staff only** row, **Show this version to the customer** was offered and failed with "Make this version visible to customers before showing it to them." |
| 11 | **Upload new version** with each choice, then customer download | PASS on a customer-visible file for **Keep original for customer** (exact version 1 bytes) and **Show updated version to customer** (exact version 4 bytes). DEFECT B: uploading version 3 on a **Staff only** version 2 with **Show updated version to customer** saved it as staff only and hid version 1 from the customer. |

Defects A and B were fixed afterwards (files server and client changes, reviewed); see the final-head table.

### On `3d314197` plus the first orders fix and the first client fix

| Item | What was clicked | Result |
| --- | --- | --- |
| 8 | Full customer journey at 1280 and 320 px, including the last-phase submit, 99 %, staff close, then 100 % | PASS |
| 9 | Two customer choices, "This completes your order." and the "When you're ready, choose one of the options below." wording | PASS |
| New | Team-reviewed phase: **Request changes**, phase locked with the note shown, **Reopen phase**, unlocked with the note shown, resubmit | Behaved as described |
| Staff | Staff console terminal status change shows the completing hint | Seen (that build said "This completes your order."; the final build says "This completes the order.") |
| Client | `/admin/policies` before step-up, "Restored from version 4", the **After the customer submits** relabel (that build said "Keep it editable"; the final build says "Don't lock the phase") | PASS |

Later fixes changed this area (an accept always stands; **Request changes** on unlocked and locked phases;
**Administrator reopen needed**), so items 8, 9 and the **Request changes** cases are re-run on the final head.

### On the full stack of fixes

`3d314197` plus all ten fix commits (three orders, three files and four client commits), applied to the QA copy and
rebuilt. All operated by real clicks, with synthetic users and data; screenshots kept outside the repository.
Code tree `dda6b015a01f114e4345415d8a44a99821cf1c9c` (QA copy commit `31fa8ba5`).

| Case | What was clicked | Result |
| --- | --- | --- |
| a | Unlocked team-reviewed phase: a staff member (not an administrator) chooses **Request changes**, the customer chooses **Continue order**, changes the phase and resubmits, staff accept, the order moves on | PASS |
| b | Locked team-reviewed phase: staff **Request changes**, the administrator-reopen wording and **Administrator reopen needed**, an administrator's **Reopen phase**, the customer resubmits, staff accept, the order moves on | PASS |
| c | Staff console completing status change: "This completes the order." on the page and in the dialog | PASS |
| d | Workflow editor: **After the customer submits** with **Don't lock the phase** / **Lock the phase** and the hint | PASS |
| e | **Upload new version** on a **Staff only** file: no version choice, the button reads **Upload new version as Staff only**, the customer does not see it | PASS |
| f | Word **Save as new version** on a **Staff only** document: no version choice, version 2 stays staff only and hidden from the customer | PASS |
| 6 | **Show this version to the customer** on a **Staff only** row: the confirm dialog, the customer downloads version 2, the audit has `file.visibility.changed` and `file.customer_version.changed` | PASS |
| 11 | File version sequences with each choice | PASS |
| 12b | Welcome wizard policy step, then **Your accepted copy** | PASS |
| 8 | Full customer journey at 1280 and 320 px to Closed, 100 %, no horizontal overflow | PASS |
| 9 | Automatic acceptance with one forward customer choice moves on by itself (33 %); with two customer choices, "When you're ready, choose one of the options below.", both typed labels, and "This completes your order." on the page and in the dialog; the non-completing choice moves on (66 %) | PASS |
| g | A refused automatic move: a two-status team-reviewed phase with a customer acknowledgement on its second status (set up in the editor). The customer submits, a staff member accepts: the accept stands, the status stays, the audit has `moved_by: "none"`, `move_refused: "REQUIREMENTS_UNMET"` and `customer_decides: true`. The customer's **Continue to synthesis** before acknowledging is refused ("Some items are still needed before this order can move on."); after the acknowledgement it moves on (33 %) | PASS for the server; the acknowledgement had to be made through the API (defect below) |

Defect found in case g: on a format 3 order whose customer has to choose (`waitingOn: "status_action"`), the order page
offered no control to accept an acknowledgement that belongs to a status, so the customer could not complete it by
clicking. Found on the QA copy at `31fa8ba5`. Fixed by a client commit (the choice screen lists what is still needed)
and a server test; re-run below.

### Case g re-run with the fix (all twelve fix commits)

Code tree `3f3a923e1d47ceb26c3cd63a49dafb2104b268a4` (`3d314197` plus the twelve fix commits), the same tree as
delivery maintainer's own application of the twelve patches. Operated entirely by clicks, with no API calls.

| Case | What was clicked | Result |
| --- | --- | --- |
| g | The customer submits, a staff member accepts: the accept stands, the status stays, the audit has `moved_by: "none"`, `move_refused: "REQUIREMENTS_UNMET"`, `customer_decides: true`. The customer sees the acknowledgement (**Read and accept**, 0 of 1 done) above **Continue to synthesis**; choosing it first is refused ("Some items are still needed before this order can move on."); **Read and accept** → "I have read and accept this text" → **Accept**, then **Continue to synthesis** → confirm moves the order on (33 %) | PASS |
| g2 | Two customer choices plus an unmet acknowledgement (a second customer change to Closed, **Close order now**, added in the workflow editor): **Complete these items before continuing** (0 of 1 done, **Read and accept**) shows above both choices, with "This completes your order." under **Close order now**; **Continue to synthesis** first is refused with the same message; after **Read and accept** → **Accept**, **Continue to synthesis** moves the order on (33 %) | PASS |

### Further checks on the twelve and thirteen fix commits

Recorded against the tree each ran on. They do not count for the merge until re-run on the final head (below).

| Tree | Case | What was clicked | Result |
| --- | --- | --- | --- |
| `3f3a923e` (twelve fixes) | 1 | A company member who is not the order's owner (viewer role) opens an order waiting for the customer's choice with an unmet acknowledgement: no accept, choice or upload controls, and the wording says the owner has to act | PASS |
| `3f3a923e` (twelve fixes) | 3 | The same order at 320 px: no horizontal overflow, every button reachable, and Tab reaches **Read and accept** before the choice buttons | PASS |
| `3f3a923e` (twelve fixes) | 2 | An older-format order (format 2, no phases) at a customer-decision status: the customer saw "We are working on this phase" and no choices (defect below). A format 3 order showed **Complete these items before continuing** once above **Approve** / **Request changes** | Defect found |
| `591960a2` (thirteen fixes) | 2 | Re-run: the format 2 order shows its requirement once; the format 3 order shows **Complete these items before continuing** (0 of 1 done) directly above **Approve** / **Request changes**. The format 2 order still offered no choices | PASS for duplicate rendering; defect still open |

Defect found in case 2: on an older-format order (formats 1 and 2, workflows without phases) at a status where the
customer has to decide, the workspace reported nobody as waiting and the customer had no choices. It was present before
this increment (the same probe test fails at `a853de0f` and `3d314197`) and real installations can reach it: the shipped
default workflow before phases, versions pinned before increment 07, and an administrator's **Import** of a format 1 or
2 export followed by publishing. The QA copy reached it both by database seeding and through **Import**. Fixed in this
increment by `86418850` (server) and `76405340` (client: no disabled step footer under the choices); the clicked re-check
through **Import** is recorded with the final head.

### On `76405340` (superseded by the case 8 fix)

Code head `76405340`, tree `acbdbf7c31047716cc4d73487b89c62f95ca52db` (sixteen fix commits), rebuilt on the QA copy
with the same tree. Not the final head: these results do not count for the merge. Each row says how it was driven; screenshots are kept outside the repository under the names
given.

| Case | What was checked | How it was driven | Screenshot | Result |
| --- | --- | --- | --- | --- |
| 2a | An older-format (format 2) workflow brought in with **Import** on `/admin/workflows` and published (no database seeding); an order on it at a customer-decision status shows **Approve** and **Request changes**, its requirement once (**Read and accept**), no disabled step footer and no team wording; after accepting, **Approve** moves it to the next status | Clicked | `final-acbd-1a-fmt2-imported-decision.png`, `final-acbd-1a-fmt2-imported-approved.png` | PASS |
| 2b | The same on the database-seeded format 2 order | Clicked | `final-acbd-1b-fmt2-seeded-decision.png`, `final-acbd-1b-fmt2-seeded-approved.png` | PASS |
| 1 | A company member who is not the owner (viewer role) on a format 2 order: no **Approve**, **Request changes** or **Read and accept** | Clicked | `final-acbd-2-fmt2-viewer-readonly.png` | PASS |
| 2c | A format 2 order at a team status: team wording, no choices | Clicked | `final-acbd-3-fmt2-team-status.png` | PASS |
| 3 | The format 2 decision screen at 320 px: no horizontal overflow | Clicked | `final-acbd-5-fmt2-decision-320px.png` | PASS |
| smoke | Format 3 order, first phase from start to submit, at 1280 and 320 px, no overflow | Clicked | `final-acbd-4-fmt3-smoke-1280px.png`, `final-acbd-4-fmt3-smoke-320px.png`, `final-acbd-4-fmt3-smoke-after.png` | PASS |
| M | **Messages** hidden by default on an installation that never saved the customer menu: not in the sidebar, the 320 px phone bar or the 320 px drawer; **Open messages** on the dashboard opens `/messages`; a message notification opens the order; the **Customer menu** switch starts off, switching it on and saving shows **Messages**, switching it off and saving hides it again | Clicked | `final-acbd-msg-1-fresh-desktop.png` to `final-acbd-msg-6-disabled-again-desktop.png` | PASS |

Defect found when case 8 was re-clicked on `acbdbf7c`: a phase that locks when the customer submits, whose next status
inside the same phase carries a customer requirement (here an acknowledgement). After **Submit phase 1** the phase was
submitted and waiting for the team; the customer saw "Nothing is needed from you right now" with no way to accept the
requirement, and a staff member's status change was refused because the requirement was not met. Neither side could
move the order on. The same dead end exists on `main` at `a853de0f` (a probe test by assurance maintainer), so it was
not introduced by this increment. Fixed here for customer acknowledgements: the phase workspace now reports how many
acknowledgements the customer can accept (`customerAcknowledgementsPending`), and the customer sees **Read and accept**
on a submitted or locked phase (`4302201d` server, `435aadbd` client). A customer upload or document requirement on such a status is still not shown
to the customer (known limit; on phased orders staff use **Accept submission** on the current phase, after which the
customer is shown the item; **Waive** exists only on orders without phases).

### On the final head

Code head `435aadbd`, tree `baecb62df426ecddec9d4d0a315b8fa12ae04a7e` (eighteen commits after `3d314197`), rebuilt on the QA
copy with the same tree. These are the results that count for the merge. Each row says how it was driven; screenshots
are kept outside the repository under the names given. Engineer-reported (observability maintainer).

| Case | What was checked | How it was driven | Screenshot | Result |
| --- | --- | --- | --- | --- |
| A1 | Case 8 fix: a staff status change before the customer accepts the pending acknowledgement is refused (400) | Clicked | `final-baec-A1-staff-refused-before.png` | PASS |
| A2 | Locked phase waiting for review: the customer sees **Complete these items before continuing** with **Read and accept** and no choice buttons; at 320 px no horizontal overflow | Clicked | `final-baec-A2-zeus-locked-pending.png`, `final-baec-A2-zeus-locked-pending-320.png` | PASS |
| A3 | A company member who is not the owner (viewer role) sees no **Read and accept** and no choices | Clicked | `final-baec-A3-hera-viewer.png` | PASS |
| A4, E | After the customer accepts: the plain waiting screen with no requirements block; a staff status change then succeeds (200) | Clicked | `final-baec-A4-E-zeus-after-accept.png`, `final-baec-A4-admin-moved.png` | PASS |
| A5, E | The same on a phase set to **Don't lock the phase** | Clicked | `final-baec-A5-unlocked-pending.png`, `final-baec-A5-unlocked-after-accept.png` | PASS |
| 8 | No **Finish order**; full customer journey to Closed (100 %) | Clicked | `final-baec-B89-zeus-closed.png` | PASS |
| 9 | Automatic acceptance with one forward choice moves on by itself (33 %); two customer choices with the completing warning in the dialog; a phase the team accepts waits for the team | Clicked | `final-baec-B89-p1-auto-moved.png`, `final-baec-B89-p2-two-choices.png`, `final-baec-B89-terminal-dialog.png`, `final-baec-B89-p3-manual-waiting.png`, `final-baec-B89-admin-manual-accept.png` | PASS |
| a | Unlocked phase: **Request changes** reopens it for the customer, who resubmits; staff accept | Clicked | `final-baec-Ba-staff-after-rc.png`, `final-baec-Ba-zeus-reopened.png`, `final-baec-Ba-staff-accepted.png` | PASS |
| b | Locked phase: **Request changes** shows **Administrator reopen needed**; an administrator reopens it, the customer resubmits, staff accept | Clicked | `final-baec-Bb-staff-after-rc.png`, `final-baec-Bb-admin-orders-list.png`, `final-baec-Bb-zeus-waiting-reopen.png`, `final-baec-Bb-zeus-after-reopen.png`, `final-baec-Bb-staff-accepted.png` | PASS |
| e, f | **Staff only** file replaced and **Staff only** Word document edited: no version choice, the new version stays hidden from the customer | Clicked; the refused direct download (403) checked through the API (`files.issueDownloadTicket`) | `final-baec-Bf-staff-only-replace.png`, `final-baec-Bf-edit-staff-only-docx.png`, `final-baec-Be-hidden-from-customer.png` | PASS |
| 6 | **Show this version to the customer** on a **Staff only** row | Clicked | `final-baec-B6-show-this-version.png` | PASS |
| 11 | **Keep original for customer** versus **Show updated version to customer**; the customer then sees version 2 | Clicked | `final-baec-B11-keep-original.png`, `final-baec-B11-show-updated.png`, `final-baec-B11-zeus-v2.png` | PASS |
| C | Older-format (format 2) workflow brought in with **Import** and published; the viewer sees no buttons; the customer sees **Approve** and **Request changes**, the requirement once, no disabled step footer, no overflow at 320 px; a team status shows no choices; **Approve** moves the order on | Clicked | `final-baec-C1-admin-import.png`, `final-baec-C2-hera-viewer.png`, `final-baec-C3-fmt2-choices.png`, `final-baec-C3-fmt2-320.png`, `final-baec-C4-team-status.png`, `final-baec-C5-after-approve.png` | PASS |
| D | **Messages** hidden by default: not in the sidebar, the 320 px phone bar or drawer; **Open messages** on the dashboard opens `/messages`; a message notification opens the order; the **Customer menu** switch shows and hides it again | Clicked | `final-baec-D1-sidebar-hidden.png`, `final-baec-D3-320-drawer-hidden.png`, `final-baec-D2-dashboard-tile.png`, `final-baec-D4-bell-open.png`, `final-baec-D5-toggle-on.png`, `final-baec-D5-toggle-off.png` | PASS |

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
- In the first run, most screens were rendered but not operated (see "How it was driven"); the click-through pass
  covers the operated paths listed above.
