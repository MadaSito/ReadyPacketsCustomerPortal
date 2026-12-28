# Customer guide — ReadyPackets portal

How to use the customer portal at `https://my.readypackets.com`. This guide is written from the routes in
`client/src/features/**/routes.tsx` and the module contracts in `server/modules/*/API.md` at the time of writing.
Anything that exists on the server but has no screen yet is marked **Not available yet**.

> Status legend: **Available** — a routed screen exists. **Not available yet** — the server supports it, but there is
> no page in the current build. **Disabled in this release** — deliberately switched off.

## Contents

- [Create your account](#create-your-account)
- [Confirm your email](#confirm-your-email)
- [Sign in and two-step verification](#sign-in-and-two-step-verification)
- [Set up an authenticator app](#set-up-an-authenticator-app)
- [Recovery codes](#recovery-codes)
- [Passkeys](#passkeys)
- [Forgot your password](#forgot-your-password)
- [Your account and sessions](#your-account-and-sessions)
- [Home](#home)
- [Orders](#orders)
- [Files](#files)
- [Sharing an order](#sharing-an-order)
- [Messages, support, policies and invoices](#messages-support-policies-and-invoices)
- [Notifications and search](#notifications-and-search)
- [Install the portal as an app](#install-the-portal-as-an-app)
- [What's new (increment 21)](#whats-new-increment-21-order-button-file-versions-and-policies)
- [What's new (increment 08)](#whats-new-increment-08)
- [Privacy and analytics](#privacy-and-analytics)

## Create your account

**Available** — `/register` ("Create your account").

1. Open **Create an account** from the sign-in page.
2. Enter your full name, email address and a password. The password length rules are shown on the form
   (`identity.passwordPolicy`).
3. Submit. You always see "Check your email", whether or not the address already has an account. This is
   deliberate, so the portal never reveals who is registered.
4. If the address already has an account, the email you receive contains a sign-in link instead of a new
   confirmation link.

The register page notes that you will confirm the current versions of the portal's policies after signing in. The
policy acceptance screens are still in progress; see [below](#messages-support-policies-and-invoices).

If your account was created for you by ReadyPackets, you receive an invitation instead. Open the link to reach
`/activate` ("Activate your account") and choose your password. Invitation links expire after 72 hours.

## Confirm your email

**Available** — `/verify-email` ("Confirm your email").

Open the link in the confirmation email. It is single-use and expires after 24 hours. When you are signed in, the
page offers **Send a new link**; you can request one at most once every 60 seconds.

## Sign in and two-step verification

**Available** — `/sign-in`, `/mfa`, `/mfa/enrol`, `/mfa/recovery-codes`, `/change-password`.

1. Enter your email and password on `/sign-in`. A wrong email or password always gives the same message.
2. Every account must use two-step verification. The portal then takes you to whichever step is still needed:
   - **Set up two-step verification** (`/mfa/enrol`) the first time.
   - **Two-step verification** (`/mfa`) on later sign-ins. Enter a 6-digit authenticator code, use a passkey (offered
     only if you have registered one) or enter a recovery code.
   - **Set a new password** (`/change-password`) if an administrator issued you a temporary password.
3. Until those steps are complete you cannot open the rest of the portal.

Repeated wrong authenticator codes are limited. From the tenth consecutive failure the app is paused for a period that
doubles each time (30 seconds up to 1 hour). After 50 failures the authenticator app stays blocked until you replace
it using another method (passkey or recovery code) or ReadyPackets resets your two-step verification. You receive an
in-app notification when this happens. A correct code resets the count.

Sessions end after a period of inactivity. You see a warning 2 minutes before you are signed out, and another
before the session's absolute end time, which cannot be extended.

Some sensitive actions, such as adding a passkey or replacing recovery codes, ask you to **verify it's you** again
with your password and a second factor.

### Signing in with an e-mail code

**Available from increment 17**, if your account uses **E-mail code** or **Authenticator app or e-mail code**. Your
**Security** page shows your method under **Sign-in verification**. See
[Choose or change your verification method](#choose-or-change-your-verification-method) for when you can choose it
yourself.

1. After your password, choose **E-mail code** if you are offered a choice, then **Send code**.
2. Open the e-mail "Your ReadyPackets sign-in code" and enter the 6-digit code. A code works for **10 minutes** and
   only once.
3. If it does not arrive or has expired, wait for the countdown and choose **Send a new code**. Only the newest code
   works.

Limits: a new code at most once a minute, 5 in 15 minutes and 20 a day, and 5 tries per code. If a code is wrong or
expired you see "That code didn't work or has expired. Check it, or send a new code." After many wrong codes, sending
and checking pause for a while. If ReadyPackets cannot send mail right now, the page says so; use your authenticator
app if your account allows it, or contact ReadyPackets.

**Never share the code.** ReadyPackets will never ask you for it by phone, chat or e-mail. Anyone who can read your
mailbox can use a code, so keep your e-mail account protected. An authenticator app is stronger.

### Choose or change your verification method

**Available from increment 23**, only if ReadyPackets has turned it on. Otherwise your method is set by ReadyPackets
and the **Security** page says "Set by your administrator."

- **At first sign-in:** after you confirm your e-mail address you may see **Choose how to verify your sign-in**. Pick
  **Authenticator app** or **E-mail code** and press **Continue**. Your choice is saved once you finish setting it up
  (your first app code, or your first e-mail code). Until then you can press **Choose a different method**.
- **Later:** on **Security** (`/account/security`), under **Sign-in verification**, choose **Switch to a different
  method**. You confirm it's you with your current method, then prove the new one (a code from the app, or a code sent
  to your e-mail). Switching to **E-mail code** removes your authenticator app, passkeys and recovery codes; the page
  warns you first. Your other signed-in sessions are signed out.
- For 24 hours after a password reset or change, or after ReadyPackets resets your two-step verification, you cannot
  switch to a method that adds e-mail codes, and you can make at most three changes in 24 hours. The page shows when you can switch again.
- After each choice or change you receive a security e-mail and a notification. **If you did not make the change,
  reset your password and contact ReadyPackets.**

E-mail codes are the weaker option, because anyone who can read your inbox can read the code.

## Set up an authenticator app

**Available** — `/mfa/enrol` during first sign-in, and **Account security** (`/account/security`) afterwards.

1. Open your authenticator app, such as Microsoft Authenticator, Google Authenticator, 1Password or Authy.
2. Scan the QR code, or choose **Copy setup key** and enter the key manually.
3. Enter the 6-digit code shown by the app.
4. The QR code and setup key work for 10 minutes and are tied to the current sign-in. If they expire, or if you sign in again and start over, the page shows a new QR code. Remove the earlier ReadyPackets entry from your authenticator app and scan the new one.

On **Account security** you can also remove the authenticator app. This is allowed only if you have at least one
passkey, so you never lose all strong sign-in methods.

## Recovery codes

**Available** — `/mfa/recovery-codes` and **Account security** → **Recovery codes**.

- After your first authenticator is set up you receive 10 recovery codes. Each code works once.
- Copy them or download them as a text file and store them offline. You must confirm that you saved them before you
  continue.
- The portal never shows the same codes again. If you lose them, choose **Replace your recovery codes** on
  **Account security**; the old codes stop working immediately.
- The page shows how many unused codes you have left.

## Passkeys

**Available** — **Account security** → **Passkeys**.

A passkey uses your device PIN, biometrics or a security key. In this release a passkey is a second factor: you still
sign in with your password first.

- **Add**: choose **Register a passkey**, verify it's you, follow your browser's prompt, then name the passkey. You can
  register up to 10.
- **Rename** or **Remove**: use the buttons next to each passkey. You cannot remove your last passkey unless an
  authenticator app is also set up.

## Forgot your password

**Available** — `/forgot-password` ("Reset your password") and `/reset-password` ("Choose a new password").

1. Enter your email. You always see the same confirmation message.
2. If the account exists, an email with a reset link is sent. It expires after 30 minutes and works once.
3. Choose a new password. Every session on every device is signed out, and you sign in again.

## Your account and sessions

- **Your account** (`/account`) — **Available**. Change your full name, change your password (other sessions are
  signed out) and see your account details.
- **Account security** (`/account/security`) — **Available**. Authenticator app, passkeys and recovery codes.
- **Sessions** (`/account/sessions`) — **Available**. See where you are signed in (browser summary, created, last seen
  and expiry). Sign out a single session or **Sign out others**.

Your **Account** page shows your **Customer ID**, and your invoices and receipts show it too. You cannot change your own email address or customer ID in the portal; contact ReadyPackets.

## Home

**Available** — `/`. Shows required actions, a greeting, a short first-order guide and your recent orders.

On a phone, the tab bar at the bottom has **Home**, **Orders**, **New order**, a fourth tab and **More**. The fourth tab is
**Messages** when your portal shows it in the menu; it is hidden by default, and then the next menu item takes its place.
You can still open your messages from **Open messages** on the **Messages & support** card on Home.

## Orders

**Available** — `/orders`, `/orders/new`, `/orders/:orderId`.

Orders organised into phases guide you through each step; see [Working through your order's phases](./ORDER_PHASES_HELP.md).

- **List**: `/orders` lists every order you own or that is shared with you, with filter chips (**All orders**,
  **Needs your attention**, **Active**, **Completed**, and **Canceled**) so you can focus on the orders you want.
  Invitations to orders other people shared with you appear here too, where you accept or decline them. If your account
  has more than 500 active orders, the dashboard **Needs your attention** counter shows **500+** instead of an exact
  total, and the **Needs your attention** list notes that it covers your 500 newest active orders.
- **New order**: `/orders/new` is a step-by-step form. Choose products from the catalog, enter a project name and an
  optional **Note for ReadyPackets**, review the summary and submit. If the catalog is empty you see "Nothing is
  available to order yet".
- **Order workspace** (`/orders/:orderId`) shows a phase progress stepper at the top and six always-visible tabs:
  - **Overview** — summary, next-action banner, project team contact card, and recent activity.
  - **Your tasks** — the step-by-step phase wizard (questions, uploads, recordings, and review/submit). If the order
    was shared with you as a **Viewer** (read only), **Your tasks** shows a read-only view with no submission or
    payment buttons.
  - **Files** — see [Files](#files).
  - **Messages** — order messages with our team.
  - **Questions & answers** — intake questions and submitted answers.
  - **Activity** — status history, timeline, and order notes (you can add a note here; notes you add are visible to you
    and ReadyPackets staff).
  - Additional links on the order open **Invoices** and **Sharing** (see [Sharing an order](#sharing-an-order)) where
    available. On phones, quick-action shortcuts let you jump straight to your tasks, files, or messages.
- **Discount codes and cart suggestions** (when your portal has them switched on): see
  [Using a discount code](./DISCOUNT_CODES_HELP.md) and [Suggestions in your cart](./CART_SUGGESTIONS_HELP.md). The
  discount code field is in your cart once it has an item, and at checkout.
- **ReadyPackets staff viewing the portal**: staff and administrators cannot place orders or use a cart as themselves.
  They place orders for a customer from the console, and the order then appears in that customer's portal. They switch
  portals with **Admin portal** or **Staff portal**. Customers do not see this switch. See
  [Admin guide — Placing an order for a customer](./ADMIN_GUIDE.md#placing-an-order-for-a-customer) and
  [Switching between the admin and customer portals](./ADMIN_GUIDE.md#switching-between-the-admin-and-customer-portals).
- Orders may be **locked** (for example, on legal hold or after an import). A lock blocks changes but not reading.
- Whether you can move an order to another status depends on its workflow; the order shows only the actions allowed
  for you.

## Files

**Available** — the **Files** tab on each order.

- **Upload**: choose files or drag them into the drop zone. Both the **Files** tab and each upload step in **Your
  tasks** show the live file-size, files-per-upload, and accepted-format rules configured by your portal administrator
  (including any additional document formats enabled beyond the built-in types) before you upload; the server checks
  them again. Additional document formats are stored for download only.
- **Versions**: you see the version of each file that our team has shared with you. When a file is updated, the list
  shows the version meant for you; earlier versions are kept by our team. If a file can't be changed, the portal says
  so — contact our team.
- **Download**: each download uses a single-use ticket that expires in 60 seconds, so download links cannot be
  copied and reused.
- Files staff mark as internal are not shown to you.
- **Remove** (increment 18): before you submit a phase, you can remove a document or recording you uploaded yourself
  in that phase. See [Removing a file before you submit](./ORDER_PHASES_HELP.md#removing-a-file-before-you-submit).
- **One file list** (increment 28.1): the **File library** lists every file you may see across the order in one list
  of cards with labelled **Phase**, **Uploaded by**, and **Uploaded** values. Your own uploads show **You**,
  uploads from staff or ReadyPackets automation show **ReadyPackets team**, and uploads from another person on a
  shared order show **Order member**. Files without a phase show **No phase**.
- **Reaching all files** (increment 28.1): while an order is active, **Overview** includes an **Order files** card
  linking to the **Files** tab, and **Your tasks** includes a **See all files for this order** link under **Files for
  this phase**.

## Sharing an order

**Available** — the **Sharing** tab on an order you own.

1. Enter the person's email and choose **Viewer** (read only) or **Contributor**.
2. They accept or decline the invitation on their **Orders** page after signing in to their own account. The email on their account must be verified
   and must match the invitation.
3. To stop sharing, choose **Revoke access**.

## Messages, support, policies and invoices

The server supports these today. Their customer screens are **in progress**: the pages and routes below exist in the
working tree but were **not yet committed** when this guide was written, so they may not be in your build. If an
item is missing from the portal menu, it has not landed yet.

| Area | Planned screen (uncommitted) | Server capability (from `API.md`) |
| --- | --- | --- |
| Order messages | **Messages** (`/messages`) and a **Messages** tab on each order | Threads per order, unread counts, attachments |
| Support tickets | **Support** (`/support`, `/support/new`, `/support/:ticketId`) | Open, reply to, close and reopen your own tickets |
| Policies | **Policies** (`/policies`), public **Legal Policies** (`/legal`), and a required-policies notice on Home; required policies must be accepted before **New order** | View published policies; accept the exact required version |
| Order intake | **Intake** tab on each order | Save a draft, submit, and see the review result |
| Invoices | **Invoices** (`/invoices`, `/invoices/:invoiceId`) and an **Invoices** tab on each order | Issued, paid and void invoices with payment history; each invoice and receipt shows its **Order** and **Project**, also in the PDF and e-mail |
| Notifications and search | **Notifications** (`/notifications`), **Search** (`/search`) | See below |
| Online card payment | — | **Disabled in this release**; staff record offline payments |


### Paying online

- **Placing the order.** When card payment is available, placing an order takes you to Stripe's secure payment page at `checkout.stripe.com`.
- **If the payment page cannot open,** your order and invoice are still saved. You see "Your order … is placed, but we could not open the secure payment page".
  - When card payment is available, **Pay now** is offered there, on the payment status page and on the invoice.
  - Or pay by invoice using the instructions on it.
  - Do not place the order again.
- **If you leave the payment page,** the status page says whether your order is waiting for payment or whether a payment is being confirmed. If it is waiting for payment and card payment is available, **Pay now** is offered. If an earlier payment session may still be open, the page warns you not to pay twice.
- **More help.** See [Online payment](../../server/modules/payments/HELP_ARTICLE.md).

## Notifications and search

**Available** — the bell and search box in the page header.

- The bell shows your unread notifications. Security notifications cannot be turned off.
- Search finds your orders and related items (2–64 characters).
- Email preferences per category exist on the server; there is no settings screen for them yet.

## Install the portal as an app

**Available** — the portal is a Progressive Web App (PWA) named "ReadyPackets".

- **Desktop (Chrome or Edge)**: choose the install icon in the address bar, or the browser menu → **Install
  ReadyPackets**.
- **Android (Chrome)**: menu → **Add to Home screen** or **Install app**.
- **iPhone or iPad (Safari)**: **Share** → **Add to Home Screen**.

The installed app always loads live data. Without a connection it shows an offline page; it does not keep your orders
or files offline.

**"ReadyPackets was updated on the server".** You see this when ReadyPackets has been updated but your open tab still runs the previous version.
- **Reload** switches to the new version. You stay signed in, but anything you typed on that page and did not save is lost.
- **Later** keeps the previous version until you move to another page. The message then appears again.
- The portal never reloads by itself.

These flows have not yet been checked in real browsers or on physical devices.

## What's new (increment 28): redesigned dashboard and six-tab order workspace

- **Dashboard summary and 500-order cap.** Home shows four summary tiles (**Active orders**, **Needs your attention**,
  **Completed orders**, and **Unread messages**), plus an **Up next** card and recent orders. When an account has more
  than 500 active orders, the **Needs your attention** tile shows **500+** with a short note explaining the limit, and
  the **Needs your attention** list notes that it covers your 500 newest active orders.
- **Order list filter chips.** On **Orders** (`/orders`), filter chips let you switch between **All orders**, **Needs
  your attention**, **Active**, **Completed**, and **Canceled**.
- **Six-tab order workspace.** Opening an order shows a phase progress bar and six tabs (**Overview**, **Your tasks**,
  **Files**, **Messages**, along with **Questions & answers** and **Activity**), replacing the old collapsed
  **Order details** section. Action-needed notifications and e-mails link directly to **Your tasks**.
- **Phase-name buttons.** Action buttons name the actual phase instead of a phase number — for example
  **Continue to `<next phase>`**, **Submit `<phase name>`**, and **Open `<phase name>`**. The phase names come from
  the workflow your administrator set up.
- **Shared-order read-only views.** If an order is shared with you as a **Viewer**, **Your tasks** and **Messages**
  show calm read-only views with no submission, payment, or message-sending buttons. If you are a **Contributor**,
  **Your tasks** notes that the person who placed the order submits each phase, while files, messages, and questions
  remain available where the phase allows them.

## What's new (increment 21): order button, file versions and policies

- **One button per order.** Each order on **Orders** and on your dashboard has one main button: **Start order**,
  **Continue order**, **Open order** (while the order is with our team) or **View order** (once it is completed or
  canceled). Only the person who placed the order can start it.
- **Status choices are on the phase.** Choices that move your order on are on the last step of the phase, or in a
  **Your next step** card when no phase is open. **Cancel order**, where it is allowed, is at the bottom of the
  order overview.
- **The last phase** ends with **Submit phase N** (from increment 28, **Submit `<phase name>`**); when that completes
  your order, the button says "This completes your order." under it. Our team then closes the order, or, where you may
  complete it yourself, **Your decision is needed** shows the button that completes it. Progress shows at most 99 %
  until the order is closed.
- **When you have a choice.** After a phase is accepted, if you can go more than one way, **Your decision is needed**
  shows your choices as buttons. If something is still needed first, such as a note to read and accept, it is listed
  under **Complete these items before continuing**. "Waiting for our team to share this document." or "Our team is
  finishing something before you can continue." means our team still has to act.
- **When our team asks for changes.** You see their note. If the phase can be changed again, it reopens for you:
  update it and submit it again. If it is locked, our team reopens it first; you don't need to do anything until
  then.
- **Phases our team reviews.** You can't move such a phase on until our team has accepted your submission. You can
  still cancel where the order allows it.
- **File versions.** You see the version of each file that our team has shared with you (see [Files](#files)).
- **Your accepted copy.** For some policies, the portal keeps a stamped copy of what you accepted, with your name,
  the date and time and the company name at the end. Open it under **Policies** (**Your accepted copy**). **Print or
  save as PDF** uses your browser's print dialog and needs a current browser (Chrome or Edge 105+, Safari 15.4+,
  Firefox 121+). If you type your name to sign, by default it must match the name on your profile.
- **Terms of Use.** The **Terms of Use** page shows the terms our company has published.

## What's new (increment 18): phases and files

- **Sign in.** New to ReadyPackets? **Create an account** is the full-width button below the sign-in card.
- **Steps of a phase.** Questions, Upload documents, Record or upload audio, then **Review and accept** or **Review and
  submit** last. The button there says what happens next: **Continue to the next phase** or **Submit phase N** (also
  on the last phase, from increment 21; from increment 28, buttons use the phase name — **Continue to `<next phase>`**
  or **Submit `<phase name>`**). See [Working through your order's phases](./ORDER_PHASES_HELP.md).
- **What is still needed.** If something is missing, the last step lists it under **Still needed before you
  continue**, with a button to each step.
- **Remove your own files** before you submit a phase.
- **Your decision is needed** lists the phase's files, may include a message from our team, and links to **See all
  files for this order**.

## What's new (increment 12): the welcome screens

<!-- Customer wording from UI foundation maintainer (d6b8058, eb80049) and compliance maintainer (2649b64). -->

The first time you sign in, we may show you a few welcome screens before you reach the portal. If you already use two-step verification, they start right after you sign in. The top of each screen shows the title, for example "Welcome to ReadyPackets", and "Step n of m".

- **Information screens.** Read them and choose **Continue**. Shown before you set up two-step verification, their links appear as plain text. **Back** is offered where you can go back.
- **Set up two-step verification.** If you have not set it up yet, scan the QR code with your authenticator app, enter the code, then save your recovery codes. It takes about two minutes.
- **Please read and accept.** Read the policy to the "End of policy" marker. Then tick "I have read and agree to <policy> (version <n>)." and choose **Accept and continue**. If the screen asks you to type your full name to sign, enter your name as it is shown on your account.
- **If you decline a policy,** we ask you to confirm first:
  - **"Decline and sign out?"** If you choose **Decline and sign out**, you are signed out, and the page explains how to come back. Sign in again whenever you are ready and accept the policy to finish.
  - **"Decline this policy?"** You stay on the policy, but you can't continue until you accept it. You can accept at any time.
  - In both cases, **Go back to the policy** closes the question without declining.
- **If something changed while you were reading,** we tell you. For example: "This policy was just updated. Please read the new version."
- **"We can't finish your setup right now".** Something your setup needs is not available at the moment. Sign out and try again later. If this keeps happening, contact support.
- **When you finish,** you see "You're all set". Choose **Go to the portal**.
- **Sign out** is always available. Next time, you continue where you stopped.

## What's new (increment 10)

<!-- Customer wording confirmed by engagement maintainer (4496e6a). -->

- **Status colours.** Order statuses can now have their own colour. The status name and its icon are always shown too, so you never need to tell statuses apart by colour alone.
- **Accepting a policy before you submit a phase.** Some phases ask you to read and accept one of our policies, a note, or both, before **Submit**.
  - You see the policy title, version and date, and the full text. You can scroll through it with the keyboard, or choose **Open in Policies & Agreements (opens in a new tab)**.
  - Only the order's owner can accept. If the order was shared with you, the owner submits this phase.
  - Tick the box for each item. If asked, type your full name.
  - If something is missing, a message under that item explains what to do.
  - If the policy was updated while you were reading, the new text is shown and you are asked to accept it again.
  - After you submit, the phase shows "You accepted <policy>, version N on <date>", with **View receipt**.

## What's new (increment 08)

- **Your name.** Your profile has **First name**, **Last name** and **Preferred name (optional)**, each up to 50 characters. We greet you by your preferred name, or your first name if you have not set one. Invoices keep your full name.
- **Order wizard.** Opening an order shows the current phase step by step, for example "Step 2 of 4: Questions". Use **Back** and **Next**; if **Next** is unavailable, the reason is shown next to it. **Submit** asks you to confirm. (From increment 28, the wizard lives in the **Your tasks** tab alongside **Overview**, **Files**, **Messages**, plus **Questions & answers** and **Activity**, replacing the earlier **Order details** section.)
- **Adding packets to a project.** On your order, choose **Add packets to this project**. The packets you add become a new order in the same project, with their own invoice and payment. Packets the project already has are marked "Already in this project". A project with more than one order lists them all under **Orders in this project**.
- **Saved billing information.** Save your billing contact and address under **Account → Billing information**, or when you register. At checkout, choose **Use my saved billing information** or **Enter different billing information**, and tick **Save as my billing information** to keep the new details. **Clear billing information** removes them. Invoices that were already issued never change.
- **After paying.** The return page checks your payment with Stripe and shows "Payment received" with **Continue to your order**. If the payment is still processing, use **Check payment status**. Do not pay again.
- **Choosing a tier** shows that tier's outcome and deliverables.
- **Locked files after submission (increment 28.5).** When you submit a phase, files in that phase are marked **Locked (submitted)**. You can still view and download them, while replacing, editing, or removing them is unavailable unless the team reopens the phase or an administrator unlocks the file.

## Privacy and analytics

**Your customer ID (from increment 16).** New customers get a customer ID made of `RPCUS-`, the first three letters of your first name, the first four of your last name and eight random letters or digits, for example `RPCUS-JOHSMIT-F8DU0JR2`. Because it contains part of your name, share it only with people who need it. It does not change if you change your name. If you already had a customer ID, ReadyPackets may replace it with one in this format; your existing order numbers stay the same.

**Order numbers (from increment 08).** New order numbers are built from part of your customer ID, the first three letters of your first and last name, and the first six letters of your project name, for example `RP-JJG5-ZEUGRE-ICEQUE-001`. They appear on your orders, invoices, receipts and e-mails.

- Analytics (Microsoft Clarity and PostHog) are off by default. If ReadyPackets turns them on, they run only on the
  public privacy and terms pages and only after you accept the consent banner. They never run on sign-in, account,
  order, file, message, invoice or administration pages.
- The footer links to **Privacy** (`/privacy`) and **Terms** (`/terms`). No routes exist for those paths yet, so they
  currently show "Page not found". (A separate **Legal Policies** page at `/legal` is in progress.)
- The portal is not indexed by search engines (`robots.txt` disallows all paths).
