# Session logs

One file per working session: the prompts received, the responses given and the results, with sensitive
values redacted. Newest last.

| Date | File | Summary |
| --- | --- | --- |
| 2026-11-20 | `2026-11-20-session-01.md` | Initial secure rebuild of the customer portal platform |
| 2026-11-21 | [2026-11-21-session-01.md](2026-11-21-session-01.md) | Native automatic Ubuntu 26.04 installation |
| 2026-11-22 | [2026-11-22-session-01.md](2026-11-22-session-01.md) | Owner decisions; preview tests of P101 and referral rewards; three client fixes |
| 2026-11-22 | [2026-11-22-session-02.md](2026-11-22-session-02.md) | Increment 05: workflow export / import, cart upsell, discount codes, policy acceptance log centre |
| 2026-11-22 | [2026-11-22-session-03.md](2026-11-22-session-03.md) | Upgrade steps; authenticator setup no longer locks; redelivery decision confirmed; P101 test against the owner's webhook.site address |
| 2026-11-23 | [2026-11-23-session-01.md](2026-11-23-session-01.md) | Increment 06: recording, phase tasks, reports, sign-in bans, policies and MNDA, receipts, PWA |
| 2026-11-24 | [2026-11-24-session-01.md](2026-11-24-session-01.md) | Increment 07: phases-first workflow, statuses, progress, phase actions, alerts, Stripe completion, SAML, Microsoft 365 sync |
| 2026-11-25 | [2026-11-25-session-01.md](2026-11-25-session-01.md) | Upgrade command; increment 07.1: staff ordering handoff, visible portal switch, discount code hints, responsive and accessibility sweep |
| 2026-11-26 | [2026-11-26-session-01.md](2026-11-26-session-01.md) | Increment 07.2: update prompt, Stripe checkout diagnostics, branded invoices and receipts, signing secret validation, default workflow |
| 2026-11-26 | [2026-11-26-session-02.md](2026-11-26-session-02.md) | Upgrade command; increment 08: go-live checklist, order wizard, payment confirmation by lookup, add-on orders, billing profile, name parts, new order numbers |
| 2026-11-27 | [2026-11-27-session-01.md](2026-11-27-session-01.md) | Upgrade recovery after a mistyped confirmation; increment 09: clickable e-mail links, trash centre with restore and permanent deletion, new square logo |
| 2026-11-28 | [2026-11-28-session-01.md](2026-11-28-session-01.md) | Increment 10: status colours across every workflow, policy acknowledgement on a phase with tracked acceptance |
| 2026-11-29 | [2026-11-29-session-01.md](2026-11-29-session-01.md) | Increment 10.1: upgrade, install and uninstall confirmations ask again after a wrong answer; `EXIT` stops on purpose |
| 2026-12-04 | [2026-12-04-session-01.md](2026-12-04-session-01.md) | Increment 11: order folders set in the workflow are created in SharePoint and OneDrive when the order syncs; files go to their phase folder instead of `unphased` |
| 2026-12-04 | [2026-12-04-session-02.md](2026-12-04-session-02.md) | Increment 12: configurable welcome wizard for customers: slides, MFA set-up, policy and custom acceptances, automation actions, decline ends the session |
| 2026-12-04 | [2026-12-04-session-03.md](2026-12-04-session-03.md) | Increment 13: default order folders and subfolders, set under Integrations → Order folders, created in SharePoint or OneDrive for every order, including existing ones |
| 2026-12-05 | [2026-12-05-session-01.md](2026-12-05-session-01.md) | Purpose of workflow transitions explained; increment 14: company-branded e-mail with the logo, colours and font |
| 2026-12-05 | [2026-12-05-session-02.md](2026-12-05-session-02.md) | Stripe webhook notice answered; increment 15: order files visible through the flow, Word files over 32 KB, staff uploads, SharePoint phase folders |
| 2026-12-08 | [2026-12-08-session-01.md](2026-12-08-session-01.md) | Increment 16: customer ID built from the name (`RPCUS-` + 3 + 4 name characters + 8 random) |
| 2026-12-09 | [2026-12-09-session-01.md](2026-12-09-session-01.md) | Increment 17: e-mail codes as a second factor and a per-user verification method (app, e-mail or both) |
| 2026-12-10 | [2026-12-10-session-01.md](2026-12-10-session-01.md) | Increment 18: order flow, customer file removal, decision message, customer-ID folders; increment 19: Open SharePoint folder link, flow order for older-format workflows |
| 2026-12-11 | [2026-12-11-session-01.md](2026-12-11-session-01.md) | Upgrade stopped at the unknown-jobs check; increment 20: interrupted housekeeping jobs settle by themselves, safer upgrade on small servers |
| 2026-12-20 | [2026-12-20-session-01.md](2026-12-20-session-01.md) | Increment 21: policy centre with stamped accepted copies, one order button and customer-submitted phases, workflow restore, customer file versions, customer menu; CI client step |
| 2026-12-21 | [2026-12-21-session-01.md](2026-12-21-session-01.md) | Owner's upgrade reported; mysql2 held at 3.25.0 for an advisory; increment 22: record reconciliation for many unknown-outcome jobs at once; increment 23: customers choose their sign-in verification method at first sign-in and can change it later |
| 2026-12-23 | [2026-12-23-session-01.md](2026-12-23-session-01.md) | Increment 24 merged to `main`; increment 26 (remove a status from a draft, larger acceptance controls, cloning, phase questions, customer upload button, per-phase folder switches) merged to `main`; increment 27 contract merged; increment 25 in progress |
| 2026-12-24 | [2026-12-24-session-01.md](2026-12-24-session-01.md) | Increment 27 (admin workflow studio) merged; increment 25 (factory reset) and follow-ups (PR #102), Markdown label clean-up (PR #103), CI pre-flight retry workflow (PR #104), code-comment label sweep plus CI guard (PR #106), evening docs record (PR #105), retry log-fetch fix plus offline harness (PR #107), programme map (PR #84), increment 28 contract (PR #85), guard tidy (PR #109), `N-25db` expiry-notice test fix (PR #110), and container pre-flight retry (PR #111, early 2026-12-25 UTC) merged to `main` |
| 2026-12-25 | [2026-12-25-session-01.md](2026-12-25-session-01.md) | Docs merge record (PR #108), pre-flight retry newest-run guard (PR #113, `N-P51`), native-install cancel diagnostics and runner apt limits (PR #114, `N-P47`), second automatic pre-flight retry and digit-only job ID guard (PR #115, `N-P50`, `LD-P28`), `N-P52` refusal-rate study, and increment 28 customer workspace overhaul (PR #112) merged to `main` |
| 2026-12-27 | [2026-12-27-session-01.md](2026-12-27-session-01.md) | Increment 28.1 (order files list): flat File library with server-owned Phase and Uploaded by columns, container-width card stacking, and customer Files tab links |
| 2026-12-28 | [2026-12-28-session-01.md](2026-12-28-session-01.md) | Increment 28.2 (bulk order trash & header Trash button) and Increment 28.3 (configurable automatic mail retries, validity window, and factual expired/valid-until wording) |
