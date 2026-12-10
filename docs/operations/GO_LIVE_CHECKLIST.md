# ReadyPackets go-live worksheet

This is an **unexecuted plan** for your server, not a record of a passed release. Use the actual portal and Stripe endpoint for delivery proof; use an isolated copy for backup restoration, fault simulations and upgrade rehearsals. Do not disable live webhooks to test recovery.

## Before you start

- **People and equipment:** Two synthetic customer accounts, one staff account, two separate admin accounts, an approved test mailbox, an enrolled authenticator, a laptop and phone, and a screen reader available on one device. Use separate browser profiles for roles. Ask your server operator to help with receipts, DNS/TLS, headers, jobs, backup and restore evidence.
- **Test data:** Use Zeus Greene (preferred name `Z`) and a second synthetic customer. Use `Ice Queen`, synthetic packet numbers 1, 2 and 4, a harmless sample PDF, and a short recording with no personal content. The reference example assumes the synthetic customer key ends in `JJG5`; if the server assigns another key, substitute its final four characters.
- **Payments:** Have Stripe test-mode API credentials and the endpoint’s own signing secret available securely. Use the [Stripe-documented test card](https://docs.stripe.com/testing#cards) `4242 4242 4242 4242` in test mode only, any future expiry and any three-digit CVC. Keep live Stripe credentials separate. A live charge and refund require written owner approval and an authorized operator-controlled payment method; do not use test cards in live mode.
- **Time:** Set aside about 30–60 minutes for smoke checks and 1–2 working days for the full worksheet and operator drills. Provider delivery, settlement and the missing-webhook grace period may add waiting time. These are planning allowances, not measured runtimes.
- **Run record:** Candidate SHA/tag: ____ | Environment alias: ____ | Run ID: ____ | UTC window: ____ | Owner: ____
- **Evidence:** Mark exactly one of Pass or Fail after observing the expected result. Leave both unchecked if unrun or blocked and record `Blocked: <why>` in Evidence. For out-of-scope features record `Excluded: <owner decision/evidence ID>` and verify they are disabled. Use access-controlled, redacted evidence IDs; never paste credentials, sign-in/verification codes, card data, personal details, private endpoints or signed URLs. Record tester role/alias and UTC date in each row.

Paths beginning with `/` go after your portal hostname. `:id` means open the synthetic record by clicking it, not by typing that literal text. An **Operator** row has no portal button; use the linked runbook and request the stated output.

## Smoke test after every upgrade

Run these 15 checks, marking the results in the main worksheet below. For Stripe, run the checks against the actual mode in scope; retain separate test and live evidence on first launch or after payment configuration changes. If cards are not offered, record that exclusion and check the invoice-only path.

| # | Worksheet row | Quick check |
| --- | --- | --- |
| 1 | SRV-01 | Web process responds. |
| 2 | SRV-02 | Portal is ready. |
| 3 | SRV-03 | Certificate is trusted. |
| 4 | SRV-05 | Worker finishes a job. |
| 5 | ACC-01 | Local admin sign-in reaches MFA. |
| 6 | ACC-02 | MFA opens the portal. |
| 7 | REG-01 | Registration has the three name fields. |
| 8 | CAT-02 | A selected tier expands. |
| 9 | ORD-04 | Historical order opens by its existing reference. |
| 10 | BIL-05 | Checkout offers saved billing. |
| 11 | PAY-08 or PAY-28 | Stripe Checkout event delivery is 2xx. |
| 12 | PAY-09 or PAY-29 | Return says Payment received. |
| 13 | PAY-10 or PAY-30 | Matching invoice is Paid. |
| 14 | WIZ-01 | Purchased order opens the wizard. |
| 15 | AUD-01 | Audit Center records the synthetic action. |

## Server and TLS

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| SRV-01 | Blocker | Open `/healthz` in the browser. | HTTP 200. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| SRV-02 | Blocker | Open `/readyz` on the public HTTPS portal. | HTTP 200. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| SRV-03 | Blocker | Open the portal on HTTPS. Inspect the site certificate. | Canonical host matches the trusted, unexpired certificate. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| SRV-04 | Blocker | Enter the portal address with `http://`. | Redirects to the canonical HTTPS site. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| SRV-05 | Blocker | Generate a synthetic verification email; ask the operator to inspect its background job. | Worker records completion. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| SRV-06 | Important | Operator: follow [Install checks](INSTALL.md#go-live-checklist) for certificate renewal. | Renewal dry run succeeds. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| SRV-07 | Blocker | Operator: check internet-facing listeners against the [install guide](INSTALL.md). | DB and application listeners are not directly reachable. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| SRV-08 | Blocker | Operator: inspect the edge TLS profile. | TLS 1.2 and 1.3 allowed; older versions rejected. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Accounts and MFA

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| ACC-01 | Blocker | `/sign-in` → **Sign in** with synthetic admin password. | Second-factor screen opens; console not yet accessible. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| ACC-02 | Blocker | On the MFA screen enter the current **6-digit code** → **Verify**. | Admin console opens. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| ACC-03 | Blocker | Start a new sign-in and enter a known incorrect second factor. | Console stays locked. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| ACC-04 | Blocker | Sign in with one unused **Recovery code**. Repeat ACC-01 and reuse it → **Verify**. | Used code is refused. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| ACC-05 | Important | `/admin/staff` → locate the backup administrator. Sign in separately as that admin. | Second admin can reach the console with their own MFA. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| ACC-06 | Blocker | Trigger fresh MFA on an approved test admin change, then dismiss the dialog. | Setting does not change. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| ACC-07 | Optional-if-enabled | `/sign-in` → use the configured SSO provider displayed for your organization. | Synthetic user signs in with expected mapped identity. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Sign-in verification (e-mail codes)

<!-- delivery_builder (increment 17): rows written from assurance/admin.ts, assurance/factors.ts, assurance/emailCodes.ts, identity mfaDefault, jobs/mail.ts readiness, mailTemplates lock and the client labels on feat/increment-17-email-mfa. Use only synthetic accounts and your own test mailbox; never paste a real code into Evidence. -->

Run these after the upgrade, on your own server, with synthetic accounts. The "Verification state" line says what was
tried before release (engineer-reported, with a local mail sink, not the owner's mail route). Every row is **not
verified** on the owner's server until you mark it. Do not write any code you received into the Evidence column.

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| MFA-01 | Blocker | Right after the upgrade, sign in as a synthetic customer and a synthetic staff member who used an authenticator app before it. | Both are asked for their authenticator code as before; nobody was signed out by the upgrade; **Verification method** shows **Authenticator app (QR code)**. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: engineer-reported pass in live QA at `69a791c7`, scenario a (local mail sink, Chromium); not verified on the owner's server with a real mail route, real inbox arrival or real devices |
| MFA-02 | Blocker | Put mail in capture mode (or leave no sender), then open a synthetic customer → **Credentials** → **Verification method** → **Change** → **E-mail code**. | The change is refused because security mail is not ready; nothing changes. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: passed in live QA at `69a791c7` with the route disabled and with capture mode on (refused in API and UI, method and session untouched, audit row `admin.credentials.denied` reason `MAIL_NOT_READY`), reported by observability_builder (not independently verified); not verified on the owner's server. Caution: the default for new customers can still be set to e-mail codes while mail is not ready (contract R14) |
| MFA-03 | Blocker | With a real mail route ready, send yourself a synthetic test message, then set synthetic customer Zeus Greene (`zeus.greene@example.test` or your own test mailbox) to **E-mail code**. | The dialog warns that the app, passkeys and recovery codes are removed and the user is signed out everywhere. After confirming, Zeus's open sessions end and an in-app notice appears. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: engineer-reported pass in live QA at `69a791c7`, scenario b (local mail sink, Chromium); not verified on the owner's server with a real mail route, real inbox arrival or real devices |
| MFA-04 | Blocker | Sign in as that customer → **Send code**; check the mailbox. | "Your ReadyPackets sign-in code" arrives with a 6-digit code; entering it signs you in. Note how long the message took to arrive. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: engineer-reported pass in live QA at `69a791c7`, scenario b (local mail sink, Chromium); not verified on the owner's server with a real mail route, real inbox arrival or real devices |
| MFA-05 | Blocker | Enter a wrong code, then the right one; then try the used code again after signing out. | The wrong code shows "That code didn't work or has expired…"; the right code works once; the used code is refused. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: engineer-reported pass in live QA at `69a791c7`, scenario c (local mail sink, Chromium); not verified on the owner's server with a real mail route, real inbox arrival or real devices |
| MFA-06 | Important | Choose **Send code** twice in a row; wait for the countdown; choose **Send a new code**, then enter the first code. | The button waits about 60 seconds; only the newest code works. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: engineer-reported pass in live QA at `69a791c7`, scenario c (local mail sink, Chromium); not verified on the owner's server with a real mail route, real inbox arrival or real devices |
| MFA-07 | Important | Wait more than 10 minutes after receiving a code, then enter it. | The code is refused with the same message. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: engineer-reported pass in live QA at `69a791c7`, scenario c (local mail sink, Chromium); not verified on the owner's server with a real mail route, real inbox arrival or real devices |
| MFA-08 | Blocker | Try to set a synthetic **administrator** and a synthetic single-sign-on account to **E-mail code** or **Authenticator app or e-mail code**. | Both are refused; administrators and single-sign-on accounts keep the app or passkey. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: engineer-reported pass in live QA at `69a791c7`, scenario f; single-sign-on refusal covered only by tests (no live identity provider) (local mail sink, Chromium); not verified on the owner's server with a real mail route, real inbox arrival or real devices |
| MFA-09 | Blocker | Set a synthetic staff member to **E-mail code**, sign in once with a code, then set them back to **Authenticator app (QR code)** and try to make them an administrator. | Promotion is refused: an account that has ever been set to e-mail codes (E-mail code, or Authenticator app or e-mail code) can never be made an administrator, even if no code was ever used. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: engineer-reported pass in live QA at `69a791c7`, scenario g (local mail sink, Chromium); not verified on the owner's server with a real mail route, real inbox arrival or real devices |
| MFA-10 | Important | Set a synthetic customer who has an app to **Authenticator app or e-mail code**; sign in once with the app and once with an e-mail code. | Nothing was removed; both ways work. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: engineer-reported pass in live QA at `69a791c7`, scenario d (local mail sink, Chromium); not verified on the owner's server with a real mail route, real inbox arrival or real devices |
| MFA-11 | Important | **Settings** → **Sign-in verification** → **Default for new customers** → **E-mail code** → **Save default** (step-up); create a new synthetic customer and open an existing one. | The new customer starts with **E-mail code**; the existing customer is unchanged. Set the default back afterwards if you do not want it. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: engineer-reported pass in live QA at `69a791c7`, scenario h (local mail sink, Chromium); not verified on the owner's server with a real mail route, real inbox arrival or real devices |
| MFA-12 | Important | **Template Centre** → find `auth.mfa_email_code`. | It is shown as locked; it cannot be customised, previewed, test-sent or chosen in an automation. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: engineer-reported pass in live QA at `69a791c7`, scenario k (local mail sink, Chromium); not verified on the owner's server with a real mail route, real inbox arrival or real devices |
| MFA-13 | Blocker | Audit centre → filter on `auth.email_code` and `admin.user.mfa_method_changed`; ask the operator to search the application logs for one of the codes you used. | Events for each send, check and change are present; no 6-digit code appears in any audit row, log line or SIEM message. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: logs, audit, job and mail tables engineer-reported clean in live QA at `69a791c7`, scenario j; SIEM messages not tried against a live receiver; not verified on the owner's server |
| MFA-14 | Important | Stop the mail route (or switch to capture mode) and sign in as an **E-mail code** customer; then as a customer on **Authenticator app or e-mail code**. | The first sees that codes cannot be sent right now and cannot finish; the second can still use the app. Restore mail afterwards. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: engineer-reported pass in live QA at `69a791c7`, scenario i (local mail sink, Chromium); not verified on the owner's server with a real mail route, real inbox arrival or real devices |

## Order flow and phase files

<!-- delivery_builder (increment 18): rows checked against the code at 438cd069. -->

Run these after the upgrade, on your own server, with synthetic customers and files only. Every row is **not verified**
on the owner's server until you mark it.

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| OFL-01 | Important | `/sign-in`, signed out, at 320 px and 1280 px, light and dark. | "New to ReadyPackets?" is clearly readable; **Create an account** is a full-width outlined button that opens `/register`; **Sign in** is the only solid button; nothing scrolls sideways. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: not verified |
| OFL-02 | Blocker | As synthetic customer Zeus Greene (`RPCUS-ZEUGREE-A1B2C3D4`), open a phase that asks for documents, audio and an acknowledgement. | Steps run Questions, Upload documents, Record or upload audio, then **Review and accept** last. Instructions and files from our team are at the top of the phase. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: not verified |
| OFL-03 | Blocker | Upload a synthetic document and a synthetic recording, then choose **Remove** on each (documents step, audio step, last step, order **Files** tab). | "Remove this file?" dialog; **Remove file** removes it, the list and counts refresh and "File removed" is announced; **Keep file** leaves it. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: not verified |
| OFL-04 | Blocker | Look for **Remove** on a file from our team, on a file in a phase already submitted, as a synthetic **Viewer** of a shared order, and on an order bound to a format 1 or 2 workflow. | No **Remove** button is offered in any of these cases; the phase cannot be changed. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: not verified |
| OFL-05 | Blocker | Have staff choose **changes requested** on a submitted synthetic phase; as the customer, look at the files from the first submission. | No **Remove** on them; the hint "Files from an earlier submission can only be removed by our team." New uploads can be removed. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: not verified |
| OFL-06 | Important | With SharePoint sync on, remove a file that was already copied; open the order's **SharePoint sync** tab, and the order's **Files** tab in the console with **Include trash** ticked. | The copy in SharePoint is still there; the sync tab lists it under **Removed by customer** as "Removed by customer after copy"; the Files tab shows the badge **Removed by customer** and the file can be restored. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: not verified |
| OFL-07 | Blocker | On a phase followed by another phase, open the final step; then on the last phase. | The button reads **Continue to the next phase** (or **Submit phase N** with "Phase N+1 opens after our team has reviewed this phase."); **Finish order** appears only on the last phase. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: not verified |
| OFL-08 | Important | Open an order waiting on **Your decision is needed**. | The notice lists the files for the phase and a link **See all files for this order**, which opens **Order details → Files** with the current phase first. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: not verified |
| OFL-09 | Important | In the workflow designer set **Message when the customer's decision is needed** on a phase, publish a new version, create a synthetic order on it. | The notice shows the message as plain text; orders on the older version keep the default text. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: not verified |
| OFL-10 | Blocker | Create a new synthetic order with SharePoint or OneDrive sync on; upload a file in each phase. | One tree `customers/<customer ID>/orders/<order reference>`; no folder has a person's name; no empty second tree; files land in their phase folder. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: not verified |
| OFL-11 | Important | **Integrations → Order folders → Customer-ID order folders → Use customer-ID folders for existing orders** (administrator with `storage.manage`, fresh verification), on synthetic orders created before the upgrade. | The dialog says files already copied stay where they are and nothing is moved or deleted; the counts move from earlier folders to customer-ID folders; a later copy of an existing order goes to `customers/<customer ID>/orders/<order reference>`; **View earlier folder paths** lists the earlier folders 50 at a time and is cleared on close; nothing in SharePoint was moved, renamed or deleted. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: not verified |
| OFL-12 | Important | On one synthetic order, upload and remove 50 small synthetic files, then try a 51st. | The dialog says "You have removed the maximum number of files on this order. Please contact us if you need to remove more."; after staff restore one file and the customer removes it again, the count does not go up twice. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: not verified |
| OFL-13 | Important | Export a workflow whose phase has a decision message, and one without. | The first package has format version 5, the second keeps its earlier version; both import back on this server. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___<br>Verification state: not verified |

## Registration and names

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| REG-01 | Blocker | Open `/register`. | **First name**, **Last name**, and **Preferred name (optional)** inputs appear. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| REG-02 | Blocker | `/register` → leave **First name** blank; fill other required inputs → **Create account**. | **Enter your first name.** | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| REG-03 | Blocker | `/register` → leave **Last name** blank; fill other required inputs → **Create account**. | **Enter your last name.** | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| REG-04 | Important | `/register` → paste 51 `A` characters into each name input. | Each caps input at 50 UTF-16 code units (50 `A`s). | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| REG-05 | Blocker | `/register` → `Zeus`, `Greene`, `Z` → **Create account**; verify and sign in. | Customer greeting uses `Z`. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| REG-06 | Important | Register the second synthetic customer with Preferred name empty; verify and sign in. | Greeting falls back to First name. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| REG-07 | Important | `/account` → open a synthetic pre-upgrade profile and save its displayed name parts. | Derived parts persist after reload. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Customer IDs

<!-- platform_engineer (increment 16): Labels from 9349c52 and 675c2c8; rules from 7f0c9f9 and e708de4; storage rows from d3c587f and d9180f8 (earlier df0cfa4, e5521b0) and cb38491; permanent deletion from trash/service.ts, orders/trash.ts and acceptanceLogService.ts. -->

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| CID-01 | Blocker | Right after the upgrade, open `/admin/customers` and a synthetic customer created before it. | The customer keeps the same ID as before the upgrade; nothing was converted. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| CID-02 | Blocker | `/admin/customers` → create the synthetic customer Zeus Greene and leave **Customer ID** blank. | The callout shows "Customer ID RPCUS-ZEUGREE-…" with 8 more letters or digits (22 characters in all, for example `RPCUS-ZEUGREE-A1B2C3D4`). | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| CID-03 | Important | Create synthetic customers `Li Wu` and `José Smithsonville`, Customer ID blank. | IDs start `RPCUS-LIXWUXX-` and `RPCUS-JOSSMIT-`. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| CID-04 | Important | Create a synthetic customer and type your own **Customer ID**, for example `ZEUS-TEST-01`. | The typed ID is kept as entered. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| CID-05 | Blocker | Change the name of the customer from `CID-02`, then reload its page. | The customer ID is unchanged. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| CID-06 | Blocker | Open a synthetic customer with an earlier-format ID → **Change customer ID** → **Generate from name** (verify) → **Change customer ID**. | The new ID has the standard shape built from the current name; **Customer ID changed** appears; **Customer ID history** lists the old ID; the old ID still finds the customer in search. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| CID-07 | Blocker | `/admin/customers` → **Convert all to standard IDs**: check the counts, type `CONVERT`, choose **Convert N customers** and verify. Run it a second time. | The first run ends with **All done**. Customers already in the standard format and erased accounts are unchanged. The audit log shows `admin.customer.reference_changed` with `FORMAT_STANDARDISED` and one `admin.customer.references_standardised` summary. The second run shows **Every customer already uses the standard format**. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| CID-08 | Important | As an administrator without the right to change customer IDs, open `/admin/customers`. | **Convert all to standard IDs** is not shown, and the customer page offers no **Change customer ID**. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| CID-09 | Blocker | With SharePoint or OneDrive connected, take a synthetic customer with an existing order (for example `RP-000123`) and a folder for it. Change the customer's ID (**Change customer ID** → **Generate from name**, or **Convert all**). Then upload a file to that old order and use **Copy now** on it. | The file lands in the order's existing folder, named with the old customer ID. No folder is renamed or moved, and no new folder with the new ID is created for that order. The order number is unchanged. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| CID-10 | Blocker | After CID-09, place a new order for the same customer and upload a file. | The new order's folder uses the new customer ID, and its order number uses the last 4 characters of the new ID. When the old order is next synced to the SharePoint list, its `RpCustomerRef` column shows the new ID. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| CID-11 | Important | Permanently delete a synthetic customer who accepted a policy and has an issued invoice (move the customer to Trash, then delete permanently). | The customer and their orders are no longer listed in **Trash** or **Orders**. **Policy acceptances** shows "Deleted account" and "No customer ID" for that customer. The issued invoice still shows the customer ID it was issued with. Folders already in SharePoint keep their names. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Catalogue and ordering

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| CAT-01 | Blocker | `/orders/new` → compare one approved packet and tier price against the launch price sheet. | Correct tier price for the launch currency. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| CAT-02 | Blocker | `/orders/new` → select a different tier for packet 1. | Its outcome/deliverables expand; the previous tier collapses. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| CAT-03 | Important | `/orders/new` → click **[tier]: outcome and deliverables** twice. | Details can be closed and reopened manually. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| CAT-04 | Important | `/orders/new` → choose **Not included** for packet 1. | No tier details stay expanded for that packet. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| CAT-05 | Blocker | Add a qualifying bundle in `/orders/new` and compare `/cart` and `/cart/checkout`. | The same approved bundle total appears in both. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Order numbers

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| ORD-01 | Blocker | Place the first `Ice Queen` order on an unused stem; open it from `/orders`. | Default reference `RP-JJG5-ZEUGRE-ICEQUE-001` with matching fixture key. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| ORD-02 | Important | Order a project named `Élan` using synthetic name `Li Á`. | Reference name/project parts are `LIXAXX` and `ELANXX`. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| ORD-03 | Blocker | Use two authorized sessions to create orders on the same synthetic stem with distinct permitted contents. | The two references have different sequence numbers. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| ORD-04 | Blocker | `/orders` → open a synthetic historical order. | Its original `RP-YYYY-NNNNNN` reference is unchanged. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| ORD-05 | Important | `/admin/search` → search for the new-format reference. | Search finds the matching synthetic order. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| ORD-06 | Important | Review the [administrator order-number privacy guidance](../guides/ADMIN_GUIDE.md#order-numbers-increment-08) against your notice and authorized destinations. | The notice explains that references reveal name and project fragments. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Add-on orders

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| ADD-01 | Blocker | `/orders` → open the first `Ice Queen` order → **Add packets to this project**. | `/orders/new?addTo=…` opens **Add packets to Ice Queen**. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| ADD-02 | Blocker | In that picker try choosing a different tier of packet 1. | **Already in this project**; packet 1 cannot be selected. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| ADD-03 | Important | Select packets 2 and 4; go from `/cart` to `/cart/checkout`. | **Adding to project Ice Queen** followed by the root reference in parentheses. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| ADD-04 | Blocker | Finish the addition; open it from `/orders`. | A distinct reference shares the root stem and uses the next unused suffix. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| ADD-05 | Blocker | Compare the root and addition invoice links. | The addition has its own invoice. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| ADD-06 | Blocker | In customer B’s session, open customer A’s synthetic add-on URL. | No project details exposed and no addition can be placed. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| ADD-07 | Important | `/admin/orders` → open the root → **Orders in this project** → click the addition reference. | The addition opens, not the root. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Billing

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| BIL-01 | Blocker | `/register` → fill required account inputs.<br>Leave **Billing information (optional — you can add it later)** closed.<br>Click **Create account**. | **Check your email** appears without entering billing. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| BIL-02 | Blocker | `/register` → open **Billing information (optional — you can add it later)**.<br>Enter only **City or locality** `Testville` in billing.<br>With required account inputs complete, click **Create account**. | **Billing name** shows **Enter the billing contact name.** | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| BIL-03 | Important | `/register` → use an existing synthetic mailbox and different billing values. | Existing account’s billing profile is unchanged. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| BIL-04 | Blocker | `/account/billing` → **Billing name** `Zeus Greene`; **Billing email** = test mailbox.<br>**Address line 1** `100 Test Street`; **City or locality** `Testville`; **Postal code** `12345`; **Country code** `US`.<br>Click **Save billing information**; reload. | **Saved billing summary** shows the new address. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| BIL-05 | Blocker | Sign in as a customer with saved billing and open `/cart/checkout`. | **Use my saved billing information** is selected by default. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| BIL-06 | Blocker | `/cart/checkout` → **Enter different billing information**.<br>Use BIL-04 details with `200 Test Street`; leave **Save as my billing information** unchecked.<br>Place the order and open its invoice. | Invoice **Bill to** uses `200 Test Street`; saved profile still uses `100 Test Street`. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| BIL-07 | Important | As a customer without saved billing, open `/cart/checkout`. | **Save as my billing information** is initially checked. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| BIL-08 | Important | `/account/billing` → **Clear billing information**.<br>In **Clear saved billing information?**, click **Clear billing information**. | **No saved billing information**. This clears billing only. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Stripe test mode and live mode

Start with **test mode** in isolation. The portal’s **Send self-test webhook** does not prove that Stripe can reach your endpoint. In Stripe Dashboard/Workbench, open the endpoint in the correct mode and inspect **Event deliveries** for the actual payment and refund. Record mode, event type, redacted event reference, time, and HTTP status. Keep **live mode** out of scope only by explicit owner decision with card checkout disabled. If live cards are in scope all live Blockers apply.

### Stripe test mode

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| PAY-01 | Blocker | `/admin/payments/setup` → **Webhook endpoint & required events**; compare URL with Stripe test endpoint. | Exact portal HTTPS endpoint, in Stripe test mode. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-02 | Blocker | Stripe test endpoint → verify the endpoint’s **Signing secret** was entered in portal **Primary Stripe webhook signing secret**. | Secret belongs to this precise endpoint in test mode. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-03 | Blocker | `/admin/payments/setup` → **Test Stripe API** with the test credential. | API readiness check passes. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-04 | Blocker | `/admin/payments/setup` → **Verify Checkout session creation**. | Session verification passes for the current test key. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-05 | Blocker | `/admin/payments/setup` → **Send self-test webhook**. | Portal local signature check passes. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-06 | Blocker | `/admin/payments/setup` → **Activate Stripe Checkout** in test mode. | Portal marks card checkout active in test mode. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-07 | Blocker | `/cart/checkout` → **Place order and continue to payment**.<br>On Stripe, pay with the documented test card. | Stripe completes the test Checkout session. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-08 | Blocker | Stripe Dashboard test endpoint → **Event deliveries** → open the actual Checkout event. | Delivery to this endpoint is HTTP **2xx**. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-09 | Blocker | Follow Stripe’s return to `/checkout/return`. | **Payment received**. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-10 | Blocker | `/invoices` → open the invoice for that order. | Invoice status is **Paid**. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-11 | Blocker | `/checkout/return` → **View receipt**. | Receipt opens for the matching invoice and amount. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-12 | Blocker | `/checkout/return` → **Continue to your order**. | The wizard opens with the payment gate cleared. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-13 | Blocker | Operator, isolated test mode only: disable the Stripe endpoint; pay a fresh order and return. | Lookup books the matching payment without a webhook. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-14 | Blocker | Keep PAY-13 isolated until the grace period elapses; open `/admin/alerts`. | One **Stripe is not delivering webhooks to this server** alert. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-15 | Blocker | With the test endpoint still off, pay a separate order without returning.<br>`/admin/invoices/:id` → **Check with Stripe now** → fresh MFA. | **Stripe payment verified and booked**. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-16 | Blocker | Re-enable delivery and resend PAY-13’s verified provider event from Stripe. | One payment remains; no second booking. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-17 | Important | If offered, complete asynchronous test Checkout before it settles. Open `/checkout/return`. | **Confirming your payment with the payment provider**. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-18 | Blocker | `/admin/orders/:id/refund` → **Prepare refund**.<br>Enter approved amount and **Refund reason** `Go-live test`.<br>Type `REFUND ORDER` → **Send refund** → fresh MFA. | **Refund history** records one matching test refund. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-19 | Blocker | Stripe test endpoint → **Event deliveries** → open the event for that refund. | Test refund delivery is HTTP **2xx**. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

### Stripe live mode

Do not reuse a test endpoint secret or intentionally interrupt live delivery. Run the live payment only with explicit approval for the small real charge and refund, and with general customer access still controlled.

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| PAY-21 | Blocker | `/admin/payments/setup` → **Webhook endpoint & required events**; compare URL with Stripe’s live endpoint. | Exact portal HTTPS endpoint, in Stripe live mode. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-22 | Blocker | Stripe live endpoint → verify its **Signing secret** was entered in portal **Primary Stripe webhook signing secret**. | Secret belongs to this exact live endpoint. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-23 | Blocker | `/admin/payments/setup` → **Test Stripe API** with live credential. | Live API readiness check passes. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-24 | Blocker | `/admin/payments/setup` → **Verify Checkout session creation**. | Session verification passes for the live key. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-25 | Blocker | `/admin/payments/setup` → **Send self-test webhook**. | Portal local signature check passes for live configuration. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-26 | Blocker | `/admin/payments/setup` → **Activate Stripe Checkout**; type `ACTIVATE LIVE PAYMENTS` → **Activate live Stripe Checkout**. | Portal marks card checkout active in live mode. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-27 | Blocker | With approval, pay the synthetic order’s small supported amount on Stripe with an authorized live method. | Stripe records a real live payment for the approved amount. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-28 | Blocker | Stripe Dashboard live endpoint → **Event deliveries** → open the actual Checkout event. | Delivery to this endpoint is HTTP **2xx** in live mode. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-29 | Blocker | Follow Stripe’s return to `/checkout/return`. | **Payment received**. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-30 | Blocker | `/invoices` → open the matching live order invoice. | Invoice status is **Paid**. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-31 | Blocker | `/checkout/return` → **View receipt**. | Receipt opens for the matching live invoice and amount. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-32 | Blocker | `/checkout/return` → **Continue to your order**. | The wizard opens with the payment gate cleared. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-33 | Blocker | `/admin/orders/:id/refund` → **Prepare refund**.<br>Enter approved amount and **Refund reason** `Go-live verification`.<br>Type `REFUND ORDER` → **Send refund** → fresh MFA. | **Refund history** records one matching live refund. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-34 | Blocker | Stripe live endpoint → **Event deliveries** → open the event for that refund. | Live refund delivery is HTTP **2xx**. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-35 | Blocker | Open the refund in Stripe after processing finishes. | Live refund status and amount match the portal. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAY-36 | Optional-if-enabled | If Square is the chosen provider, follow [its setup guide](../../server/modules/payments/providers/SQUARE.md) and make a synthetic payment in its sandbox. | Matching invoice is Paid on verified provider confirmation. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

### Required Stripe event selection

In Stripe, open **each** configured endpoint and compare its subscribed events with **Webhook endpoint & required events** in `/admin/payments/setup`. Each row represents one event in one mode. Record a redacted screenshot reference for the selection (the same evidence ID can cover multiple rows).

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| EVT-T01 | Blocker | Test endpoint: find `checkout.session.completed`. | Selected. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EVT-T02 | Blocker | Test endpoint: find `checkout.session.async_payment_succeeded`. | Selected. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EVT-T03 | Blocker | Test endpoint: find `checkout.session.async_payment_failed`. | Selected. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EVT-T04 | Blocker | Test endpoint: find `checkout.session.expired`. | Selected. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EVT-T05 | Blocker | Test endpoint: find `payment_intent.payment_failed`. | Selected. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EVT-T06 | Blocker | Test endpoint: find `charge.refunded`. | Selected. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EVT-T07 | Blocker | Test endpoint: find `refund.created`. | Selected. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EVT-T08 | Blocker | Test endpoint: find `refund.updated`. | Selected. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EVT-T09 | Blocker | Test endpoint: find `charge.refund.updated`. | Selected. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EVT-L01 | Blocker | Live endpoint: find `checkout.session.completed`. | Selected. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EVT-L02 | Blocker | Live endpoint: find `checkout.session.async_payment_succeeded`. | Selected. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EVT-L03 | Blocker | Live endpoint: find `checkout.session.async_payment_failed`. | Selected. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EVT-L04 | Blocker | Live endpoint: find `checkout.session.expired`. | Selected. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EVT-L05 | Blocker | Live endpoint: find `payment_intent.payment_failed`. | Selected. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EVT-L06 | Blocker | Live endpoint: find `charge.refunded`. | Selected. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EVT-L07 | Blocker | Live endpoint: find `refund.created`. | Selected. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EVT-L08 | Blocker | Live endpoint: find `refund.updated`. | Selected. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EVT-L09 | Blocker | Live endpoint: find `charge.refund.updated`. | Selected. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Invoices and receipts

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| INV-01 | Blocker | Place an invoice-only order; open it from `/invoices` before paying. | **Issued**, not Paid. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| INV-02 | Blocker | Open the invoice PDF; compare the total with checkout. | Same amount and currency. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| INV-03 | Important | Inspect the synthetic name printed on the invoice PDF. | Full billing name, not preferred name. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| INV-04 | Blocker | Open the invoice URL from customer A’s session in customer B’s browser profile. | Invoice and PDF are inaccessible. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| INV-05 | Important | Open a receipt issued before upgrade and compare with its archived copy. | Original receipt PDF unchanged. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Order workflow wizard and publishing

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| WIZ-01 | Blocker | `/orders` → open a purchased synthetic order. | Wizard is the first view, not order details. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| WIZ-02 | Blocker | Open a phase requiring acceptance; leave it unaccepted. | **Next** cannot advance and shows a visible reason. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| WIZ-03 | Blocker | Complete acceptance on a configured full phase → **Next**. | Questions follow acceptance; no unrelated step appears. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| WIZ-04 | Blocker | Save a question answer, advance and reload mid-phase. | Resumes at first incomplete step. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| WIZ-05 | Blocker | On a locking phase, complete the steps.<br>**Review and submit** → **Submit**.<br>In **Submit and lock “[phase]”?**, click **Submit**. | Phase is **Submitted** and customer edits are locked. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| WIZ-06 | Important | Open a legacy order with a permitted intake form but no configured phase actions. | The wizard offers its existing intake action. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| WIZ-07 | Blocker | Open a purchased order that is waiting on the team. | Screen explains who acts next rather than showing a dead end. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| WIZ-08 | Important | Open an existing former-tab deep link for the synthetic order. | Correct order-detail content is still reachable. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PUB-01 | Blocker | `/admin/workflows` → open a draft designer and visit each step. | **Publish** remains in the header. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PUB-02 | Blocker | With an invalid synthetic draft, inspect **Publish**. | Cannot publish; validation reason is visible. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PUB-03 | Blocker | `/admin/workflows` → valid draft row → **Publish**.<br>Set **Change note (optional)** to `Go-live exercise`.<br>Click **Publish** and complete fresh MFA. | **Workflow published** names the version and default status. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PUB-04 | Blocker | In isolated QA, publish with **Use for new orders (default workflow)** checked; place a new order. | New order uses that default version. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Status colours

Use a disposable synthetic status and workflow draft. Record the status key you create; retire it at the end.

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| STC-01 | Blocker | `/admin/workflows` → **Statuses and colours**. | `/admin/workflows/statuses` opens; the intro explains in plain words what changes at once and what needs a new workflow version. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| STC-02 | Blocker | **Add** a status with staff label `Go-live colour check`, customer label `In review`, any category, **Badge tone** Blue and **Badge colour** Teal. Save. | The status appears in the list with a teal badge, its icon and its label; the preview in the dialog matched. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| STC-03 | Blocker | **Edit** that status: rename the staff label to `Go-live colour check 2` and change **Badge colour** to Purple. Save. Then **Move up** once. | Label, colour and order change; nothing else about the status changes. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| STC-04 | Blocker | Open the colour picker with the keyboard only. | 13 options (**Automatic (from the tone)** and 12 named colours), each with a visible name; arrow keys move between them; focus is visible. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| STC-05 | Blocker | Open a draft in the workflow designer → add the status to a phase with a transition → **Publish** (fresh MFA). | Publishes; the designer status form showed the picker with the hint "Leave on Automatic to follow the colour set on the Order statuses page" and a **Manage shared statuses** link. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| STC-06 | Blocker | Move a synthetic order of that version into the status from `/admin/orders/:id`. Open the order as staff and as its customer. | Both show the customer or staff label and the purple badge with its icon. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| STC-07 | Important | `/admin/orders` → filter by the new status. | The order is listed; the filter works as before. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| STC-08 | Important | Open an order on an older workflow without phases (format 1 or 2) whose status has no colour of its own. On **Statuses and colours** set that status's **Badge colour** to Orange. | The order's badge turns orange without publishing a new workflow version. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| STC-09 | Important | **Retire** the new status while a draft still uses it; then remove it from the draft, **Retire** again, then **Restore**. | First attempt refused with a reason; after removal it retires and restores; orders already in it keep it. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| STC-10 | Important | Export the workflow from `/admin/workflows` and import the file as a new draft. | The imported draft keeps the status colour. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| STC-11 | Important | Switch to dark theme and to Windows high contrast (forced colours) and view a coloured badge. | Text stays readable; in forced colours the badge has a visible border and uses system colours; the icon and label stay. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| STC-12 | Important | At 240 px and 390 px, open **Statuses and colours** and the **Add** dialog. | No sideways scrolling; the colour options wrap. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Policy acknowledgement on a phase

Use a synthetic policy and a disposable workflow draft. Run the unavailable-policy check only on an isolated copy. Use Zeus Greene and project `Ice Queen`.

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| PAK-01 | Blocker | In the policy centre, publish a customer-facing synthetic policy `Document Handling Policy`. Note its version. | The policy is published with a version number. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAK-02 | Blocker | `/admin/workflows` → draft → **Phases** → a **Submit and lock** phase → **Customer submission acknowledgement**. Set **Acknowledgement policy** **Required**, **What the customer acknowledges** **A policy from the policy centre**, choose the policy, **How the customer signs** **Tick a box**. | The editor shows the policy select with title and version, **Open the policy centre**, and the line about the published version and the policy acceptance log. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAK-03 | Blocker | Clear the policy choice and try **Publish**. | Publishing is refused; the phase shows that a policy is required. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAK-04 | Blocker | Choose the policy again and **Publish** (fresh MFA). As Zeus Greene, open an order on that version and reach **Review and accept**. | Title, version, effective date and full text are shown in a scrollable region with **Open in Policies & Agreements (opens in a new tab)**, and the checkbox "I have read and accept Document Handling Policy, version N". | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAK-05 | Blocker | Try **Submit** without ticking. | Submit is refused with a message at the checkbox, not a disabled button without a reason. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAK-06 | Blocker | Tick and **Submit**, confirm. | The phase is submitted and shows "You accepted Document Handling Policy, version N on <date>" with **View receipt**. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAK-07 | Blocker | As staff: open the order → phase panel **Acknowledgement**, the **Acceptances** tab, and the policy acceptance log. | The block shows **Recorded** with the policy version and time; the tab shows "Phase: <name>"; the log shows source **Order phase** and "Phase: <name>"; the CSV export has it with `order_reference` and `phase_name`. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAK-08 | Blocker | Repeat with **Both, the policy and a note**, a note of your own, and **Type their full name**. Submit as Zeus Greene, typing `Zeus Greene`. | Two checkboxes and the name field are asked; both are recorded. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAK-09 | Blocker | Open the phase as the customer, then publish a new version of the policy in another session, then submit. | The submission is refused; the new text is shown, the tick is cleared and focus moves to the message; accepting again records the new version. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAK-10 | Blocker | On an isolated copy: choose **Retire policy** on the chosen policy (the "Retire <title>?" dialog shows the **Used by published workflow phases** warning), confirm, then try to submit the required phase. | Customer sees "This phase cannot be submitted right now. Our team has been told."; one operational alert names the phase and workflow; nothing is submitted. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAK-11 | Important | Set the phase to **Optional** with the policy unavailable, and submit. | The phase submits without the policy part. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAK-12 | Important | Reopen the submitted phase from the console and let the customer submit again with the same policy version. | The customer is asked again; no second acceptance row for the same version. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAK-13 | Important | Open the policy page. | **Used by workflow phases** lists the workflow, phase, mode and "Published v<N>" or "Draft". | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAK-14 | Important | Try to accept the phase policy signed in as staff, then as a second synthetic customer the order is shared with. | Both refused; only the order's owner can accept. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| PAK-15 | Important | Repeat the customer steps at 240 px and 390 px, in light and dark, keyboard only. | No sideways scrolling; the policy region scrolls with the keyboard; every control has a visible label and focus. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Welcome wizard

Run on an isolated copy first, then on the portal with synthetic customers only. Rows after `WEL-01` apply if you plan to use the wizard; otherwise mark them `Excluded` and confirm the wizard is off. Have an approved test mailbox for `WEL-10`. See [Welcome wizard](../guides/ADMIN_GUIDE.md#welcome-wizard).

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| WEL-01 | Blocker | After the upgrade, sign in as a synthetic customer before building anything. Open `/admin/onboarding` as an administrator. | The customer reaches the portal as before; the builder is blank (**Start → + Add step → Enter portal**) and the wizard is off. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| WEL-02 | Optional-if-enabled | Build a draft: an information slide, a two-step verification step, a **Policy from Policy Centre** step (a published customer policy, **Typed full-name signature**, **If the customer declines** set to **Ask to confirm, then sign out**), a **Custom acceptance** created with **Create custom acceptance** → **Create and publish**, and an **Automation action** step with **Messaging: Send e-mail** (or **Messaging: Send e-mail template**) to **The customer**. Try moving the policy step above the two-step verification step. | The header shows "{N} issue(s) to fix" and **Publish** is refused with a reason at the step; moving it back clears the problem. Every move also works with the keyboard buttons (**Move step N up** / **Move step N down** on the **Steps** tab). | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| WEL-03 | Optional-if-enabled | Choose **Preview**, with **Desktop** and then **Phone**. | The screens show the live policy text; no acceptance appears in the acceptance log and no e-mail is sent. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| WEL-04 | Optional-if-enabled | **Publish** with a **Change summary** → **Publish version** (fresh MFA), then switch **Enabled** on (fresh MFA). | "Welcome wizard published" appears; the header shows **Enabled** and **Published v1**; the **Versions** tab marks version 1 **Current** and the wizard is on; audit shows `onboarding.wizard.published` and `onboarding.wizard.enabled`. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| WEL-05 | Optional-if-enabled | On a phone, register a new synthetic customer (Zeus Greene) and sign in. | The welcome screens open full screen at `/welcome` with the welcome title and "Step 1 of …"; no portal page is reachable by typing its address. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| WEL-06 | Optional-if-enabled | On the phone, continue to two-step verification: scan the QR code with the authenticator, enter the code, save the recovery codes. | Enrolment completes inside the wizard and the next step is shown; no policy screen appeared before this point. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| WEL-07 | Optional-if-enabled | Reach the policy step; choose **Decline**; read "Decline and sign out?" and choose **Decline and sign out**. | The customer is signed out on that device and sees **You were signed out** explaining how to come back; audit shows `policy.declined`, `onboarding.declined` and `onboarding.session_ended`. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| WEL-08 | Optional-if-enabled | Sign in again as the same customer. | The wizard resumes at the declined policy. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| WEL-09 | Optional-if-enabled | Accept the policy by typing the full name, accept the custom acceptance, finish. Then open the builder's **Versions** tab. | "You're all set" → **Go to the portal** opens the portal; the acceptance log lists both with source **Welcome wizard**; the **Versions** tab counts this customer under **Completed**, not **Declined**, and the decline from `WEL-07` is still in the audit centre. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| WEL-10 | Optional-if-enabled | With **Enable automations engine** on, check the test mailbox and the automation centre's run history. | The wizard's e-mail arrives once; the run is listed once in the run history; audit shows `onboarding.action_queued`. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| WEL-11 | Optional-if-enabled | Sign out and in again as that customer; publish a new version with **Ask customers who already finished to go through it again** unticked; sign in again. | The wizard is not shown again. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| WEL-12 | Optional-if-enabled | Publish again with **Ask customers who already finished to go through it again** ticked; sign in again as that customer. | The wizard is shown; already accepted policies of the current version are passed over. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| WEL-13 | Optional-if-enabled | Turn **Enable automations engine** off and open the builder; let a second synthetic customer complete the wizard. | The builder shows **Automations are turned off for the portal**; the customer completes the wizard; audit shows `onboarding.action_skipped` (`automations_disabled`) and no e-mail arrives. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| WEL-14 | Optional-if-enabled | In the Policy Centre, open the policy used by the enabled wizard, then choose **Retire policy**. Also open the custom acceptance and check the public legal pages and the customer's **Policies** page. | The page shows **Used by the welcome wizard** with the steps; retiring is refused with "This policy is used by the enabled welcome wizard. Remove it from the published welcome wizard or disable the welcome wizard before retiring it or restricting it to staff." The custom acceptance is marked **Custom acceptance** and appears on neither customer page. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| WEL-15 | Blocker | Sign in as staff and as an administrator while the wizard is on. | Neither is shown the wizard. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| WEL-16 | Optional-if-enabled | Switch **Enabled** off (fresh MFA); sign in as a customer who had not finished. | The customer reaches the portal; their progress is kept. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| WEL-17 | Optional-if-enabled | Run the customer screens at 320 px, keyboard only, with a screen reader on one device, in light and dark. | No sideways scrolling; focus moves to each step heading; "Step n of m" is announced; every control is reachable and labelled. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| WEL-18 | Optional-if-enabled | With the wizard on and an information slide placed before the two-step verification step, sign in as an existing synthetic customer who already has two-step verification and has not completed the wizard. | After the usual code check, the first welcome screen is the information slide, not a policy; its links work. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Files and audio

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| FIL-01 | Blocker | Purchased order → **Upload documents** step → choose the prepared synthetic PDF. | Its upload completes and appears in the phase. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FIL-02 | Important | In that step select an unsupported synthetic file type. | Upload rejected with an understandable reason. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FIL-03 | Blocker | `/orders/:id` → **Record or upload audio** → **Start recording**.<br>Deny access in the browser prompt. | **Upload audio** remains available in a phase configured with both actions. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FIL-04 | Blocker | **Record or upload audio** → **Start recording**; allow access.<br>Speak a brief synthetic phrase → **Stop recording**.<br>Play the local recording. | The phrase is audible in the preview. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FIL-05 | Blocker | Open the synthetic order’s file or phase ZIP as its owner, then try with customer B. | Customer B cannot download it. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FIL-06 | Optional-if-enabled | `/admin/sharepoint-sync` → check the synthetic order’s run and matching SharePoint destination. | One matching item in the authorized destination. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FIL-07 | Blocker | As Zeus Greene, in the **Upload documents** step of a synthetic order, choose a synthetic Word file (`.docx`) larger than 32 KB. | The upload starts as soon as the file is chosen, without a second click, and completes; no "The requested byte range is invalid." message. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FIL-08 | Blocker | In the same step, upload a synthetic PDF too. | Both files are listed under **Your uploaded documents** with **Download**; the step shows **Done**. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FIL-09 | Blocker | Go on to **Review and submit**. | **What you provided** names both files under "Upload documents: files". | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FIL-10 | Blocker | As staff, move the order to the next phase; as Zeus Greene, reopen the order page. | **Your files** still lists both files under their phase, each with **Download**. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FIL-11 | Blocker | In the audio step, record a short synthetic phrase and upload it (`FIL-04`). | It is listed under **Your recordings and audio files** with **Listen** and **Download**, and later under **Your files**. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FIL-12 | Blocker | As staff, upload a synthetic PDF to the order in the console as **Customer-visible**. | A **Not uploaded yet** warning shows until you upload; afterwards **Uploaded — now in File library** links to the row marked **Just uploaded**. It is in the console **File library** with **Download**, and for Zeus Greene in the order's files and under **Files from our team**, with **Download**. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FIL-13 | Optional-if-enabled | With **Order files** assigned to a SharePoint connection in **Storage** (a connection ticked only under **Order folders** receives no files), check the test library after `FIL-07`. | The copy is inside the order's folder, in that phase's folder, not in `unphased`. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FIL-14 | Optional-if-enabled | With **Order files** assigned to a SharePoint connection, make that connection fail on an isolated copy (for example turn the connection off), upload a synthetic file to order RP-000123, then open the order's **SharePoint sync** tab in the console. Restore the connection, reload the page and choose **Retry** (or **Copy now** if the file shows **Not copied**). | Under **Files on this order** the file shows **Failed** or **Not copied** with a plain-language reason, and **Needs attention** counts it. After the action the message `<file> will be copied shortly.` (or "again shortly") appears, the file then shows **Copied** in that phase's folder, and the count in **SharePoint sync (x of y copied)** goes up by one. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FIL-15 | Optional-if-enabled | On a copy upgraded from an earlier version that has order RP-000123 with a customer-visible file (for example `Stage One notes.pdf`) and a staff-only file uploaded before the upgrade but never copied to SharePoint: correct the SharePoint connection under **Storage**, then open the order's **SharePoint sync** tab and choose **Copy now** on each file. | The customer-visible file is copied into its phase folder and shows **Copied**. The staff-only file is not copied and shows "This staff-only file was uploaded before this update and can't be copied from this page. Upload it again to copy it."; it has to be uploaded again. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Order folders in Microsoft 365

Run these only if SharePoint or OneDrive is used; otherwise mark the rows `Excluded`. Use a disposable synthetic order and a dedicated test library, never a customer's folder. See [Order folders in Microsoft 365](../guides/ADMIN_GUIDE.md#order-folders-in-microsoft-365). These steps have not yet been run against a real Microsoft 365 tenant.

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| FLD-01 | Optional-if-enabled | Confirm a SharePoint or OneDrive connection is assigned to order files on **Storage connections** (`/admin/storage`), or approved on **File sync** (`/admin/storage/file-sync`) and selected in a phase of the workflow. Note the workflow's **Default storage folder** and each phase's **Document folder** and **Audio folder**. | The destination is active; the folder settings are recorded in Evidence. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FLD-02 | Blocker | Create a synthetic order for Zeus Greene, project `Ice Queen`, on that workflow. Wait a minute, then open the order in the console → **SharePoint sync** tab → **Folders in Microsoft 365**. | The destination shows **Folders ready**, with a folder count; no failure reason. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FLD-03 | Blocker | Open the SharePoint library (or OneDrive folder) in Microsoft 365 and find the synthetic order's folder. | One folder exists for each phase named in the workflow, under the configured path, before any file was uploaded. No `unphased` folder was created by this step. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FLD-04 | Blocker | In SharePoint, delete one of the empty phase folders. In the console, on the order's **Folders in Microsoft 365**, choose **Create folders now**. | The deleted folder is back; the other folders and anything in them are unchanged; the audit centre shows `storage.order_folders.requested`. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FLD-05 | Blocker | As Zeus Greene, upload the synthetic PDF in the order's current phase. Wait for the copy, then open the Copy log and SharePoint. | The file is in that phase's folder, not in `unphased`. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FLD-06 | Important | Put a harmless synthetic file in one phase folder in SharePoint, then change the order (for example move it to the next status). | The file is untouched; no folder is renamed, moved or deleted. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FLD-07 | Important | Choose **Create folders now** again on the same order without changing anything. | The message "Folder creation started for 1 destination(s)…" appears; the state returns to **Folders ready**; no folder is duplicated (no `Name (1)` folders). | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FLD-08 | Important | On an isolated copy: move the synthetic order to the trash, then restore it. | While trashed, nothing new is created; after restore the folders section shows **Folders ready** again. Folders in SharePoint were never deleted. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FLD-09 | Important | On an isolated copy: disable the destination connection (or remove its Graph egress preset), then choose **Create folders now**. | The section shows **Blocked** or **Could not create** with a plain-language reason; one alert appears on `/admin/alerts` (source `file_sync`). After you re-enable it and choose **Create folders now**, the state is **Folders ready** and the alert clears. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FLD-10 | Important | Signed in as staff without `files.manage`, open the order's **Folders in Microsoft 365**. | The section is visible; **Create folders now** is not offered or is refused. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FLD-11 | Important | Keyboard only, and at 390 px: reach **Folders in Microsoft 365** and **Create folders now**. | The state is given in words, not colour alone; the result is announced; no sideways scrolling. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FLD-12 | Important | In a workflow draft, set **Default storage folder** to `customers/{customer_ref}/{phase}` (no `{order_ref}`), then restore `customers/{customer_ref}/orders/{order_ref}/{phase}` before leaving the draft. | With the first value the designer warns "Orders on this workflow will share folders because the path has no {order_ref}…"; with `{order_ref}` the warning is gone. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Default order folders

<!-- platform_engineer: from INCREMENT_13_CONTRACT.md with A1–A3. Labels and codes confirmed by the owners' commits listed in STATUS.md (increment 13). -->

Run these only if SharePoint or OneDrive is used; otherwise mark the rows `Excluded`. Use synthetic orders and a dedicated test library, never a customer's folder. See [Default order folders](../guides/ADMIN_GUIDE.md#default-order-folders). These steps have not yet been run against a real Microsoft 365 tenant.

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| FTP-01 | Blocker | After the upgrade, open **Integrations → Order folders** (`/admin/storage/order-folders`) as an administrator. Change a synthetic order. | The page shows **No default folders yet**; the order's **Folders in Microsoft 365** shows the same folders as before the upgrade, and nothing new appears in SharePoint. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FTP-02 | Optional-if-enabled | Choose **Add folder**, name it `Stage One`; on it choose **Add subfolder** and name it `Notes`. Then try the names `Notes` again under `Stage One`, `notes`, `CON`, `con.txt`, `Final.`, `..` and `A/B`. | Each bad name shows a problem next to the folder and **Save changes** is refused until it is fixed; the badge shows "{n} of 60 folders" and **Unsaved changes**. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FTP-03 | Optional-if-enabled | Choose **Add several at once** and enter `Stage One/Drafts`, `Stage Two/Notes`, `Stage Two/Final`, and one bad line `Stage Two/Fi:nal`. | **Fix these lines before adding folders** lists "Line 4: …" and nothing is added; after fixing it, **Add folders** merges them into the tree (`Stage One` is not duplicated). | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FTP-04 | Optional-if-enabled | Use **Move up**, **Move down** and **Rename** with the keyboard only, then **Save changes** (fresh MFA). Then choose **Save changes** again without changing anything. | Focus stays on the folder being changed and each change is announced; "Default order folders saved." appears and audit shows `storage.order_folder_template.updated` with counts and no folder names; the second save shows "No changes to save." and creates no new version. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FTP-05 | Optional-if-enabled | Remove `Stage Two` (it has subfolders). | "Remove "Stage Two" and 2 subfolder(s)?" appears; confirm with **Remove folders**; the note **Existing Microsoft 365 folders are never deleted**: "Removing a folder here does not delete anything in Microsoft 365. Folders already created stay where they are." is shown. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FTP-06 | Optional-if-enabled | Under **Where folders are created**, check the list; if you have a test SharePoint or OneDrive connection that is not assigned to order files, tick **Create default folders for every order on {connection}** and **Save changes** (fresh MFA). | Order-file connections show **Included for every order**, phase connections **Included for orders whose workflow phase selects it**; the ticked one is saved under **Extra destinations (up to 5)**. With no connection at all, **No storage connection will receive folders** is shown. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FTP-07 | Blocker | Create a synthetic order for Zeus Greene, project `Ice Queen`. Wait a minute, then, as an administrator with `storage.manage`, open its **Folders in Microsoft 365** and choose **Show planned folders**; open the test library in SharePoint. | The planned list includes the phase folders and `Stage One/Notes`, `Stage One/Drafts` inside the order's folder; SharePoint shows the same folders before any file is uploaded. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FTP-08 | Optional-if-enabled | If you ticked a connection in `FTP-06`, look at that destination for the same order, and upload the synthetic PDF as Zeus Greene. | It shows the route "Order folders only: the folders are created here, no files are copied" and the same folders; the file is not copied there. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FTP-09 | Blocker | On an isolated copy with several synthetic orders: under **Orders to include** choose **Open orders**, then **Create folders for existing orders** → **Start folder run** (fresh MFA). Then run it again. | The eligible counts are shown before you confirm; **Running** shows "Scanned … order(s) · queued folder updates for … order(s).", then **Folder run completed**; the orders get the folders. The second run queues nothing for orders already up to date. Audit shows `bulk_requested` and `bulk_completed`. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FTP-10 | Important | Start a run with **All orders** and choose **Cancel run** while it runs. Start another, then save a change to the folder list while it runs. Also try to start a run while the list has unsaved changes. | **Cancel run** needs no fresh MFA; **Folder run cancelled** appears, orders already queued still get their folders, and audit shows `bulk_canceled`. Saving during a run ends it with **Stopped because default folders changed**. With unsaved changes the section shows **Save or discard your changes first**. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FTP-11 | Blocker | Remove `Stage One/Drafts` from the list and save; change the synthetic order. | The folder `Drafts` is still in SharePoint, with anything in it; it is no longer listed under **Show planned folders** for orders created afterwards. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FTP-12 | Important | Open **Folders your workflows create**, and compare it with the workflow's phase **Document folder** and **Audio folder** in the designer. | Each published workflow shows its **Order folder base** and a **Phase**, **Documents folder**, **Audio folder** table with the same names; nothing on this list can be edited here. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FTP-13 | Important | In a workflow draft on an isolated copy, publish a version whose **Default storage folder** is `customers/{customer_ref}/{phase}`; create an order on it. | **Folders your workflows create** marks the workflow **Default folders skipped**; the order page says "The default folders were skipped here: the workflow's storage folder setting has no folder for each order …"; the ticked connection says "No folders are created here …"; the phase folders on an order-files connection are created as before; that ticked connection (`FTP-06`) gets nothing for this order. Restore `customers/{customer_ref}/orders/{order_ref}/{phase}` afterwards. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FTP-14 | Important | Signed in as staff without `storage.manage`, open `/admin/storage/order-folders`, then the synthetic order's **Folders in Microsoft 365**. | The page is not offered, or access is refused; the order section shows the states but no **Show planned folders** button. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FTP-15 | Important | Use the page at 320 px, keyboard only, in dark theme, with forced colours, and with a screen reader on one device. | No sideways scrolling; every button names the folder's full path; focus moves to the new name after **Add**; no information is given by colour alone. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| FTP-16 | Important | On an isolated copy: change the root folder of the connection ticked in `FTP-06` on **Storage connections**, then change the synthetic order. | **Order folders** shows "This connection now points to the location shown below…", the **Configured location** block shows the new **Root folder**, and the box is unticked, and nothing new is created at the old or the new location; after you tick it and **Save changes** (fresh MFA), the next change creates the folders at the new location. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Mail

For MAIL-09A through MAIL-09P, use two different mail clients (for example, desktop webmail and a phone mail app). Use a fresh message in each client for verification, reset and invitation links: they are single-use. Click the actual link in the received message, not a URL you copied into the browser. Use the approved test mailbox and aliases only; never record full token URLs.

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| MAIL-01 | Blocker | `/register` → **Create account** using the test mailbox. | Verification email arrives with the canonical portal host. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| MAIL-02 | Blocker | `/sign-in` → **Forgot password?**<br>Enter test **Email** → **Send reset link**. | Password reset mail arrives in the test mailbox. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| MAIL-03 | Important | Complete the test payment in PAY-07; inspect the receipt mailbox. | One receipt email for the test order. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| MAIL-04 | Important | `/admin/email-templates` → open a template → **Send test to me** from a test admin mailbox. | Test message reaches that mailbox. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| MAIL-09A | Blocker | Client A: register a fresh alias via MAIL-01. In the message, click **Confirm e-mail address**. | The canonical portal opens the email verification page. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| MAIL-09B | Blocker | Client B: repeat MAIL-09A with a different fresh alias and message. | The canonical portal opens the email verification page. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| MAIL-09C | Blocker | Client A: request a reset via MAIL-02. In the new message, click **Reset password**. | The portal opens the form to choose a new password. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| MAIL-09D | Blocker | Client B: repeat MAIL-09C with a fresh reset request and message. | The portal opens the form to choose a new password. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| MAIL-09E | Blocker | `/admin/staff` → **Invite staff member** → fill synthetic details → **Send invitation**.<br>Client A: click **Activate account**. | The portal opens activation for that invitation. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| MAIL-09F | Blocker | Client B: repeat MAIL-09E with a fresh synthetic invitee and message. | The portal opens activation for that invitation. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| MAIL-09G | Blocker | As staff, move a synthetic order to a new customer-visible status with notifications enabled. In Client A, open the status-change message → **View order details**. | The matching order opens after sign-in as its owner. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| MAIL-09H | Blocker | Client B: open the same order status-change message → **View order details**. | The matching order opens after sign-in as its owner. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| MAIL-09I | Blocker | Client A: place an invoice-only order (INV-01). In the issued-invoice message, click **View invoice**. | The matching invoice opens after sign-in as its owner. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| MAIL-09J | Blocker | Client B: open the same issued-invoice message → **View invoice**. | The matching invoice opens after sign-in as its owner. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| MAIL-09K | Blocker | Pay an issued test invoice in full with an approved test payment, or record a synthetic full payment via **Record payment** on `/admin/invoices/:id`. In Client A, open the payment-recorded invoice message → **Download receipt**. | The matching paid invoice opens after sign-in as its owner, with a downloadable PDF. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| MAIL-09L | Blocker | Client B: open the same payment-recorded invoice message → **Download receipt**. | The matching paid invoice opens after sign-in as its owner, with a downloadable PDF. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| MAIL-09M | Blocker | Client A: send the synthetic customer a support reply as in STF-03.<br>In the message, click **View support ticket**. | The matching ticket opens after sign-in as its owner. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| MAIL-09N | Blocker | Client B: open the same support notification → **View support ticket**. | The matching ticket opens after sign-in as its owner. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| MAIL-09O | Important | In `/admin/email-templates/orders.confirmed` (**Order confirmation**), set **Sample: Action or portal URL** to the isolated portal's full HTTPS sign-in URL. Click **Send test to me**; don't publish. In Client A, open the `[TEST]` message → **View order**. | The configured portal sign-in page opens. This verifies the template's link, not a checkout trigger. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| MAIL-09P | Important | Client B: open the same `[TEST]` order confirmation → **View order**. | The configured portal sign-in page opens. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Company-branded e-mail

<!-- platform_engineer: from INCREMENT_14_CONTRACT.md with A1–A7; page labels from recovery_ops_engineer (8938525). -->

Use a test mailbox in each mail app. Use synthetic data only.

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| EML-01 | Blocker | `/admin/email-branding`: check the page opens and branding is on. Choose **Send a test to me**. | The page shows **Branding on** and a live preview; the page confirms **Test e-mail queued**; a message `[TEST] ReadyPackets e-mail branding` arrives. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EML-02 | Blocker | Open the test message in Gmail (web and phone app). | Navy header with the logo (after allowing images), white card, teal button, footer; text in Helvetica or Arial; nothing cut off on the phone. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EML-03 | Blocker | Open the test message in Outlook for Windows (classic desktop app). | Same layout, lined up; the button is a coloured box with readable text. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EML-04 | Important | Open the test message in Apple Mail on a Mac or on an iPhone. | Same layout, in Inter if web fonts are loaded. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EML-05 | Blocker | In one app, block remote images and open a fresh test message. | The header band still shows its colour and reads as ReadyPackets; the text and button are readable. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EML-06 | Important | Turn on dark mode in the phone's mail app and open the test message. | Logo, text and button stay readable. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EML-07 | Blocker | Repeat `MAIL-02` (password reset) and `MAIL-03` (receipt with PDF). | Both arrive branded, with an unchanged subject; the receipt still has its PDF; the reset link works. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EML-08 | Important | In an app that can show the source or plain text, view the plain-text part of a test message. | The original text followed by a signature after a `-- ` line. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EML-09 | Important | Change the accent colour to a very light colour, such as `#CCCCCC`. | The page shows the contrast below 4.5:1 and "Choose a colour with at least 4.5:1 contrast against white."; nothing is saved. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EML-10 | Important | On **E-mail delivery**, run the SMTP (or Microsoft Graph) connection test. | The test message arrives branded. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EML-11 | Important | Open `/admin/audit`, set **Area** to **E-mail branding**. | The setting change (`platform.setting.changed`, setting `jobs.mail.branding`) and the test send (`mail.branding.test_sent`) are listed; neither shows the footer note, the support address or old and new values. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| EML-12 | Optional-if-enabled | Only with more than one web process or a custom proxy: open the preview on `/admin/email-branding` several times, then read the proxy access log. | The preview loads every time; the log shows no preview ID (see [Mail previews behind a proxy](../../deploy/README.md#mail-previews-behind-a-proxy)). | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Trash, restore, and retention

Run these destructive checks on an isolated installation on your server using only disposable synthetic records. Prepare an order with an issued paid invoice and receipt, a second order with an issued unpaid invoice, and a different customer with an order and a paid invoice and receipt. Record their synthetic references before moving anything. Use an approved test payment or synthetic recorded payment, never a real charge. Backups, delivered mail, Stripe, external SharePoint copies and SIEM copies are outside the purge.

To verify that the MFA prompt actually appears, start each purge and retention confirmation without a current step-up. If you have already completed step-up in that session, wait more than 10 minutes before running the next check.

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| TRS-01 | Blocker | `/admin/orders/:id` → **Move to trash** for the paid test order. | Confirmation describes what moves and explains that no refund is issued. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| TRS-02 | Blocker | Enter `Go-live trash check` in **Reason (optional)** and confirm **Move to trash**. Open `/admin/trash` → **Orders**. | The matching order appears in Trash with that reason. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| TRS-03 | Blocker | Reopen the trashed order's original `/orders/:id` URL as its owner. | Ordinary not-found page. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| TRS-04 | Blocker | `/admin/trash` → **Orders** → on that order choose **Restore**, then confirm **Restore**. Reopen the original order URL. | The original order opens with its prior status. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| TRS-05 | Blocker | Move the restored order to Trash again. `/admin/trash` → **Orders** → **Delete permanently**.<br>Type its order number, confirm, then complete fresh MFA. | After completion the item is no longer in Trash. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| TRS-06 | Blocker | `/admin/invoices` → open that order's issued paid invoice after TRS-05. | Its frozen **Paid** invoice is still accessible. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| TRS-07 | Blocker | `/admin/receipts/:id` → open the saved receipt from the synthetic payment after TRS-05. | Its frozen receipt is still accessible. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| TRS-08 | Blocker | `/admin/customers/:id` → inspect **Move to trash** for the active test customer. | The action is disabled with **Suspend this account first** visible. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| TRS-09 | Blocker | `/admin/customers/:id` → **Suspend account**; confirm. Then **Move to trash** and confirm. | Customer appears in `/admin/trash` → **Customers**. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| TRS-10 | Blocker | `/admin/trash` → **Orders** → find that customer's order after TRS-09. | The order is listed in Trash. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| TRS-11 | Blocker | `/admin/trash` → **Customers** → **Restore** that account and confirm. | The account returns **Suspended**. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| TRS-12 | Blocker | Open the batched order's original `/admin/orders/:id` after TRS-11. | The order is back in the normal console. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| TRS-13 | Blocker | Move the suspended customer to Trash again. `/admin/trash` → **Customers** → **Delete permanently**.<br>Type its customer ID, confirm, then complete fresh MFA. | After completion the account is no longer in Trash. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| TRS-14 | Blocker | After TRS-13, open the original `/admin/customers/:id`. | Ordinary not-found page; there is no Restore action. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| TRS-15 | Blocker | `/admin/audit` → **Last 24 hours** → **Apply filters**. Find the events from TRS-05 and TRS-13. | `order.purged` and `customer.purged` remain visible. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| TRS-16 | Blocker | In `/admin/trash` → **Automatic clean-up**, with automatic deletion on and order retention initially above one day, set **Orders: days in the trash** to `1`. Click **Save clean-up settings**. In **Shorten the retention period?**, note the due count, type `DELETE <count>` using that number, click **Save and confirm**, then complete fresh MFA. | Reload shows the saved one-day order retention. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| TRS-17 | Blocker | Operator: prepare synthetic order and customer fixtures due under their own configured periods. Leave automatic clean-up on. Wait for the hourly job outside maintenance mode, then reload `/admin/trash` → **Last clean-up**. | The run completed in the test window, reports items deleted permanently, and matches the `trash.cleanup_completed` audit record. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| TRS-18 | Blocker | `/admin/trash` → **Orders** → search for the due fixture after TRS-17. | The due order no longer appears. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| TRS-19 | Blocker | `/admin/trash` → **Customers** → search for a due synthetic suspended-customer fixture after cleanup. | The due account no longer appears. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| TRS-20 | Important | `/admin/trash` → **Automatic clean-up**: restore the isolated copy's original settings with **Save clean-up settings** and fresh MFA. | Reload shows the original values. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| TRS-21 | Blocker | Move the order with the unpaid invoice to Trash. As its owner, reopen the original unpaid invoice URL. | The invoice is hidden and payment cannot be started. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| TRS-22 | Blocker | Permanently delete the order from TRS-21 as in TRS-05. As an admin, inspect the original unpaid invoice by its saved number. | The invoice is voided, not deleted or made available for payment. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| TRS-23 | Blocker | After TRS-13, open that customer's saved paid invoice at `/admin/invoices/:id`. | The frozen **Paid** invoice remains accessible. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| TRS-24 | Blocker | After TRS-13, open that customer's saved receipt at `/admin/receipts/:id`. | The frozen receipt remains accessible. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Staff console

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| STF-01 | Blocker | Sign in as customer A and open `/admin/orders`. | Customer is denied the admin route. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| STF-02 | Blocker | Sign in as staff and open `/admin/staff`. | Staff cannot access admin staff management. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| STF-03 | Important | `/admin/tickets` → open test ticket → **Customer-visible reply**.<br>Type `Go-live reply` → **Send reply**. | Customer sees that reply in their ticket. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| STF-04 | Blocker | `/admin/tickets/:id` → type `Go-live internal` into **Internal note** → **Save internal note**. View as customer. | Internal note is not visible to the customer. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Audit, logging, and SIEM

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| AUD-01 | Blocker | After AUD-03, open `/admin/audit`.<br>**Time range** → **Last 24 hours** → **Apply filters**. | The `audit.integrity.verified` event appears. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| AUD-02 | Important | Operator: follow [Correlation](LOGGING_AND_AUDIT.md#2-correlation-following-one-workflow) for one synthetic request. | The same request/correlation ID connects app and edge evidence. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| AUD-03 | Blocker | `/admin/audit/integrity` → **Verify now**. | **Chain verified**. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| AUD-04 | Blocker | Inspect a redacted audit record for a synthetic billing profile change. | Action is logged without the billing values. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| AUD-05 | Optional-if-enabled | `/admin/siem` → open approved TLS destination; send its test using [forwarding guidance](LOGGING_AND_AUDIT.md#6-siem--syslog-forwarding). | Approved collector receives the test event over verified TLS. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Backup and restore drill

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| BAK-01 | Blocker | Operator: follow [backup verification](BACKUP_AND_RESTORE.md#4-routine-operations-web-admin--cli) for a new encrypted archive. | Archive verification succeeds. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| BAK-02 | Blocker | Operator: retrieve the encrypted off-host copy and compare digest. | Copy digest matches the verified archive. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| BAK-03 | Blocker | Operator: follow the [isolated restore](BACKUP_AND_RESTORE.md#5-operator-cli-isolated-restore-procedure) into clean DB/storage with outbound delivery blocked. | Restore exits successfully with no integrity mismatches. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| BAK-04 | Blocker | On that restored copy, open the synthetic customer’s billing profile. | Expected synthetic profile recovered without exposing it in evidence. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| BAK-05 | Blocker | Operator: compare drill recovery point and completion time with agreed RPO/RTO. | Both are within the agreed limits. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Upgrade and rollback

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| UPG-01 | Blocker | Operator: follow [Upgrade](UPGRADE.md) on a restored pre-08 copy; inspect edge after fencing. | Public app access is blocked while fenced. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| UPG-02 | Blocker | Operator: review the candidate upgrade record on the isolated copy. | Migration `0008` applied successfully after verified backup. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| UPG-03 | Blocker | Operator: rehearse stopped upgrade before migration per [recovery guidance](UPGRADE.md#6-recovery-if-an-upgrade-stops-mid-way). | Healthy old release can be recovered without changing schema. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| UPG-04 | Blocker | Operator: separately rehearse an interruption after migration may have begun. | Site stays fenced pending approved forward repair or isolated compatible restore. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| UPG-05 | Should | Operator: on the isolated copy, at the `BACKUP-VERIFIED` question of [Upgrade](UPGRADE.md), type a wrong word, then `EXIT` and press Enter at `Stop now?`, then the exact word. | Each wrong answer asks the question again. `EXIT` says what stopping leaves behind. The upgrade is not interrupted and finishes. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Security headers and rate limits

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| SEC-01 | Blocker | Operator: inspect HTTPS response headers on `/sign-in`. | `Strict-Transport-Security` present for the production HTTPS profile. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| SEC-02 | Blocker | Operator: inspect `Content-Security-Policy` on `/sign-in`. | Expected nonce policy and framing restrictions present. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| SEC-03 | Blocker | Operator: inspect authenticated response cache headers for the synthetic invoice. | Private invoice data is not cacheable. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| SEC-04 | Blocker | In isolated QA, use the agreed small sign-in limit; submit wrong synthetic credentials at `/sign-in` until limited. | Safe limit response, no diagnostic secrets. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Accessibility

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| A11-01 | Blocker | `/orders/:id` → press Tab and activate wizard **Next** using only keyboard. | Focus moves to the new step heading. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| A11-02 | Blocker | Use a screen reader on the wizard step list. | Current step is announced, not conveyed by color alone. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| A11-03 | Blocker | `/orders/new` → use arrows to select a tier with screen reader on. | Radio focus stays put and expanded content is announced. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| A11-04 | Blocker | `/admin/workflows` → open **Publish** with keyboard and dismiss it. | Focus returns to the invoking control or a sensible successor. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| A11-05 | Blocker | `/register` → submit an incomplete name/billing form with screen reader on. | Errors identify their fields and are discoverable without color. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| A11-06 | Blocker | In a laptop browser at 1280 CSS px, zoom to 400% and finish a wizard step. | Controls remain usable without two-dimensional page scrolling. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| A11-07 | Important | Operator: run `a11y-check.mjs` after the responsive check, per the [Increment 08 QA runbook](../../scripts/qa/README.md#increment-08-focused-sweep). | No WCAG 2.2 AA-tagged axe failures in tested states. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Responsive devices

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| RSP-01 | Blocker | Operator: run `responsive-check.mjs` with private fixtures from the [Increment 08 QA runbook](../../scripts/qa/README.md#increment-08-focused-sweep). | No page-level overflow at 240 CSS px in either theme. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| RSP-02 | Blocker | Inspect the RSP-01 results at 320/390/640/768/1024/1280/1440 CSS px in both themes. | No page-level overflow at those widths. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| RSP-03 | Important | On a phone, open `/register` and enter names with the on-screen keyboard. | Focused inputs and primary action can be reached. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| RSP-04 | Important | On a phone, rotate an order wizard between portrait and landscape. | The same step and actions remain available. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## SEO and indexing

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| SEO-01 | Blocker | Open portal `/robots.txt`. | Contains `Disallow: /`. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| SEO-02 | Important | Operator: inspect portal HTML response for `/sign-in`. | `X-Robots-Tag` includes `noindex`. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| SEO-03 | Optional-if-enabled | If public marketing is in scope, inspect that site’s public sitemap. | Approved public URLs only; no private portal links. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Analytics

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| ANA-01 | Blocker | Operator: on `/privacy`, open a new private browser window; inspect network before accepting cookies. | No PostHog or Clarity requests. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| ANA-02 | Optional-if-enabled | `/admin/integrations/analytics` → configure approved PostHog; opt in anonymously on `/privacy`. | Only approved PostHog endpoint receives the test visit. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| ANA-03 | Optional-if-enabled | `/admin/integrations/analytics` → configure approved Clarity project ID; opt in anonymously on `/terms`. | Correct Clarity project receives the test visit. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| ANA-04 | Blocker | After consent, sign in and open a synthetic `/orders/:id`. Inspect network. | Neither vendor loads on a private order path. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## ReadyPackets logo and installation

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| BRD-01 | Blocker | `/forgot-password` → **Light** theme. Compare the logo to the approved square lockup. | The new square logo is legible on the light surface. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| BRD-02 | Blocker | `/forgot-password` → **Dark** theme. Compare the logo to the approved square lockup. | The new dark-surface square logo is legible. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| BRD-03 | Important | Open `/orders` as a customer and `/admin` as an administrator. | Each expanded sidebar shows the new square logo. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| BRD-04 | Important | Open `/orders` as a customer on a phone with a viewport about 390 CSS px wide. | The customer header shows the new horizontal lockup without clipping. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| BRD-05 | Blocker | With a supported browser, use **Install app** on the isolated portal. Inspect the browser's install prompt. | The install surface shows the new ReadyPackets artwork and name. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| BRD-06 | Blocker | Launch the installed portal from its device shortcut. | The shortcut uses the new ReadyPackets icon. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| BRD-07 | Important | After opening the installed portal online, go offline and reopen. | The offline screen still shows the new logo. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

## Final sign-off

| Section | Passed | Failed | Blocked | Excluded |
| --- | --- | --- | --- | --- |
| Server and TLS | ___ | ___ | ___ | ___ |
| Accounts and MFA | ___ | ___ | ___ | ___ |
| Registration and names | ___ | ___ | ___ | ___ |
| Catalogue and ordering | ___ | ___ | ___ | ___ |
| Order numbers | ___ | ___ | ___ | ___ |
| Add-on orders | ___ | ___ | ___ | ___ |
| Billing | ___ | ___ | ___ | ___ |
| Stripe test mode and test events | ___ | ___ | ___ | ___ |
| Stripe live mode and live events | ___ | ___ | ___ | ___ |
| Invoices and receipts | ___ | ___ | ___ | ___ |
| Order workflow wizard and publishing | ___ | ___ | ___ | ___ |
| Status colours | ___ | ___ | ___ | ___ |
| Policy acknowledgement on a phase | ___ | ___ | ___ | ___ |
| Welcome wizard | ___ | ___ | ___ | ___ |
| Files and audio | ___ | ___ | ___ | ___ |
| Order folders in Microsoft 365 | ___ | ___ | ___ | ___ |
| Default order folders | ___ | ___ | ___ | ___ |
| Mail | ___ | ___ | ___ | ___ |
| Company-branded e-mail | ___ | ___ | ___ | ___ |
| Trash, restore, and retention | ___ | ___ | ___ | ___ |
| Staff console | ___ | ___ | ___ | ___ |
| Audit, logging, and SIEM | ___ | ___ | ___ | ___ |
| Backup and restore drill | ___ | ___ | ___ | ___ |
| Upgrade and rollback | ___ | ___ | ___ | ___ |
| Security headers and rate limits | ___ | ___ | ___ | ___ |
| Accessibility | ___ | ___ | ___ | ___ |
| Responsive devices | ___ | ___ | ___ | ___ |
| SEO and indexing | ___ | ___ | ___ | ___ |
| Analytics | ___ | ___ | ___ | ___ |
| ReadyPackets logo and installation | ___ | ___ | ___ | ___ |

| ID | Priority | Where and what to do | Expected | Result / evidence / tester |
| --- | --- | --- | --- | --- |
| GO-01 | Blocker | Release owner: review evidence against every in-scope Blocker. | All pass on the identified release and applicable environment. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |
| GO-02 | Blocker | Release owner: record a written decision for each failed Important row and every scope exclusion. | Each decision names an owner, mitigation, and retest or review date. | ☐ Pass ☐ Fail<br>Evidence: ___<br>Tester/date: ___ |

**GO** only when all in-scope Blockers pass and every failed Important has a written owner decision. Treat a blocked or unrun Blocker as **NO-GO**, not a waiver. Mark an Optional-if-enabled row excluded only when the capability is verified off or not part of the deployment. If live card payments are in scope, no live GO without Stripe Dashboard 2xx delivery, return-page confirmation, Paid invoice, receipt, wizard continuation, and refund evidence. Otherwise keep the release fenced or the explicitly excluded capability off and retest.

**Decision:** ☐ GO ☐ NO-GO | Candidate/environment: ____ | Release owner / UTC date: ____ | Operations: ____ | Payment approver if applicable: ____ | Security/accessibility reviewer: ____ | Evidence and issue references: ____

### Not covered by this checklist

- **Penetration test:** Arrange a separate authorized assessment.
- **Load test:** Test capacity in an isolated environment with an approved plan.
- **Legal review:** Have the owner arrange privacy, payment, tax and contractual review.
- **Real screen-reader users:** Operator checks are not a substitute for testing with people who rely on assistive technology.
