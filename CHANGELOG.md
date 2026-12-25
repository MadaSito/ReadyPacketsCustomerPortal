# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). See `docs/engineering/SDLC.md` for the release
procedure.

## Unreleased

- **Increment 28 — customer order workspace and dashboard** (PR #112, branch `feat/increment-28-customer-workspace`, merged to `main` on 2026-12-25 as `14d51ec4`, parents `fe3e5c5b` + `baacd27d`, tree `b551f505` equal to head tree; contract `docs/engineering/INCREMENT_28_CONTRACT.md` Revision 6; zero database migrations, 24 migrations `0000`–`0023` unchanged):
  - **Server (`server/modules/orders/`):** adds `orders.dashboardSummary` (`api` rate limit; strictly caller-scoped `activeCount`, `completedCount`, `needsAttentionCount`, `capped`, `upNext`, with a 500-active-order evaluation ceiling `DASHBOARD_ACTIVE_CEILING` so accounts above 500 active orders return `capped: true` and show `500+` on the dashboard, `N-28x`); adds optional `bucket` filter (`all`, `active`, `needs_attention`, `completed`, `canceled`) and `api` rate limit on `orders.list`; routes customer action-needed notices and e-mails directly to `/orders/:publicId/tasks` (`N-28j`).
  - **Client (`client/src/features/{dashboard,orders,engagement}`):** redesigned customer dashboard filtering the legacy `engagement.customer_overview` widget key (`G1`), with summary tiles (including `500+` when capped and `Unread messages` omitted/unqueried for staff viewers per `L-28n`), `upNext` card, and recent orders; `/orders` status filter chips backed by `orders.list` (`bucket`); six-tab customer order workspace (`Overview`, `Your tasks`, `Files`, `Messages`, along with `Questions & answers` and `Activity`, plus preserved sub-routes `/invoices`, `/sharing`, `/refund`, `/acceptances`) with server-owned `OrderPhaseStepper` progress, single lifted `orders.stages.workspace` query (`E5`), shared `resolveOrderCustomerActionState` for the `Your tasks` badge and `OrderNextActionBanner` (`G2`, `G8`, `R4`; `"Order complete"` gated on `order.statusKind === "terminal"` after workspace load), phase-name action buttons and headings without index prefixes (`N-28t`, `N-28u`, `N-28v`, `Q1`), calm read-only states for Viewers and Contributors (`N-28w`, `LD-28-1`, `G3`, `G7`, `G11`, `R3`), header `CustomerOrderActionButton` navigation and `#order-wizard-anchor` focus across tabs and sub-routes (`G10`), scrollable 44 px narrow-viewport tabs (`RouteTabs` `narrowMode="scroll"`, default classes byte-identical to `main`, `G5`, `R1`), mobile quick-action shortcuts (`E4`), unknown-tab fallback (`N-28c`), legacy `#order-wizard-anchor` normalization (`G6`), 44 px touch targets on account action buttons and standalone customer links (`G4`, `G9`), and unique accessible row-action names on `/messages`. Staff/admin console order workspace unchanged.
  - **Docs:** updated `CUSTOMER_GUIDE.md`, `ORDER_PHASES_HELP.md`, `STAFF_GUIDE.md`, `STATUS.md`, `APPLICATION_CONTEXT.md`, `INCREMENT_28_CONTRACT.md`, `WORKFLOW_ORDER_PROGRAMME_MAP.md`, and session logs.
  - **Verification:**
    - **Head CI at `baacd27d` (lead-verified):** 18 success, 2 skipped, 0 failure; `native-install` green on attempt 3 after refusals on attempts 1 and 2. **Engineer-reported:** both re-runs were started by the automatic retry (runs `51788466443` and `51788747898`), the first live use of the `N-P50` second retry.
    - **`main` CI at `14d51ec4` (lead-verified):** 19 success, 3 skipped, 0 failure, all attempt 1, `tests` job success. **Engineer-reported counts:** node 247 files / 3,423 passed + 4 todo, jsdom 142 files / 2,122 passed.
    - **Client maintainer (`baacd27d`, engineer-reported):** `tc`, `lint .`, full client suite 142/142 files (2,122/2,122 tests), production build, `label-guard` 0 findings, guide overlap 0/0/0/0.
    - **Security reviewer (`baacd27d`, reviewer-measured):** GO, no findings (overlap clean, 18 `client/src/features/orders` test files 413/413 passed, lint 0 on changed client files, mutation checks verified).
    - **Browser QA (tester-reported):** three passes on `35aa0bc3` (initial), `1e9e4708` (re-test), and `baacd27d` (narrow re-check) across 320 px, 768 px, and 1280 px in light and dark themes; all 15 findings `S28-1`–`S28-15` closed (fixed in PR #112, withdrawn under `LD-28-1`, or deferred to `N-28z`).
    - **Not tested:** Phase I (P101) / Phase II (P201) — queued to non-resolving example hosts, delivery simulated; real delivery, Retry and Redeliver not tested; staff dashboard order tiles (staff accounts cannot own orders); 500+ capped state and failed phase-data load in a live browser; physical devices; ~80-character phase name (designer caps labels at 60, 59 used); phase questions in the keyboard run; OS file chooser by keyboard; legacy order at `awaiting_customer`.
  - **Deferred follow-ups:** `N-28y` (non-owner waiting-reason server field in increments 30/33), `N-28z` (shared `Breadcrumbs` 44 px touch targets and `RouteTabs` `"Scroll tabs left"` / `"Scroll tabs right"` 36×44 px buttons at 320 px, deferred to the later global target-size PR alongside Button disabled-contrast), and `N-28aa` (gate order message composer on server `canPost`).
- **CI pre-flight retry second automatic re-run and digit-only job ID guard (`N-P50`, `LD-P27`, `LD-P28`)** (PR #115, merged to `main` as `fe3e5c5b`, parents `d36e1bf6` + `e6175f4d`, tree `6362b134`; 2 commits `55559ec4`, `e6175f4d`, 6 files): adds a second and last automatic pre-flight re-run after attempt 2 (at most 3 attempts; re-runs only when every failed attempt-2 job is a refusal and its attempt-1 namesake was also a refusal with complete evidence, and the newest-run guard still holds) and enforces digits-only job IDs in both the shell log-download loop and `preflight-retry-decide.mjs` (failing closed). Head CI at `e6175f4d` (lead-verified): 18 success, 2 skipped, 0 failure (`native-install` green on attempt 4 under `L-CI46`/`L-CI47`). `main` CI at `fe3e5c5b` (lead-verified): 19 success, 4 skipped, 0 failure, all attempt 1. Engineer-reported: `scripts/ci` suite 10 files / 198 passed; mutations M1–M10, W1–W6, E1, M2b (M2 equivalent), and K1–K7 all accounted for; `tc`, `lint`, and `label-guard` clean. Closes `N-P50`.
- **Native-install diagnostics on cancel and runner apt limits (`N-P47`, `LD-P26`)** (PR #114, merged to `main` as `d36e1bf6`, parents `769d5763` + `dbdf767a`, tree `a74dbd90`): runs native-install diagnostics on `failure() || cancelled()`, lists processes newest first (~60 rows, command name only), bounds each diagnostic command to 20 s, filters TCP state to apt download methods only, and prints the runner's own apt limits in one read-only line. The runner-only apt override was withdrawn under `LD-P26` after `6c41563c` showed the runner image already sets `Acquire::Retries "1"` and 15 s timeouts read after `/etc/apt/apt.conf.d/`, leaving the stall cause unknown. `main` CI at `d36e1bf6` (lead-verified): 22 success, 16 skipped, 0 failure (`native-install` green on attempt 4 after refusals on attempts 1, 2, and 3 under `L-CI44`/`L-CI45`; tests 3,392 + 4 todo, client 2,093, guard 0 findings, CodeQL 7 results / 3 accepted / 0 stale). Closes `N-P47`.
- **CI pre-flight retry newest-run guard (`N-P51`)** (PR #113, merged to `main` as `769d5763`, parents `4ca4b7d9` + `0ec9dc55`, tree `1fbf0453`; commits `775f4318`, `0ec9dc55`): fetches the latest 100 runs of the workflow by numeric workflow ID (digits checked) and re-runs nothing when a newer run exists for the same branch from any event, failing closed on missing or malformed lists (`LD-P25`). `main` CI at `769d5763`: lead-verified tests 3,386 + 4 todo, client 2,093, guard clean, CodeQL 7 results / 3 accepted / 0 stale; engineer-reported check-run count 23 success, 10 skipped, 0 failure. Closes `N-P51`.
- **Documentation record of early 2026-12-25 UTC merges** (PR #108, merged to `main` as `4ca4b7d9`, parents `f82f32aa` + `de930755`, tree `158de9b9`; 4 Markdown files): records PR #105, #107, #84, #85, #109, #110, and #111, rulings `LD-P22`–`LD-P25`, `LD-25-27`, and `L-CI39`–`L-CI42`, and refusal/stall counts. Head CI at `de930755` (lead-verified): 18 success, 2 skipped, 0 failure (`native-install` green on attempt 2 via automatic retry `51761363180`, engineer-reported). `main` CI at `4ca4b7d9` (engineer-reported from check runs and saved logs): 21 success, 6 skipped, 0 failure; `ci`, `security`, and `container` green on attempt 1 (`tests` server 245 files / 3,373 + 4 todo, client 139 files / 2,093, guard 0 findings); `native-install` `51762430485` ACME cell refused on attempt 1 and automatic attempt 2, then passed 7/7 on attempt 3 after one hand re-run under `L-CI43` (first case where one automatic retry was not enough).
- **CI pre-flight retry extended to `container` `compose-stack` (`N-P49`)** (PR #111, merged to `main` as `f82f32aa`, parents `78318e4f` + `56bcbeb3`, tree `3c373602`; 6 files, +423/−37): extends `ci-preflight-retry` to the `container` workflow's `compose-stack` job with an exact workflow-path check (no `"@"` suffix acceptance, failing closed per `LD-P25`), and updates `docs/engineering/SDLC.md`. Head CI at `56bcbeb3` (lead-verified): 18 success, 2 skipped, 0 failure. `main` CI at `f82f32aa` (lead-verified): 20 success, 3 skipped, 0 failure, `tests` job success. Engineer-reported: `tests` job server 245 files / 3,373 passed + 4 todo, client 139 files / 2,093 passed; CodeQL full analysis 7 results (0 blocking, 3 accepted by the reviewed baseline, 0 stale baseline entries); `container` and `native-install` green on attempt 1 with 0 refusals (so no live container retry has been observed yet), zero hand re-runs. Closes `N-P49`.
- **Factory reset expiry-notice test timing fix (`N-25db`)** (PR #110, merged to `main` as `78318e4f`, parents `33e7300a` + `719763a2`, tree `cee9a184`; `tests/integration/factory-reset-expiry.test.ts`, +5/−0): extends the `L-25aq` wait in `tests/integration/factory-reset-expiry.test.ts` to require `evidenceJson.notices.expired` to be a non-null object before the 100 ms idempotency sleep and post-sleep assertions, closing the `N-25db` timing window where the row could be read while the notice was still `"due"` or `"claimed"` (`LD-25-27`). Head CI at `719763a2` (lead-verified): 18 success, 2 skipped, 0 failure; engineer-reported from saved logs: `native-install` run `51747928432` attempt 1 had one pre-flight refusal (`auto-install (ubuntu-26.04-arm, with alias)`, job `159973875638`, exit 75), cleared on attempt 2 by automatic retry (`ci-preflight-retry` run `51749954262`, job `159980375777` passed in 2m25s), zero hand re-runs. Security reviewer-measured: delta read GO against `service.ts` at `0450e8f9`, overlap clean (0/0/0 at N=12/8/6), ESLint 0 on the test file. `main` CI at `78318e4f` (lead-verified): 19 success, 3 skipped, 0 failure, `tests` job success (ran 21m21s, `08:16:20Z`–`08:37:41Z`, longer than the 13 minutes reported on `07badda1`). Engineer-reported: `tests` job server 245 files / 3,359 passed + 4 todo, client 139 files / 2,093 passed; role-label guard 0 findings (2 allowed, 0 allowlist problems, 0 skipped); `native-install` 7/7 on attempt 1, 0 refusals, zero hand re-runs. Closes `N-25db`.
- **Role-label guard tidy and test clean-up** (PR #109, merged to `main` as `33e7300a`, parents `07badda1` + `2a7a2019`, tree `94650e26`; 3 files): tightens the role-label guard (`scripts/ci/label-guard.mjs` and its tests) and tidies `tests/integration/journey-factory-reset-run.test.ts`, closing `N-P46` and `N-25da`. `main` CI at `33e7300a` (lead-verified): 19 success, 2 skipped, 0 failure, including `tests` and CodeQL success. Engineer-reported: `tests` job server 245 files / 3,359 passed + 4 todo, client 139 files / 2,093 passed; CodeQL full analysis 7 results (0 blocking, 3 accepted by the reviewed baseline, 0 stale baseline entries); `native-install` 7/7 on attempt 1, 0 refusals, zero hand re-runs.
- **Increment 28 contract** (PR #85, merged to `main` as `07badda1`, parents `0450e8f9` + `8a0da543`; adds `docs/engineering/INCREMENT_28_CONTRACT.md`, +347): merges the increment 28 contract. `main` CI at `07badda1` (lead-verified): 21 success, 3 skipped, 0 failure, `tests` job success. Engineer-reported: `native-install` attempt 1 had one failed auto-install job (`ubuntu-26.04, no alias`), cleared on attempt 2 by the automatic retry, zero hand re-runs. Increment 28 build was subsequently completed and merged to `main` as `14d51ec4` via PR #112 (with `N-28u` and `N-28v` recorded in the contract by Slice 0).
- **Workflow and order programme map (increments 27 to 36)** (PR #84, merged to `main` as `0450e8f9`, parents `bd8178df` + `12d07099`, tree equal to head): merges `docs/engineering/WORKFLOW_ORDER_PROGRAMME_MAP.md` including the re-stated R11–R17 subsection (`LD-P22`), closing `N-P48`. `main` CI at `0450e8f9` (lead-verified): 20 success, 2 skipped, 0 failure, `tests` job success (completed around `07:35Z`). Engineer-reported: `native-install` attempt 1 had one pre-flight refusal on the public-certificate auto-install job (exit 75), cleared by the automatic retry (retry run `51746097774`; later retry event `51747480733` skipped), zero hand re-runs.
- **CI pre-flight retry log-fetch fix and offline harness** (PR #107, merged to `main` as `bd8178df`, parents `5fcb284c` + `bc3a3e2a`; 7 files, +475/−9 against `5fcb284c`): updates the single job-log fetch to pass `--allow-escape-sequences`, has the decision script open log files directly without a separate existence check (`ENOENT` is skipped; other I/O errors halt the run), adds a raw-format log fixture and an offline step harness using a default-deny `gh` stub that cannot perform write calls, and adds tests pinning the workflow step's commands. Head CI (lead-verified): 18 success, 2 skipped, 0 failure; `native-install` passed across three attempts (attempt 1: three pre-flight refusals plus one cell cancelled at the 50-minute job timeout during a slow package download; attempt 2 hand re-run: three passed and one refused again; attempt 3 one-off hand re-run of that single job: passed; all failure logs saved, engineer-reported). `main` CI at `bd8178df` (lead-verified): 21 check runs — 19 success, 2 skipped, 0 failure, all attempt 1 (`native-install` 7/7 with no refusal); engineer-reported from saved logs: tests job server 245 files / 3,350 passed + 4 todo, client 139 files / 2,093 passed; role-label guard 0 findings; CodeQL gate 7 results (0 blocking, 3 accepted by the reviewed baseline, 0 stale). First live exercise: on PR #85 `8a0da543` (`native-install` run `51740727663`, lead-verified), attempt 1 had two pre-flight failures (`no-alias` x64 and `89c5cb8` x64), retry run `51741245142` succeeded and re-ran only those two jobs on attempt 2 (`no-alias` passed, `89c5cb8` x64 failed again in the same step, and second retry run `51741564829` was skipped because the run was no longer on attempt 1); on PR #84 `12d07099` (run `51740636577`, lead-verified), attempt 1 had three pre-flight failures (`89c5cb8` arm64, `no-alias` x64, `f251a10` arm64) and retry run `51741948404` succeeded and started attempt 2 with only those three jobs. Engineer-reported from saved logs: each failed job carried the refusal text, marker line, and exit 75, both retry logs listed the jobs as eligible and ended `rerun=failed-jobs`, PR #84 attempt 2 passed 3/3 (run 7/7, retry run `51742224046` skipped), and PR #85 attempt 3 (one hand re-run of `89c5cb8` x64) passed (run 7/7). Observed limits: a run mixing pre-flight refusals with another failure kind re-runs only one job and needs a manual re-run for the remainder; the retry listens to `native-install` only (lead-verified from the workflow file on `main`), so the `container` workflow's `compose-stack` job is not retried when it hits the same port refusal (seen on PR #84 `525e02b2`, run `51739228519`, attempt 1, no retry run created). Follow-ups: `N-P47` (package-download stall timeout in install tests; harness-only options to weigh), `N-P49` (proposal to extend the retry to `compose-stack`), `N-P50` (proposal to weigh a bounded second automatic retry).
- **Documentation record of evening merges** (PR #105, merged to `main` as `5fcb284c`, parents `dfa32b8f` + `e4b62733`; tree equal to `e4b62733`): records PR #102, PR #103, PR #104, and PR #106, runner pre-flight refusal counts, open follow-ups, and the owner server note across `CHANGELOG.md`, `STATUS.md`, and the session log. Head CI (lead-verified): 18 success, 2 skipped, 0 failure, with `native-install` green on attempt 2 after one pre-flight refusal on attempt 1 (log saved, engineer-reported). `main` CI at `5fcb284c` (lead-verified): 19 success, 4 skipped, 0 failure, all attempt 1; engineer-reported from saved logs: tests job server 3,321 passed + 4 todo, client 2,093 passed.
- **Code-comment label sweep and role-label CI guard** (PR #106, merged to `main` as `dfa32b8f`, parents `dbb51c36` + `d74ff410`; tree equal to `d74ff410`): 11 commits across 364 files covering the comment-only label sweep plus one ruled test rename, and adding `scripts/ci/label-guard.mjs` with the CI step **Role labels in tracked files** in the static job; includes `d74ff410` fixing a CodeQL `js/file-system-race` finding on the guard script by opening once and running `fstat` and reads on the descriptor. Head CI (lead-verified): 18 success, 2 skipped, 0 failure, with `native-install` green on attempt 2 after one hand re-run of a pre-flight refusal (the retry workflow's first live miss and the operator-caused attempt 2 are tracked in PR #107). `main` CI at `dfa32b8f` (lead-verified): 21 check runs — 19 success, 2 skipped (Dependency review; pre-flight refusal retry, skipped because nothing failed), 0 failure, all attempt 1 (`native-install` 7/7 with no refusal); engineer-reported from saved logs: tests job server 244 files / 3,321 passed + 4 todo, client 139 files / 2,093 passed; role-label guard 0 findings, 2 allowed, 0 allowlist problems, 0 skipped; CodeQL gate 7 results (0 blocking at or above security-severity 7.0, 3 accepted by the reviewed baseline, 0 stale baseline entries). Guard limits: does not catch double spaces or phrases split over two or more line breaks, and area words may need an allowlist line; follow-ups `N-P46` and `N-25da`.
- **Factory reset follow-ups** (PR #102, merged to `main` as `9a985f5e`, parents `ed33d543` + `d0755b17`): refuses any settings family over 20,000 rows at preview and confirm (with a run-time guard that deletes zero rows and states honestly whether earlier steps erased data); a scheduled reset made unstartable by an upgrade explains why, hides **Start**, and can be cancelled after its waiting window; adds a visible hint under the disabled **Schedule factory reset** button; bounds the audit seal lock wait to 10 s and always resets the session timeout to the server default; includes the mail setup notice on configuration reset only when mail settings were cleared; includes a tests-only commit (`d0755b17`) pinning seven mutation cases. Reviewer-measured go at `8b8e7d31` and delta check at `d0755b17`; `main` CI: 18 success, 1 skipped, 1 failure (lead-verified); cause: runner pre-flight refusal, exit 75, on the `f251a10` x64 upgrade cell (engineer-reported from the saved log), accepted because the tree was identical to the green PR head; tests job (engineer-reported): server 3,267 + 4 todo, client 2,093. Not tested: live server, full admin page around the hint, 200% text zoom, screen readers, real production delivery after a reset, off-server backup copies.
- **Repository documentation clean-up** (PR #103, merged to `main` as `60e4bf90`): removed internal role labels across 124 Markdown files (git history not rewritten). `main` CI (lead-verified): 19 success, 1 skipped, 0 failure.
- **CI pre-flight retry** (PR #104, merged to `main` as `dbb51c36`, parents `60e4bf90` + `34f7e9c9`): adds one automatic re-run on attempt 1 only for native-install jobs whose pre-flight step exits 75 with the marker line in a complete log (Actions-run management token only, no checkout, forks and Dependabot skipped, fails closed on missing or malformed inputs; second refusal stays red). PR CI: 18 success, 2 skipped, 0 failure (lead-verified), with both `89c5cb8` upgrade cells green on attempt 2 (lead-verified) after runner pre-flight refusals, exit 75, on attempt 1 (engineer-reported from the saved logs). Security reviewer read: no blocking finding; three notes fixed before merge. `main` CI (lead-verified): 19 success, 2 skipped (including the retry job itself because the install run succeeded), 0 failure; tests job (engineer-reported): server 3,296 + 4 todo, client 2,093. Trigger wiring ran live on four subsequent refusal runs before PR #107, all returning `rerun=none` because of the log-fetch issue fixed in PR #107; the fixed re-run path was then exercised live on PR #85 `8a0da543` and PR #84 `12d07099` (see the PR #107 entry above).
- **Upgrade guide** (docs): [UPGRADE.md](docs/operations/UPGRADE.md) now runs every `git` command for the root-owned `/opt/readypackets-src` with `sudo`. Before, `TARGET_SHA` stayed empty for a non-root user and `deploy/upgrade.sh` stopped with its usage text (exit 64) without changing anything. New sections: **Did the upgrade apply?** and **After upgrading to increment 18** (phases workflow needed for the new customer flow). The Docker README update hint uses `sudo git` too. The guide also explains the **Unknown outcome** jobs gate that stopped an increment 18 upgrade, and how to reconcile them in **Jobs** before upgrading again.
- **CI** (PR #56, `8f1464c6`): the native install preparation names the runner's own `outbound-proxy` listener and exits 75 instead of reporting a port conflict.
- **Tests** (PR #60, `b634f2b4`, merged as `03d72307`): the promo-code uniform-message test waits for the focus. It had failed once on PR #59 (tests job 149702598938; the re-run 149709614105 passed). PR #59 (increment 19 merge record) was merged as `7ebd6530`.

## Increment 21 — policy centre, clearer order flow, workflow restore, file versions, customer menu

Owner's requests in the session of 2026-12-20, restated in the [contract](docs/engineering/INCREMENT_21_CONTRACT.md) (section 0). See the [session log](docs/session-logs/2026-12-20-session-01.md). Draft PR #66, branch `feat/increment-21-policies-order-flow`; code head `1334df96`. Migrations `0017`, `0018` and `0019` (20 applied after the upgrade).

- **Orders already in progress (upgrade note):** a customer can no longer leave a phase your team reviews before the team accepts it, on older workflow versions too; cancel stays available (`db450e3d`, `377bab37`).
- **One order button** (`db450e3d`, `9a621985`, `cf12fc76`): **Start order**, **Continue order**, **Open order** or **View order** on the orders list, dashboard and order header; `orders.start` (owner only, idempotent, audited `order.customer_started`). "Finish order" is never shown to customers; a single forward step uses system wording.
- **Phase completion** (`db450e3d`, `377bab37`, `9a621985`): **When the customer submits**, with **A team member accepts it** or **Accepted automatically when submitted**; publishing refuses automatic acceptance without a customer status change into the next phase.
- **Restore a workflow version** (`db450e3d`, `9a621985`): **Restore this version** creates a draft; publishing needs step-up and creates a new version; orders are not moved.
- **File versions** (`58c7a34c`, `e3489748`, `d5367764`, `13545617`, `71b31895`, `48a976d6`): staff choose which version the customer sees on replace or edit, or later with **Show this version to the customer**; one shared customer filter on every read path.
- **Policy centre** (`43940eb1`, `1b162dfc`, `f3e0dbe3`, `850630d5`, `2ec52029`, `8ace7a32`, `48a976d6`): **Add policies from files** (up to 50 files, drafts only); stamped accepted copies with signature block, copy sequence and staff history; **Business time zone**; `/terms` from the published `terms-of-use` policy; integrity failure raises a `compliance` operational alert (`c903c6b8`, `3bfe5b80`, `a5456368`, `eaa7282f`).
- **Customer menu** (`fba7f2d8`, `71c5e956`, `2f03a3de`): administrators hide menu items (cosmetic only); My orders, Settings and Security are always shown. **Messages** is hidden by default (the owner's "messaging button"); an installation that already saved the customer menu keeps its choice (see [UPGRADE](docs/operations/UPGRADE.md#increment-21-migrations-0017-0018-and-0019)).
- **Older-format orders** (`86418850`, `76405340`): fixed a pre-existing dead end (present before this increment, at `a853de0f` and `3d314197`). An order on a workflow without phases (the shipped default, versions pinned before increment 07, or an imported format 1 or 2 export) waiting for the customer's decision showed no choices; the customer now gets its status choices with any requirements shown once.
- **Locked phase waiting for review** (`4302201d`, `435aadbd`): fixed a pre-existing dead end (present on `main` at `a853de0f`). When a phase locks on submit and its review status carries a customer acknowledgement, the customer was told nothing was needed and staff could not move the order on; the customer now sees **Read and accept** on the submitted or locked phase.
- **Print** (`1c2e8a5d`, `6eb30379`, `1334df96`): **Print or save as PDF** of an accepted copy prints only the copy; needs a current browser (Chrome or Edge 105+, Safari 15.4+, Firefox 121+).
- **Fixes after the click-through pass** (`cdef1701`, `19330ecd`, `a9a97aa3`, `ec6f5ab3`, `1ea1dedd`, `50ff5bed`, `87e32d7d`, `b6bd9129`, `721953be`, `0f24cb87`, `1f754df9`, `ccb042e4`, `2ab56fb9`): an accept always stands; the order moves by itself only when the customer has exactly one way on into the next phase, otherwise **Your decision is needed** offers the choices; **Request changes** reopens an unlocked phase for the customer, while a locked phase waits for an administrator (**Administrator reopen needed**); the editor reads **After the customer submits** with **Don't lock the phase** / **Lock the phase**; an upload never takes away the version a customer sees, staff-only files offer no customer-version choice, and showing a staff-only version asks for confirmation first.
- **Migrations:** `0017_increment_21` (`cbff82c4`, additive), `0018_increment_21_alert_source` (`3bfe5b80`, alert source enum gains `compliance`), `0019_increment_21_copy_sequence` (`1df104b2`, copy `sequence` and `method`; the new unique index is added before the old one is dropped, because the other order fails with MySQL error 1553).
- **CI** (`a52f31e1`): the client (jsdom) test step now also runs when the server test step fails, so both sets of failures are reported in one run. Before, it was skipped, and on this branch it had never completed in CI until `a52f31e1`.
- **Tests:** integration journeys for Start order, customer phases, restore, file versions and stamped copies (`29da81dd`, `839e954f`, `77ab29ae`, `98d5dea0`); isolation probes for `orders.start` and `compliance.policies.myAcceptedCopy` (`3e5ca8fc`); public bootstrap key contract (`01d53255`).
- **Docs:** ADMIN_GUIDE (increment 21 section, F12 wording), CUSTOMER_GUIDE (what's new, file versions), ORDER_PHASES_HELP, UPGRADE ([Increment 21](docs/operations/UPGRADE.md#increment-21-migrations-0017-0018-and-0019), R12a first), contract corrections, portable records limitation, [live QA record](docs/verification/INCREMENT_21_LIVE_QA.md), STATUS, APPLICATION_CONTEXT, session log.
- **Known limits:** policy text is not part of the release; labels typed on the owner's installation stay until renamed; older and imported acceptances and per-order acknowledgements have no stamped copy, and copies are not exported; slot and task files always show the updated version; a customer upload or document requirement on the review status of a locked phase is still not shown to the customer (staff move the order on with **Accept submission** on the current phase, after which the customer is shown the item; **Waive** exists only on orders without phases); hiding **Messages** only takes it out of the menus, the page still opens by link and the dashboard keeps its **Messages & support** card (**Open messages**).
- **Verification (engineer-reported):** live QA 13 of 13 cases passed at `1334df96`; not tested: Safari and Firefox, physical phones, screen readers, a live summer-time stamp, outbound e-mail and webhooks. CI on `a52f31e1` and `6eb30379`: all jobs passed (one known runner exit 75 re-run on `6eb30379`). Final code head `435aadbd` (tree `baecb62d`): the final clicked pass on that tree passed every case, including cases 8, 9, a, b, e, f, 6 and 11, the case 8 fix, older-format orders brought in with **Import**, and **Messages** hidden by default ([live QA record](docs/verification/INCREMENT_21_LIVE_QA.md#on-the-final-head)). CI on `435aadbd`: 16 success, 2 skipped, 0 failure, no re-runs; server 210 files, 2,734 tests passed and 4 todo; client 133 files, 1,916 passed. Source review (security reviewer, no tests run): no open findings. Not merged at this commit.
- **Merged:** PR #66 as `964e31d5` (merge commit, parents `a853de0f` and `6ecab943`, tree `5e1505be` as on `6ecab943`) from head `6ecab943`, with "MERGE AUTHORISED 6ecab943…" from the lead. PR CI on `6ecab943`: 18 runs, 16 success, 2 skipped, 0 failure (lead-verified). CI on `main` at `964e31d5`: 18 runs; the job "upgrade from f251a10" stopped with the known runner exit 75 in "Make the runner look like a new server" and was re-run once (`gh run rerun --failed`, which also re-ran the four other native-install jobs of that run, all passed); final 17 success, 1 skipped (Dependency review), 0 failure.

## Increment 20 — interrupted housekeeping jobs and the upgrade gate

Prompted by the owner's upgrade of 2026-12-11 (about 3:49 AM EST), which stopped at the unknown-jobs check. See the [session log](docs/session-logs/2026-12-11-session-01.md). PR #61, branch `feat/increment-20-job-interruptions`; contract `docs/engineering/INCREMENT_20_CONTRACT.md` (`e26b3d60`, `b5d6ef92`, `fa1fc5b6`, amendment 1 `1ea181ae`, amendment 2 R9b). No migration and no schema change; 17 migrations stay applied.

- **Interrupted housekeeping settles by itself** (`e135a327`, `3ca15c86`): a scheduled run of one of ten database-only housekeeping jobs (`audit.chain.seal`, `audit.chain.sweep`, `audit.checkpoint.create`, `audit.retention.run`, `security.correlation.run`, `http.rate_limit.cleanup`, `protection.cleanup`, `protection.signin_bans.cleanup`, `orders.increment07.startup`, `backup.remote_copy.sweep`) that is interrupted by a worker stop, a lost or expired lease, an interrupted settlement, a transient MySQL error (deadlock, lock wait timeout, lost connection, query timeout) or the engine's own stop signal is settled as **Failed** (`JOB_INTERRUPTED_SUPERSEDED`) instead of **Unknown outcome**. It is not run again; the next scheduled run does the work. Every other error, every other job type and every run started by hand keep today's **Unknown outcome**. No job type's retry setting changed.
- **A scheduled job is not completing** (`e135a327`; client `5ddb7add`, `e6bd2180`): after 3 runs in a row of one of those schedules that did not complete, a callout appears on **Jobs** and **Maintenance**; it clears when a run completes. The reason line "Interrupted; the next scheduled run does this work" shows under Status and in the job's **Reason** row.
- **Audit and SIEM** (`58bca9e1`, `0e3a6e5a`): `job.interrupted.superseded` (WARN), `job.interrupted.superseded.ongoing` (WARN, at most one per schedule per 60 minutes), `job.schedule.not_completing` (ERROR) and `job.schedule.recovered` (INFO), with closed vocabularies and numbers only.
- **Upgrade script** (`d07f5efb`, `8a4e2347`): the unknown-jobs check now also runs before the build (three checks in all) and lists the job types with counts; type names that are not plain identifiers are counted as `(unrecognised type)` and never printed. The build runs at a lower CPU priority, with an out-of-memory preference and, with swap, a memory ceiling; if systemd refuses these settings, a one-line notice is printed and the build keeps its full sandbox. One swap information line and a low-memory warning (not a gate). `--yes` is unchanged; no check was relaxed; the script never switches maintenance itself.
- **CI** (`d07f5efb`, `8a4e2347`): a build-unit probe on the native install runners (priority and sandbox read back with `systemctl show`, and a forced fallback); upgrade cases with synthetic unknown rows before and during the build.
- **Docs:** UPGRADE (start maintenance first, the three checks, "Add swap on a small server", what "swap: 0B" means, the [Increment 20 section](docs/operations/UPGRADE.md#increment-20-no-migration) with known limits), BACKUP_AND_RESTORE (unit name `readypackets-portal.service`; unknown jobs after a restore), Docker README (known limit), ADMIN_GUIDE, LOGGING_AND_AUDIT.
- **Known limits:** attempts that were unknown before the upgrade stay unknown and are reconciled one by one (also needed before the upgrade TO increment 20); the Docker update path has no unknown-jobs gate, no drain check and no pre-upgrade backup; only the engine's own lease-lost error passed on unchanged counts as an engine stop; the audit retention history can show an interrupted run as "running"; the I/O priority is best effort; the audit centre's external export does not type-check the new numeric keys (SIEM delivery does).
- **Verification:** Lead code review at `0e3a6e5a` (source reading): no open High, Medium or Low. Live QA by observability maintainer at `0e3a6e5a` in an isolated sandbox installation upgraded from `03d72307` (local SIEM collector, headless Chromium at 1440 and 320 px): cases 1–7 passed; case 8 (R9b) in part, the worker-stop abort window live, the heartbeat-failure and thrown abort-reason paths by unit tests only. The deploy changes were exercised only in CI. CI on `0e3a6e5a`: 16 success, 2 skipped, 0 failure, no re-runs. Not tested: the owner's server, a real low-memory server, a real SIEM, Safari, phones, screen readers.
- **Merged:** PR #61 as `b4d7b86c` (merge commit) from head `d90c14a0`; PR CI 18 runs, 16 success, 2 skipped, 0 failure (read by the lead); CI on `main` 17 success, 1 skipped, 0 failure, no re-runs.

## Increment 19 — Open SharePoint folder link; flow order for older-format workflows

Requested by the owner on 2026-12-10 at 8:05 PM EST. See the [session log](docs/session-logs/2026-12-10-session-01.md#increment-19). PR #58, branch `feat/increment-19-sharepoint-folder-link`; contract `docs/engineering/INCREMENT_19_CONTRACT.md` (3ae9f34f, lead decisions H1–H5 39ae1f74, security design review DL1–DL4 af55cf1a). No database migration.

- **Open SharePoint folder** (server 0e69d808, cb60aca4; client 1265db9c, 107f2bd9; docs c95d2c60): administrators and staff with `orders.read_all` and `files.manage` can open an order's own folder in SharePoint or OneDrive from the order header (main folder) and from the **SharePoint sync** tab (every folder, folder-only libraries labelled). **Find SharePoint folder** asks Microsoft 365 for the folder's address; it becomes the link **Open SharePoint folder**, which opens in a new tab and lasts 5 minutes or until you leave the page. Nothing is shown to customers. The portal never creates sharing links or changes permissions, and never stores, logs or audits the address. The address is checked against the connection's site and library; any other address is refused. Limits: 30 a minute per person and 30 a minute per connection; when Microsoft 365 asks to slow down (429 or 503), the portal makes no further lookup on that connection for the time it gives (5 s to 5 minutes, 30 s by default) and the button says how long to wait. See [Open SharePoint folder](docs/guides/ADMIN_GUIDE.md#open-sharepoint-folder-increment-19).
- **Audit and SIEM** (cb29621a): `storage.order_folder.link_issued` with `route`, `library_kind` and the reason on failure; mapped in the SIEM catalogue.
- **Flow order for older-format workflows** (d30b4f7d, 0aa96fb3): workflows in the old format with phases now show their steps in flow order: a status outside every phase appears at its own position (for example, Submitted first) instead of after all phases. Phases are also shown in the order their first status appears in the flow. The next-phase name no longer points at a closing status (Completed, Canceled): at the last working phase and once completed, the customer sees **Finish order**. Existing orders whose stored progress was over-counted keep that percentage until the order moves far enough for its real progress to pass it (the percentage never goes down); the steps and the next-phase wording are correct straight away. Phase-based workflows converted from the old format before this release keep the order they were saved with until an administrator reorders their phases. See [UPGRADE.md](docs/operations/UPGRADE.md#increment-19-no-migration) for edge cases.
- **Tests:** unit tests for the address check, budgets, ordering and errors (`server/modules/storage/orderFolderLinks.test.ts`); integration journey over HTTP (550063a2, c640293d; `tests/integration/journey-folder-link.test.ts`, 9 tests); client tests (`client/src/features/storage/orderSharePointFolderLink.test.tsx`).
- **Upgrade notes:** the increment 18 rollback note in [UPGRADE.md](docs/operations/UPGRADE.md#increment-18-and-migration-0016) now says what `deploy/upgrade.sh` leaves behind when it stops, and when a code-only rollback is not supported.
- **Verification:** Live QA by observability maintainer at `cb29621a` (`c640293d` adds tests only): 8 cases passed, no defects, on a fresh local database with a production-profile build behind local HTTPS, a fake Microsoft Graph and headless Chromium with axe; upgrade from `main` `8b922a92` with 5 seeded orders passed (reported by the engineer, not independently verified). Integration journey `journey-folder-link.test.ts` 9/9 at `c640293d`, lint 0 findings, type-check clean (delivery maintainer); the drive-lookup 503 test fails at `107f2bd9` and passes from `cb60aca4`. Assurance maintainer reported `shared/workflowStages` and orders tests 403/403 at `0aa96fb3` (reported by the engineers, not independently verified). CI on `c640293d` as read by delivery maintainer: 18 runs, 16 success, 2 skipped (SBOM, Dependency review), 0 failure, no re-runs. CI on the docs commit is recorded in the PR #58 merge record. Not tested by QA: real Microsoft 365; an order with both phase files and order files folders in the browser (unit tests and integration test 3 only); the real 5-minute lifetime on the wall clock (the clock was moved forward).
- **SIEM projection (SX1, e3916943):** `route` and `library_kind` are forwarded only with their closed values; `api.request.*` route templates stay withheld.
- **Merged:** PR #58 as `aada543c` (merge commit) from head `e3916943`; PR CI 18 runs, 16 success, 2 skipped, 0 failure (read by the lead).
- **Open items:** on older-format (format 2) workflows the stepper lists **Canceled** as a trailing step (pre-existing); over-counted stored progress was not recalculated; the two-folder case (phase files and order files on one order) and real Microsoft 365 were not tested in a browser.

## Increment 18 — order flow, file removal, phase messages, SharePoint folder names

Requested by the owner on 2026-12-10 (message 56). See the [session log](docs/session-logs/2026-12-10-session-01.md). Merged as PR #54, merge commit `1632e97`, branch `feat/increment-18-order-flow`; contract `docs/engineering/INCREMENT_18_CONTRACT.md` (cfca54e7, R11 amended 111eba70, security amendments R26–R31 c224a1c5).

- **Sign-in page** (ba11b102): "New to ReadyPackets?" is larger, and **Create an account** is a full-width outlined button below the sign-in card.
- **Phase steps** (711e9d48): Questions, Upload documents, Record or upload audio, then one last step, **Review and accept** (when the phase asks for an acknowledgement) or **Review and submit**. Phase instructions and files from our team are in an overview at the top of the phase.
- **Customers can remove their own files** (083356eb, daba7a3b, 5aa2372f; client 407d17e8, 6a2f8cac) before they submit a phase: on the documents step, the audio step, the last step and the order's **Files** tab. Format 3 workflows only; uploader only; not files from an earlier submission; 20 per user per minute; per order 50 files or 2 GiB not yet purged. Soft delete under the file retention; staff see **Removed by customer** and can restore. Copies already in SharePoint or OneDrive are kept. Removal records are deleted with the file's retention purge, the order purge and customer erasure.
- **Button wording** (ea82a514, 711e9d48, 89271f35): **Finish order** only on the last phase; otherwise **Continue to the next phase**, or **Submit phase N** when our team reviews first. Entry points read **Open phase N: <phase label>**. Format 1/2 transition labels written by an administrator stay as written.
- **Files for each phase** (7914dfa0): at the top of the phase, in the **Your decision is needed** notice, and in **Order details → Files** with the current phase first.
- **Custom decision message** (71eecfd5, 7914dfa0): an optional plain-text message per phase (up to 1,000 characters) in the workflow designer; applies to orders on a newly published workflow version. Workflow transfer writes format 5 when a phase has one; import accepts 1–5.
- **SharePoint and OneDrive order folders** (20986433, 46ce7578, 319e3c1d, ec7edf9c, a506b512, 29f1279d, ee8d2644, 2940e6c6, e690755e, 3ec1c84e; docs 321fd4fa): new orders get one folder tree named by customer ID, `customers/<customer ID>/orders/<order reference>`; no empty second tree. Customer IDs that can't be a folder name (for example `CON`) are refused. Administrator action **Use customer-ID folders for existing orders** with a paged list of earlier folders. Nothing in Microsoft 365 is moved, renamed or deleted.
- **What is still needed** (b85c1702): when the server refuses to move on because something is missing (`REQUIREMENTS_UNMET`), the customer now sees an alert listing the missing items with buttons that jump to their step, and the last step shows "Still needed before you continue". Before, the refusal was not shown (since increments 07 and 10). The confirmation dialog states the lock sentence once.
- **Readable upload boxes** (6b2fe73d): a disabled upload box keeps its hint text at AA contrast (it was dimmed to 3.36:1 since 2026-11-20).
- **Audit and SIEM** (75bc3a77, 85bb836f): `file.removed` customer attributes and `storage.file_sync.root_layout_switched` are mapped; audit filter for order folders.
- **Database:** migration `0016_increment_18.sql` (d83907e0), additive.
- **Tests:** integration journeys and isolation probe (f1267489, 7a429d13, 9803851e, 60e1ef28); retention test schema (438cd069).
- **Merge record:** the customer guide's lock-dialog sentence now matches the portal; `server/modules/portable/API.md` notes that `order_file_customer_removals` is not exported. CI on the final head `9a8e2d7d` passed (16 success, 2 skipped, read by the lead) after two runner-caused failures of one upgrade job; CI on the merge commit: 18 runs, 17 success, 1 skipped (Dependency review), 0 failure, as read by delivery maintainer (the lead reads it again before this merge record is merged).
- **Verification:** live QA by the QA engineer passed after the two fixes above (engineer-reported); security source review: no open High or Medium issue at b85c1702 (engineer-reported); not verified against real Microsoft 365. See the [session log](docs/session-logs/2026-12-10-session-01.md#verification) for what is lead-verified, engineer-reported and not verified.

## Increment 17 — e-mail codes as a second factor

Requested by the owner on 2026-12-09 (message 52). See the [session log](docs/session-logs/2026-12-09-session-01.md). Draft PR #51, branch `feat/increment-17-email-mfa`; contract `docs/engineering/INCREMENT_17_CONTRACT.md` (D1–D11, revisions 1–5, R1–R23).
<!-- Commits from git log on feat/increment-17-email-mfa; verification as recorded by the lead. Code final: 460639df; merged as 4be7480. -->
- **Database migration** `0015_increment_17` (`de3bc424`, `9aff7bab`): additive columns on `users`, `user_sessions` and `assurance_accounts`, one new table `assurance_email_codes` (keyed hashes only, never a code), and a one-time marking of sessions and step-ups already verified before the upgrade as strong. No account's method changes.
- **Verification method per user** (`55fa7141`, `c18168b9`, `b4df11db`, `7c9cb03b`, `c3b73fd4`): **Authenticator app (QR code)** (default, unchanged), **E-mail code**, or **Authenticator app or e-mail code**. Set by an administrator on the customer's **Credentials** tab or in **Staff**. Any change signs the user out everywhere; a change to **E-mail code** removes the app, passkeys and recovery codes.
- **Administrators and single-sign-on accounts** always use an app or passkey. An account that has ever been set to e-mail codes (E-mail code, or Authenticator app or e-mail code) can never be made an administrator, even if no code was ever used; such an account also cannot administer other users' credentials (R19–R21).
- **E-mail code** (`c3b73fd4`, `b97f3df4`): 6 digits, 10 minutes, single use, newest code only, 5 tries; resend after 60 s, 5 per 15 minutes, 20 per day; 30 wrong codes per day and growing waits from the tenth wrong code in a row. Local password sign-in and step-up only.
- **Mail** (`b97f3df4`, `831eb202`): a single guarded hand-off; no hand-off to the SMTP or Microsoft Graph route starts after a code has expired. E-mail methods are refused until security mail is ready (template, sender, a ready route, not capture mode).
- **Locked template** (`f02e2da4`): `auth.mfa_email_code` cannot be customised, previewed, test-sent or used by automations.
- **Default for new customers** (`c18168b9`, `7c9cb03b`; console `dc4bedc0`): **Settings → Sign-in verification**, administrators only, step-up.
- **Console and portal** (`60059d2a`, `cbb6a806`, `dc4bedc0`, `7032f342`, `2f63cc6f`, `80da311b`): e-mail code panel at sign-in and step-up, **Verification method** card and **Change verification method** dialog, settings page; welcome wizard shows an information step for e-mail methods (`b3b5802a`, `bc373bee`).
- **Audit, SIEM, logs** (`dffed7a5`, `deac1e6d`, `91da06e8`): `auth.email_code.*`, `admin.user.mfa_method_changed`, `admin.settings.mfa_default_changed`; one-time-code redaction and leak guards; MFA-failure correlation.
- **Portable transfer** (`792b1ec6`): carries the method; codes and proofs are never exported.
- **Tests and CI fixes** (`f86a1b15`, `eb3e4b0f`, `dff5e235`, `69a791c7`, `460639df`): fakes and fixtures aligned with increment 17; one real defect fixed (`sessions_revoked` dropped from audit counts by a new redaction pattern).
- **Verification:** Lead-verified: the commits are present on GitHub; code and tests last changed at `460639df`; the lead read the GitHub check runs for `460639df` through the public API (16 success, 2 skipped: Dependency review, SBOM); later commits on the branch are documentation only; the merge record PR states the final head and its CI. Engineer-reported, not re-run by the lead: live browser QA at `69a791c7` (scenarios a–n pass, 0 defects, no clear-text code found), full server run on `460639df` (187 files, 2,466 passed, 4 todo), and the security review (source inspection only; no open High or Medium at `69a791c7`). Not verified: Real Microsoft 365 or other real mail providers, real inbox arrival times, the owner's server, Safari, iOS, Android, screen readers, a live external SIEM receiver, a live Entra or SAML identity provider, the rollback note in UPGRADE. The hosted preview was not rebuilt for this increment. The lead's own local clean-export checks and browser pass were not possible in this increment. Known issue (pre-existing): `page-has-heading-one` on the step-up gate screen; fix PR to follow.
- **Honest limits:** e-mail codes are weaker than an authenticator app; "Authenticator app or e-mail code" is as weak as e-mail against someone who controls the mailbox; if outgoing mail is down, e-mail-only users cannot sign in; a working mail route is required before anyone is set to e-mail codes.
- **PR and merge commit:** PR #51, merged to `main` as `4be7480` on 2026-12-09. Final head `b305605d` (code and tests final at `460639df`; `e674f108` and `b305605d` documentation only). The lead read the check runs for `b305605d`: 16 success, 2 skipped (Dependency review, SBOM); and for `460639df`: 16 success, 2 skipped (Dependency review, SBOM).
- **Fixed (pre-existing, not introduced by increment 17):** the step-up "Verification required" gate screen had no page heading (axe `page-has-heading-one`). PR #53 (`fix(a11y): page heading on early-return gate, loading and error states`, branch `fix/step-up-gate-heading`), merged to `main` as `b431f817` (`b431f8172a65a54419772f6871ecc4d7802a65d9`), head `28718e66`, 6 client files. Lead-verified: check runs at `28718e66` (16 success, 2 skipped: Dependency review, SBOM) and the 6 changed files. Engineer-reported (not independently verified): live re-check at `28718e66`, 12 of 12 screen states pass at 1280 and 320 px (exactly one h1, 0 axe violations, 0 px overflow), including the step-up gate on `/admin/email-templates/auth.mfa_email_code` before and after step-up; client suite 122 files, 1,810 tests.
- **Go-live row MFA-02:** passed in live QA at `69a791c7`, reported by observability maintainer (not independently verified). Caution: the default for new customers can be set to e-mail codes while mail is not ready (contract R14); new customers created then see e-mail as unavailable at sign-in until mail works.
- **Follow-ups:** optional mail-readiness warning on the **Sign-in verification** settings page; intermittent focus-timing failure at `promoCode.test.tsx:132` (pre-existing on `main`).

## Increment 16 — customer ID built from the name

Requested by the owner on 2026-12-08 (message 50). See the [session log](docs/session-logs/2026-12-08-session-01.md).
<!-- Commits from git log on feat/increment-16-customer-id-format; verification as recorded by the lead. Final code: 068e324. -->
- **Database migration** `0014_increment_16` (`d3c587f`, 1 statement), additive only: `orders.owner_ref_history_id`, nullable, no backfill. Each new order records which customer ID applies to it (helpers `a790b7e`, `31a7a28`). Existing orders are not rewritten. After the upgrade, 15 migrations are recorded as applied (`0000` to `0014`). See [UPGRADE.md](docs/operations/UPGRADE.md#increment-16-and-migration-0014).
- **New customer ID format** (`7f0c9f9`; samples `b2496b4`): a new customer gets `RPCUS-` + the first 3 characters of the first name + the first 4 of the last name + `-` + 8 random characters `0`–`9` and `A`–`Z`, for example `RPCUS-JOHSMIT-F8DU0JR2` for John Smithsonville. Accents are removed and short names are padded with `X` ("Li Wu" gives `RPCUS-LIXWUXX-…`). The ID contains part of the customer's name.
- **The ID never changes by itself.** A later name change keeps the ID. Existing customers keep their current ID; nothing is renumbered.
- **Generate from name for one existing customer** (`7f0c9f9`, `8581033`; console `9349c52`): an administrator can ask for a new-format ID built from the customer's current name, then save it through the existing change of customer ID (step-up, audit, history). Order numbers and SharePoint or OneDrive folders already created keep the old ID.
- **Convert all customers at once** (owner's message 51; `e708de4`, `8581033`; console `9349c52`, `c77710c`, `5a70d35`): an administrator can convert every customer whose ID is not yet in the new format, in batches, after a fresh step-up and typing `CONVERT`. Customers already in the new format and accounts whose name was erased are skipped. Old IDs stay reserved and are listed in the customer's ID history; each conversion is audited with the reason `FORMAT_STANDARDISED`. Nothing converts automatically at upgrade. Order numbers already issued keep their old customer part.
- **Typed IDs stay free-form** on the create form, the change of customer ID and the portable import.
- **Order numbers** still use the last 4 characters of the customer ID, now the last 4 of the random part.
- **Existing orders keep their folders** (`d3c587f`, `d9180f8`; earlier `df0cfa4`, `e5521b0`): each order records which customer ID applies to it when it is created or reassigned; storage and file copies use that ID, so a customer ID change never moves an existing order to a new folder. Orders from before the release use the customer ID in force when they were created. If the record cannot be confirmed, or the customer is missing or permanently deleted, no folder path is built and copies are refused; pages still open. SharePoint `RpCustomerRef` shows the current ID and never an erasure token (`cb38491`). Production webhooks keep the sent ID for an order whose `P101` was delivered (`e880507`).
- **Logs hide the name part** (`b403d33`): logs show a standard customer ID as `RPCUS-[name]-` + its last 8 characters; old 9-character IDs and order numbers are unchanged. Audit events drop a free-text attribute that contains a standard customer ID, and an operational alert whose title or text contains one is refused.
- **Permanent deletion** (`2d132bf`, `77242bc`, `46792a9`, `ef2f85e`, `068e324`): the customer ID is removed from the account and replaced by a keyed one-way token, so it is never issued again; `RP_PSEUDONYM_KEY` must never be rotated. Issued invoices and receipts keep the ID they were issued with.
- **Wording** (`675c2c8`): "Customer ID" replaces "Customer reference" on the account, invoice and receipt pages, the acceptance evidence dialog, open carts search and the order tools.
- **CI** (`310d136`, `e48c4a4`): the native-install upgrade check expects the new shape for a customer created after the upgrade, migration `0014_increment_16` applied once and the nullable `orders.owner_ref_history_id` column.
- **Verification:** lead, on clean exports in a sandbox with synthetic data: at `d9180f8`, typecheck clean, eslint clean on the 61 changed TypeScript files, whole suite 299 of 300 files and 4,143 tests passed, 1 failed, 4 todo (the failure, `client/src/features/mailTemplates/mailTemplates.test.tsx`, is not touched by this increment and passed 3 of 3 runs alone; treated as a timing flake under load), build succeeded; at the final `068e324`, typecheck clean, eslint clean on 63 changed files, 7 test files 95 of 95, build succeeded. Migration `0014` applied to a QA database with 25 existing orders, all left empty. Chromium: new customer, typed IDs, **Convert all**, planned folder paths before and after an ID change, permanent deletion of a customer with no orders, axe 0 violations at 1440 and 320 px. Peer-reported, not re-run by the lead: each module's tests and HTTP security maintainer's review (no open High or Medium; source inspection only, no tests run). Not verified: a real Microsoft 365 tenant, permanent deletion of a customer with orders in a browser, two server processes, Safari and mobile, screen readers. Details in the [session log](docs/session-logs/2026-12-08-session-01.md#verification).
- **PR and merge commit:** PR #49, merged to `main` as `345a412` on 2026-12-08. Code final at `068e324`; docs at `bfc8d4d`; gitleaks baseline `9d4a193` (15 reviewed synthetic test fixtures). Checks: the first run had 15 passed, 1 failed (Secret scanning on those fixtures), 2 skipped; after `9d4a193`, 16 passed, 2 skipped, including both native upgrade jobs, which run `scripts/ci/native-install-upgrade.sh` with the new 0014 checks and the `RPCUS-POSCUST` check, and the three auto-install jobs.

## Increment 15 — order files visible through the flow

Requested by the owner on 2026-12-05 (message 49). See the [session log](docs/session-logs/2026-12-05-session-02.md).
- **No database migration.** After the upgrade, 14 migrations are still recorded as applied (`0000` to `0013`). See [UPGRADE.md](docs/operations/UPGRADE.md#increment-15-no-migration).
- **What changes on upgrade:** customers see the files they uploaded in each step, in **Review and submit** and under **Your files** after the order moves on; Word files over about 32 KB upload again. Nothing to configure.
- **Word files over about 32 KB** (`aa7730e`): no longer refused with "The requested byte range is invalid."; a file whose contents do not match its type gets "The file contents do not match an approved file type and extension."
- **Uploads in the customer's order steps** (`0efde75`, `112f850`, `dab768f`): each step lists **Your uploaded documents** or **Your recordings and audio files** with **Download** (and **Listen** for audio) and counts an upload as done; **Review and submit** names the files under each step; **Your files** on the order page keeps them across phases, grouped by phase, with **Files from our team** and a link to all order files.
- **Customer files upload as soon as they are chosen** (`94d68b0`): the hint reads "Files upload as soon as you choose them." A refused file shows **Refused** with a plain-language reason (callout **File not uploaded**) and an upload that could not be confirmed shows **Unknown outcome** with **Try again**; neither is counted as waiting to upload any more. Recordings are sent with **Upload this recording**.
- **Staff uploads** (`94d68b0`, `22843e8`): a **Not uploaded yet** warning sits above the upload button, and leaving with files chosen asks **Leave without uploading?**. After upload, **Uploaded — now in File library** links to the new row, marked **Just uploaded**. Customer-visible files, including staff deliverables, show in the customer's order files with **Download** (**Listen** for audio).
- **Files from our team** (`edbc4ab`, `15df650`, `22843e8`): a customer-visible file uploaded by staff, whatever its category, is listed for the customer under **Files from our team** and never counts as the customer's own upload.
- **SharePoint copies land in the phase folder** (`619ce76`, `c863f52`; also `cd45507`, `a55e968`, `7b81151`): a copy goes to the folder the order's folder plan created for the phase the order was in at upload (order folder itself when no phase is known; no `unphased` folder for new copies); a phase set to **Do not transfer** no longer stops the order-files copy; recordings are queued at upload; re-sync and the copy automation pick up files skipped before, only the current version of a customer-visible file. Tested against the Microsoft Graph fake only. A connection ticked only under **Order folders** still receives no files. The console **SharePoint sync** tab changes follow in a second pull request.
- **Verification:** lead: typecheck clean, eslint clean on the 26 changed TypeScript files, whole suite 296 files / 4059 passed / 4 todo and build at `22843e8`; Chromium runs with synthetic data for the customer steps, staff upload, customer download, a phase change and widths 320 to 1920 in light and dark. Security and accessibility reviews recorded in the [session log](docs/session-logs/2026-12-05-session-02.md#verification). Not verified: a real SharePoint tenant, a screen reader, Safari and mobile browsers, a microphone recording, the owner's server.
- **PR and merge commit:** PR #43 (first pull request), merged to `main` as `fa4a186` on 2026-12-05. Code final at `22843e8`. The console **SharePoint sync** tab follows in a second pull request.

### Increment 15, second pull request — SharePoint sync tab

- **No database migration.** After the upgrade, 14 migrations are still recorded as applied (`0000` to `0013`). See [UPGRADE.md](docs/operations/UPGRADE.md#increment-15-no-migration).
- **Each order file shows its SharePoint copy state** (`2f1c2ad`, `1697362`, `59e7280`, `f2e4f30`, `a909584`, `e2960f3`, `2fb4a15`, `136a040`, `635a608`, `89f6bd5`, `80a61da`): the order's tab, named **SharePoint sync (x of y copied)** (**File sync** when no SharePoint connection is used), shows **Files on this order** with each file's state (**Copied**, **Copied, checking**, **In progress**, **Waiting for audio conversion**, **Failed** or **Not copied**), a plain-language reason and the **Storage location**, with **Copy now** for a file not copied yet and **Retry** for a failed one. Summary figures: **Files on this order**, **Copied**, **In progress**, **Needs attention**. **Recent copy attempts** lists earlier copies, and **Open Copy log** opens the full log. The original files always stay in ReadyPackets.
- **Clear reasons when nothing can be copied** (`635a608`): callouts **Files can't be copied to Microsoft 365 yet** (or **Files can't be copied to connected storage yet** for other storage) (with **Open Outbound connections**), **Storage only creates folders for this order** (with **Configure storage connections**) and **No storage is set up for order files**. After **Copy now** or **Retry** a single message confirms, for example "Stage One notes.pdf will be copied shortly."; a failure shows **Couldn't start the copy** with the reason, for example "This file was replaced by a newer version. Reload the page to copy the current version."
- **Plain-language reasons on each file** (`f2e4f30`, `89f6bd5`): for example "Not copied yet. Select Copy now to send this file to its storage location." or "This storage location is turned off. Turn it on under Storage connections, then select Copy now." A connection assigned only under **Order folders** never uploads files, and the tab says so.
- **Safer manual copies** (`1697362`, `59e7280`, `a909584`, `e2960f3`, `2fb4a15`): **Copy now** and **Retry** need file-management rights (and the right to read all files for staff-only files), keep the visibility recorded at upload and never resend a copy whose outcome is uncertain; the tab instead says to check the folder and acknowledge the unknown job in **Admin → Jobs**, then reload. That acknowledgement is an administrator's confirmation that the folder was checked; if the earlier copy did arrive, **Copy now** may leave a second copy, and nothing is overwritten or deleted. Replacing an earlier copy request with **Copy now** is recorded as the audit event `order.file.copy.intent_replaced` (`2fb4a15`).
- **Copies from before this update** (`e2960f3`): an earlier copy record with no recorded visibility gets a working **Copy now** as a fresh copy record. A staff-only file uploaded before this update cannot be copied from the page ("This staff-only file was uploaded before this update and can't be copied from this page. Upload it again to copy it."). Copy jobs queued before the upgrade copy only the current version of customer-visible files.
- **Label:** in **Recent copy attempts**, "Saved to" is now **Folder and file name** (`80a61da`).
- **Admin guide:** storage sections of [ADMIN_GUIDE.md](docs/guides/ADMIN_GUIDE.md) updated (`a909584`, `2fb4a15`).
- **Verification:** lead: clean export of `2fb4a15`: typecheck clean; eslint clean on the 9 changed TypeScript files; whole suite 296 files, 4076 passed, 4 todo; build succeeded. Chromium on that build, synthetic data, one order with ten files (twelve after two more uploads) and a SharePoint connection that cannot reach Microsoft 365: the tab read **SharePoint sync (0 of 10 copied)**; on the earlier build of `a909584` a connection without credentials showed the not-connected reason and no action; after credentials were saved through the admin wizard (the destination version changed) nine customer-visible files from before the update offered **Copy now** and the staff-only one showed the upload-again sentence with no action; **Copy now** put the row **In progress** with one message and focus kept on the row, the worker then failed it with the outbound-connections reason, the callout **Files can't be copied to Microsoft 365 yet** with **Open Outbound connections** appeared, and **Retry** worked; the audit event `order.file.copy.intent_replaced` was recorded; a staff upload and a customer upload on the same build appeared as new rows (twelve files, none copied). axe-core (WCAG 2.0, 2.1 and 2.2 A and AA rules) reported 0 violations at 1440 px light, 320 px light and 1280 px dark; no sideways scrolling at 320, 390, 768, 1280 and 1920 px. Test set-up shortcut: the QA connection cannot pass a real connection test, so it was switched on directly in the QA database after its credentials were saved through the wizard. Two different files with the same name get the same button name; the row's date tells them apart (left as is). Peer-reported and not verified items are in the [session log](docs/session-logs/2026-12-05-session-02.md). Not verified: a real Microsoft 365 tenant, a successful copy in a browser, a screen reader, Safari, iOS and Android, the owner's server.
- **PR and merge commit:** PR #45 (second pull request), merged to `main` as `38ecc3d` on 2026-12-05. Code final at `2fb4a15`. Checks: 16 passed, 2 skipped.

## Increment 14

Requested by the owner on 2026-12-05 (message 46). See the [session log](docs/session-logs/2026-12-05-session-01.md) and the [contract](docs/engineering/INCREMENT_14_CONTRACT.md), with amendments A1 to A7.
<!-- Commits and labels confirmed by the owners (see STATUS.md, increment 14). Verification wording is left for the lead. -->

- **No database migration.** After the upgrade, 14 migrations are still recorded as applied (`0000` to `0013`). See [UPGRADE.md](docs/operations/UPGRADE.md#increment-14-no-migration).
- **What changes on upgrade:** branding is on by default, so every outgoing message is branded as soon as the upgrade finishes; turn off at **Integrations → E-mail branding**.
- **Branding setting** `jobs.mail.branding` (`9fd1e37`): on/off, header style, logo delivery, accent colour (refused below 4.5:1 contrast against white), font, loading Inter, tagline, portal link, support address and a one-line footer note of up to 300 characters. Default on with the brand values. Changes need `mail.manage`. No database migration.
- **Inline image port and development capture contract** for the mail engine (`897e4e3`).
- **Branded layout** (`fa99049`): header band with the logo (or the wordmark text), white card, accent-coloured buttons and links, footer with the company name, tagline, note, support address, portal link and copyright; a signature block in the plain-text part.
- **Branded delivery, preview and test** (`72c46c5`): every message is branded at the delivery point and falls back to the plain layout if branding fails (logged as `mail.branding.fallback`); a short-lived inert preview; **send a test to me** with the subject `[TEST] ReadyPackets e-mail branding`.
- **Audit and SIEM** (`ae39969`): audit centre area **E-mail branding**; branding changes recorded without their values; `mail.branding.test_sent`; fallback and missing-logo warnings in the application log only.
- **SMTP and Microsoft Graph** (`3a25edc`): both carry the embedded logo as an inline image when **Attach inline (CID)** is chosen; the connection-test messages on **E-mail delivery** are branded with the saved settings and are sent plain if branding fails. Not verified against a real Microsoft 365 tenant.
- **Assurance tests** (`8203aeb`, `229ef22`): branded delivery and authenticated preview journeys, and isolation probes for the new procedures.
- **Mail fonts and logos** (`cdf5eed`, `b908073`, `483bd8e`): the versioned Inter files get long-lived caching and cross-origin access, the two mail logo files cross-origin image use only; nothing else changes. Installation checks confirm the files are packaged, and the web process logs a warning at startup if the mail logo is missing.
- **E-mail branding page** (`27d2390`, `8938525`): **Integrations → E-mail branding** (`/admin/email-branding`, `mail.manage`) with header style, logo delivery, accent colour with a live contrast check, font, footer, a live inert preview (phone and desktop widths, dark background, plain-text tab), **Send a test to me** and **Reset all to brand defaults**. Saving needs step-up.
- **Template editor preview** (`6bbdb3d`, `2f7d003`, `1f67536`): **Preview with sample data** shows the message inside the active branding, still inert.
- **Previews behind a proxy** (`78d6fdd`): the Nginx and Caddy examples keep preview IDs out of access logs; [deploy/README.md](deploy/README.md#mail-previews-behind-a-proxy) explains running several web processes.
- **Preview on test installations** (`8eb2379`): the preview keeps the branded button when the portal is reached over plain `http://`.
- **Accessibility and security review fixes** on the branding page and template editor (`ae295f3`, `b275b3e`, `bf6d054`, `43df9c2`, `51aa767`): focus is kept when the preview renews; quieter screen-reader announcements; a warning, **Settings changed in another session**, when someone else saved first, so a stale draft cannot overwrite their change; a real 640 px desktop preview; phone width by default on screens narrower than 768 px; the preview can be scrolled with the keyboard; plain-text templates get a branded HTML preview.
- **One keyboard focus target in every preview document** (`4942092`).
- **Audit wording** (`e852390`): `mail.branding.test_sent` means the test was queued, not delivered.
- **Transport size cap in UTF-8 bytes** (`ea74b2a`).
- **Test fixture** for the static header tests (`d772c5e`).
- **Verification:** Lead-verified at `51aa767` (code freeze): typecheck clean; ESLint clean on the changed files; full `vitest run`: 294 files, 4030 tests passed, 4 todo; `pnpm build` exit 0; live Chromium check on a QA copy served over `https` of delivered `[TEST]` and password-reset messages (logo, Inter, button, footer, 320 to 1280 px, light and dark), all logo and header options, branding off, the **E-mail branding** page (preview frame restrictions, contrast refusal, conflict protection, keyboard reach, 320 to 1920 px) and the template editor preview for HTML and plain-text templates. Source security review clear at `51aa767` (no tests or browser run by the reviewer). Not verified: real mail applications (go-live rows `EML-01` to `EML-08`), a real SMTP relay or Microsoft 365 tenant, a screen reader, Firefox and Safari, a native or Docker installation. Details in the [session log](docs/session-logs/2026-12-05-session-01.md#verification).
- **PR and merge commit:** PR #41, merged to `main` as `761a8ea` on 2026-12-05. Code final at `51aa767`.
- **Not in this increment:** logo upload, per-template opt-out, preheader text, translated layouts.

## Increment 13

Requested by the owner on 2026-12-04 (message 44). See the [session log](docs/session-logs/2026-12-04-session-03.md) and the [contract](docs/engineering/INCREMENT_13_CONTRACT.md), with amendments A1 (storage rulings), A2 (security design review) and A3 (clarifications).
<!-- Labels and codes confirmed by the owners' commits listed in STATUS.md (increment 13). Verification wording is left for the lead. -->
- **Database migration** `0013_increment_13` (at `d7c9de9`, 3 statements), additive only. After the upgrade, 14 migrations are recorded as applied (`0000` to `0013`). Details are in [UPGRADE.md](docs/operations/UPGRADE.md#increment-13-and-migration-0013).
- **Nothing changes on upgrade.** The default folder list starts empty, so no folder is created because of the upgrade.
- **PR and merge commit:** PR #39, merged to `main` as `2929b71` on 2026-12-04. Code final at `6928b62`.
- **Verification:** Lead-verified: typecheck clean and `pnpm build` exit 0 at `bc9263b`; full `vitest run` at `05f6845`: 281 files, 3857 tests passed, 4 todo, with `client/src/features/storage` run again at `bc9263b` (7 files, 76 tests passed); migration `0013` on the QA database ("14 applied"); live Chromium check of the Order folders page, the order page and an existing-orders run on the QA server with synthetic data at 320 to 1440 px, light, dark and forced colours. Security review CLEAR by source at `bc9263b`; accessibility review of the tree editor CLEAR by source at `42e95ae`. Not verified: a real Microsoft 365 tenant (in-process fake Microsoft Graph only), the owner's server, a screen reader, "Cancel run" in the browser. Details: [session log](docs/session-logs/2026-12-04-session-03.md#verification).

### Added

- **Default order folders** under **Integrations → Order folders** (`/admin/storage/order-folders`, `storage.manage`). Administrators build a list of folders and subfolders (up to 4 levels and 60 folders) that is created in SharePoint or OneDrive for every order, next to the workflow's phase folders.
  - **Tree editor** with **Add folder**, **Add subfolder**, **Rename**, **Move up**, **Move down** and **Remove**, plus **Add several at once** (one path per line, such as `Stage One/Notes`). Saving needs step-up, and each changed save is kept as a version.
  - **Where folders are created.** Connections assigned to order files are included for every order; phase connections for the orders whose phase selects them. Up to 5 SharePoint or OneDrive connections can be ticked to receive the folders only (never files). Ticking is an approval of the connection as it is set up; after it is moved to another location it must be approved again.
  - **`{order_ref}` required.** Default folders are created only when the workflow's storage folder has `{order_ref}` before `{phase}`; ticked connections get nothing for workflows without it.
  - **Existing orders.** **Create folders for existing orders** (open or all orders, step-up) queues folder creation in the background for the orders that exist at the start, at most 12 a minute, pausing by itself while Microsoft 365 is busy. Saving the folder list during a run ends it (start again). **Cancel** needs no step-up; folders already queued are still created.
  - **Folders your workflows create.** A read-only list of each published workflow's phase Document and Audio folders, to keep names consistent.
- **Order page.** **Show planned folders (n)** (administrators with `storage.manage` only) lists the folders the portal plans for the order at each destination; the route "Order folders only: the folders are created here, no files are copied"; a plain sentence when a workflow's storage folder setting has no folder for each order and the default folders were skipped; the new reason `PROVIDER_PATH_TOO_LONG` in plain words.
- **Audit.** `storage.order_folder_template.updated` and `storage.order_folders.bulk_requested|bulk_completed|bulk_canceled|bulk_failed`, with counts only. No folder names in audit, logs, alerts or jobs; name fields are masked for PostHog and Clarity.

### Unchanged

- Nothing is ever deleted, renamed or moved in Microsoft 365. Removing a folder from the list only stops it being created later.
- Files still go where the workflow's phase folder settings send them.

### Accessibility

- The tree editor uses nested lists and ordinary buttons, with **Move up** and **Move down** instead of dragging, the folder's full path in each button's name, announced changes, and no sideways scrolling at 320 px. Designed and tested against WCAG 2.2 AA.

## Increment 12

Requested by the owner on 2026-12-04 (message 42). See the [session log](docs/session-logs/2026-12-04-session-02.md) and the [contract](docs/engineering/INCREMENT_12_CONTRACT.md).
- **Database migration** `0012_increment_12` (at `7f5eb3f`, 18 statements), additive only. After the upgrade, 13 migrations are recorded as applied (`0000` to `0012`). Details are in [UPGRADE.md](docs/operations/UPGRADE.md#increment-12-and-migration-0012).
- **Nothing is enabled by the upgrade.** The welcome wizard starts blank and off.
- **PR and merge commit:** PR #37, merged to `main` as `ca204e7` on 2026-12-04. Code final at `273e70c`.
- **Verification:** type check and lint clean; CI ran the full test suite and code scanning on PR #37 and passed at `273e70c`; live walkthrough by the lead in a QA environment with synthetic data; security review by source clear. Not verified: the owner's server and upgrade, go-live rows `WEL-01` to `WEL-18`, real mail, the e-mail, ticket and webhook wizard actions, screen readers, browsers other than Chromium. Details are in the [session log](docs/session-logs/2026-12-04-session-02.md).

### Added

- **Welcome wizard** (D1–D7). Administrators build it under **Operations → Welcome wizard** (`/admin/onboarding`, capability `onboarding.manage`). They start from a blank canvas, and the wizard goes through draft, publish and immutable versions. Customers go through it at first sign-in, full screen at `/welcome`.
  - **Steps.** Information slides; two-step verification (MFA) set-up inside the wizard; policies from the Policy Centre (tick a box or type a full name); custom acceptances written in the builder; and automation steps with 1–5 actions from the automation centre.
  - **Order.** Only slides may come before the MFA step, so nothing is accepted, declined or sent on a password-only session. Customers setting up MFA see those slides first; customers who already have MFA see them right after signing in, with working links (`65915ff`).
  - **Versions tab.** "Declined" counts customers currently stopped at a declined policy; a customer who later accepts counts as Completed.
  - **Declining.** It records the decline and, by default, ends the session on that device. The customer resumes at the declined policy next time.
  - **Preview** is inert. **Publish** has a change note and **Ask again**, and the **Enabled** switch needs step-up.
  - **Who is asked.** Only customers, never staff or administrators.
- **Custom acceptance policies** in the Policy Centre (badge "Custom acceptance", acceptance "Welcome wizard only"). They are created from the builder with step-up, shown only in the wizard and recorded in the acceptance log like any acceptance.
- **Acceptance log source** "Welcome wizard" (CSV `source` value `onboarding`), and a decline record (`policy.declined`).
- **"Used by the welcome wizard"** box on a policy's page, listing the wizard steps that use it.
- **Automation centre.** There are four triggers: `onboarding.started`, `step_completed`, `completed` and `declined`. Wizard actions run once per customer, wizard version and step, and are skipped while the automations engine is off.
- **Audit and SIEM.** `onboarding.*` events, with IDs, codes and counts only, plus an operations alert source `onboarding` ("Welcome wizard blocked by unavailable policy").

### Changed

- **New sign-in step.** The transition step `complete_onboarding` runs after MFA and before policy acceptance. While it is pending, the session reaches nothing in the portal except the wizard.
- **Policy Centre.** It refuses to retire, or make staff-only, a policy that the enabled, published wizard uses (`POLICY_IN_USE_BY_WELCOME_WIZARD`).
- **Customer deletion.** Permanent customer deletion also removes wizard progress and declines.

### Accessibility

- The wizard screens and the builder are designed and tested against WCAG 2.2 AA. They work from 320 px, with 44 px targets and keyboard alternatives to dragging; focus moves to each step heading, and progress is announced.

## Increment 11

Requested by the owner on 2026-12-04 (prompt 41). See the [session log](docs/session-logs/2026-12-04-session-01.md) and the [contract](docs/engineering/INCREMENT_11_CONTRACT.md).
- **Database migration** `0011_increment_11` (at `744eb1c`), additive only: one `CREATE TABLE`, adding the ledger `storage_order_folder_sets` with a unique key on order and connection. Details are in [UPGRADE.md](docs/operations/UPGRADE.md#increment-11-and-migration-0011).
- **PR and merge commit:** PR #35, merged to `main` as `b089b5d` on 2026-12-04. Code final at `4dd0fb0`.
- **Verification:** type check and lint clean; the changed test files passed (124 of 124) and CI passed on PR #35; details are in the [session log](docs/session-logs/2026-12-04-session-01.md). Tested against a local fake Microsoft Graph only; not verified against a real Microsoft 365 tenant.

### Added

- **Order folders are created in SharePoint and OneDrive ahead of files** (D1, D3). When an order with a Microsoft 365 destination is created, changed or restored from the trash, a background job (`storage.ensure_order_folders`) creates the order's folders that do not exist yet.
  - **Where the names come from.** They come from the order's workflow version: the **Default storage folder** with `{phase}` expanded for every phase, slot folders, and each phase's **Document folder** and **Audio folder** for Microsoft 365 file sync destinations.
  - **What is never done.** Existing folders are reused as they are. Nothing is deleted, renamed or moved.
  - **No needless calls.** An order whose folders have not changed makes no call to Microsoft 365.
  - **Limits.** At most 8 levels per path and 80 folders per order and destination; every level below the connection's root counts once, ignoring case. Entries that break a limit are skipped and counted.
- **Folders in Microsoft 365 on the order page** (D4). This section of the order's file sync tab shows each destination's state and the reason in plain words.
  - **Create folders now.** The button creates the folders again, which also restores a folder someone deleted. It needs `files.manage` and is rate limited.
- **Alerts and audit.** A lasting failure raises one alert (source `file_sync`) that clears on success. The audit events `storage.order_folders.attempted`, `completed`, `failed` and `requested` (category `integration`) hold only IDs, counts and reason codes.
- **Shared folder warning.** A storage folder or slot folder without `{order_ref}` shows `WORKFLOW_FOLDER_SHARED`: "Orders on this workflow will share folders because the path has no {order_ref}. Add {order_ref} to keep each order in its own folder." (e8a3361).
- **Missing root folder.** The connection's root folder is never created. If it is missing, the destination shows failed (`PROVIDER_FAILED`) with an alert, and file copies are unaffected (6480e17, 6554ff8).
- **No automatic retry after a lasting failure.** An unchanged order waits for **Create folders now**.
- **Designer check.** A workflow whose storage folder plus its longest phase folder is deeper than 8 levels shows `WORKFLOW_FOLDER_INVALID` at **Storage folder**.

### Changed

- **Files go to their phase folder, not `unphased`** (D2). An order file copied to an order files connection now goes to the folder of the phase it was uploaded in, or else of the phase that owns its status. For workflows with phases, that is the phase's **Document folder** or **Audio folder**.
  - **When `unphased` remains.** It is used only for a file with no status, or a status outside every phase, such as canceled.
  - **What is not changed.** Copies already recorded keep their path. Files already in Microsoft 365, including those in `unphased`, are not moved.

### Not in this increment

- Creating folders for all existing orders at once. Existing orders get folders on their next change, or with **Create folders now**.
- Moving files out of `unphased`.
- Dropbox and Google Drive folders.

## Increment 10.1

Requested by the owner on 2026-11-29 (prompt 40). PR #29, merged on 2026-11-29 with merge commit `143fb0a` on `main`. No database migration and no change to the application itself: only the install kit in `deploy/`.

### Changed

- **Typed confirmations ask again instead of stopping.** `deploy/upgrade.sh` (`DRAINED`, `BACKUP-VERIFIED`, `REOPEN`), `deploy/install.sh` (`INSTALL`) and `deploy/uninstall.sh` (`UNINSTALL`) share one `confirm` function in `deploy/lib.sh`.
  - **A wrong answer no longer ends the run.** The script says the answer did not match and asks the same question again. Nothing is done until the exact word is typed. The word is still case-sensitive; spaces around it are ignored.
  - **`EXIT` stops on purpose.** The script says what stopping at that point leaves behind, then asks `Stop now?`. Typing `EXIT` again stops; pressing Enter goes back to the question.
  - **No terminal, no loop.** A closed terminal, a dropped session, Ctrl-C or Ctrl-D still end the run. `--yes` is unchanged.
  - **Before.** One mistyped `BACKUP-VERIFIED` or `REOPEN` stopped the upgrade with the portal fenced and the services stopped, and the operator recovered by hand.
- **Documents.** [UPGRADE.md](docs/operations/UPGRADE.md#6-recovery-if-an-upgrade-stops-mid-way) section 6 describes the new behaviour and keeps the recovery steps for a run that did end at a question. Go-live checklist row `UPG-05`.
- **Not changed.** The Docker `rp-docker.sh destroy` confirmation still stops on a mismatch; it deletes data, and nothing is left half-done when it stops.

### Tests

- `scripts/ci/deploy-confirm.test.ts` runs the real function on a pseudo-terminal (`scripts/ci/pty-dialogue.py`).
- The native-install workflow's upgrade from baseline `f251a10` now runs on a terminal with every confirmation answered wrongly first. The upgrade from `89c5cb8` keeps `--yes`.
- Verification is recorded in [STATUS.md](docs/application-context/STATUS.md#increment-101-typed-confirmations-ask-again).

## Increment 10

Requested by the owner on 2026-11-28 (prompt 38). See the [contract](docs/engineering/INCREMENT_10_CONTRACT.md).
- **Database migration** `0010_increment_10` (final at `c638093`), additive only: 3 statements adding 5 nullable columns, no new tables or indexes. Details are in [UPGRADE.md](docs/operations/UPGRADE.md#increment-10-and-migration-0010).
- **PR and merge commit:** PR #27, merged on 2026-11-29 with merge commit `03215f9` on `main`.
- **Verification:** checked in the lead's QA on 2026-11-28 and 2026-11-29. What was and was not verified is recorded in [STATUS.md](docs/application-context/STATUS.md#verification-for-increment-10). Security review: [INCREMENT_10_SECURITY_REVIEW.md](docs/verification/INCREMENT_10_SECURITY_REVIEW.md).

### Added

- **Status colours** (D1). Each order status can have a **Badge colour**: one of 12 named colours (slate, blue, indigo, purple, pink, red, orange, amber, lime, green, teal, brown), or **Automatic**, which follows the tone.
  - **Where to set it.** Set it on **Workflows → Statuses and colours** (`/admin/workflows/statuses`), or for one workflow in the designer.
  - **Which colour applies.** An order shows its workflow version's own colour for the status. Without one, it shows the shared status colour, so older workflows without phases pick it up too.
  - **Where it appears.** The colour appears on every status badge in the customer portal and the console, in API v1 (`status.tone` and `status.color`), in workflow export and import, and in portable transfer.
  - **Audit.** Status catalogue audit events record the colour.
  - **Transfer.** Workflow exports use format 4 only when a colour or phase policy is used; older installations refuse format 4 files. Portable business archives carry no shared status colour.
- **Policy acknowledgement on a phase** (D2). A **Submit and lock** phase can ask the customer to accept a note, a policy from the policy centre, or both, by ticking a box or typing their full name.
  - **Which version.** The customer always accepts the version published at the moment of submission. The acceptance is recorded as policy acceptance evidence with the source **Order phase**.
  - **Where it appears.** It is shown in the console's phase panel and Acceptances tab, and in the policy acceptance log and its CSV export.
  - **Policy page.** It lists **Used by workflow phases** and warns before a policy that a published workflow needs is retired or hidden from customers. The acceptance log CSV adds `phase_name`.
  - **Required and unavailable.** A required phase whose policy is unavailable cannot be submitted. The team gets one operational alert, with source `stage_bundle` and reason `PHASE_POLICY_UNAVAILABLE`.
  - **Transfer.** Workflow transfer maps a phase's policy like acceptance gates. Portable business archives keep a phase acknowledgement as sealed history, which is not displayed and not mapped.

### Changed

- **Workflows page.** The `/admin/workflows` header action is now **Statuses and colours**. The status page intro explains, in plain words, what changes at once and what needs a new workflow version.
- **Badge tone.** The tone still decides a status's icon, e-mail wording and API `tone`. The colour is presentation only.
- **Phase acknowledgement editor.** It gains **What the customer acknowledges**, a policy choice, and **How the customer signs**.
- **Submitting a phase.** Phase submission accepts an optional policy acknowledgement. Reopened phases ask again, and an unchanged policy version reuses its earlier acceptance.

### Accessibility

- Status colours are designed and tested against WCAG 2.2 AA contrast in light and dark themes, and badges always keep their icon and label. Forced-colours mode uses system colours with a visible border. The colour picker works with the keyboard.
- The policy text region scrolls with the keyboard. Each checkbox and the name field show their error at the field. Focus moves to the message when the policy text changed.

## Increment 09

Requested by the owner on 2026-11-27 (prompt 37). See the [session log](docs/session-logs/2026-11-27-session-01.md) and the [contract](docs/engineering/INCREMENT_09_CONTRACT.md).
- **Database migration** `0009_increment_09` (final at `d358237`), additive only: 56 statements. Details are in [UPGRADE.md](docs/operations/UPGRADE.md#increment-09-and-migration-0009).
- **PR and merge commit:** PR #25, merge commit `5e45745` on `main`, 2026-11-28. All four workflows (ci, security, container, native-install) passed on `9ecb572`.

### Fixed

- **Kept invoices and receipts for customers** (f57c510). On a kept paid invoice or receipt whose order is in the trash, customers see "Order unavailable" instead of the staff label "In trash".
- **Trash centre request keys** (6f54429). After a failed action on one item, the next item no longer reuses the same request key and is no longer refused. A retry of the same item keeps its key, so the server resumes it.
- **CodeQL finding in a mail template test** (9ecb572). The test built its expected link with a replace that changed only the first match (`js/incomplete-sanitization`). It now escapes every ampersand. No baseline entry was added.
- **Links in e-mail were not clickable** (D1). Every shipped template now renders its link variables as anchors in the HTML part. Only template text and trusted link variables become links, and a URL inside a free-form value is never linked. Anchors are produced when the portal address is HTTPS. E-mail addresses in the console (customers list, customer page, reports) are `mailto` links (`EmailLink`).

### Added

- **Trash centre** at **Administration → Trash** (D2).
  - **Moving to trash.** Orders, and suspended customer accounts, can be moved to the trash and restored. A customer must be suspended first. Moving a customer moves all of their orders, and moving the first order of a project moves its additions.
  - **Restore.** A restored customer comes back suspended.
  - **Permanent deletion** needs `trash.purge`, a fresh two-step check, and the typed order number, customer ID, or `DELETE <count>` for several items.
    - It erases working data, and keeps issued invoices, receipts, payment records, required acceptance evidence and audit entries, tied to a tombstone.
    - Order numbers and customer IDs are never reused, and the deleted e-mail address can register again.
  - **Retention clean-up.** An hourly job deletes items after their retention period: 30 days by default for orders and for customer accounts, configurable from 1 to 3,650 days. Shortening a period shows how many items become due and needs the typed confirmation.
  - **Legal hold.** An order on legal hold cannot be moved to the trash or deleted permanently, and neither can its owner.
  - **Audit.** Every action is audited (`order.*`, `customer.*`, `trash.retention_changed`, `trash.cleanup_completed`).
- **Brand files** (D3). The master brand identity archive and the square lockups are in `docs/brand/master/`, as supplied.
- **Go-live checklist:** 47 new rows for increment 09 in [GO_LIVE_CHECKLIST.md](docs/operations/GO_LIVE_CHECKLIST.md).

### Changed

- **Logo** (D3). The new ReadyPackets square full lockup (package 2026.10.15.2) appears on sign-in, registration and other auth pages, public and legal pages, error and offline pages, and the sidebar. The horizontal full lockup is used in narrow bars and in invoice and receipt PDFs. The favicon, Apple touch icon, maskable icon, manifest icons and share image are new, with versioned file names so that the old logo is not served from cache. The tagline is now "Your Business, Professionally Packeted!™".
- **Settings owned by a dedicated page.** The three trash retention settings can be changed only in the Trash centre. The generic settings page shows them read-only with a link, and configuration import refuses them.
- **Password reset.** Reset requests queued before the upgrade are refused; request a new one.

### Security

- A source review by HTTP security maintainer gave D1, D2 and D3 CLEAR after several rounds. See [INCREMENT_09_SECURITY_REVIEW.md](docs/verification/INCREMENT_09_SECURITY_REVIEW.md).
- A permanent deletion is durable and fenced: each module's step checks that its worker still owns the run, and a cascade never works on a truncated list.

### Accessibility

The changed screens are designed and tested against WCAG 2.2 AA.
- **Automated checks.** The lead ran the axe-core WCAG 2.0, 2.1 and 2.2 A and AA rules in Chromium, in light and dark themes, on the Trash centre, the customers list and customer page, the orders list and order page, and the permanent-deletion dialog. No violations were found.
- **Widths.** No horizontal overflow at 240, 320, 390, 768, 1024 or 1440 px.
- **Not checked:** screen readers, Windows forced colours, physical devices, and browsers other than Chromium.

## Increment 08

Requested by the owner on 2026-11-26 (prompt 34). See the [session log](docs/session-logs/2026-11-26-session-02.md) and the [contract](docs/engineering/INCREMENT_08_CONTRACT.md).
- **Database migration** `0008_increment_08`, additive only. Details are in [UPGRADE.md](docs/operations/UPGRADE.md#increment-08-and-migration-0008).
- **PR and merge commit:** #23, merge commit `1587d11` on `main`, 2026-11-26. All four workflows (ci, security, container, native-install) passed on `85a8184`.

### Fixed

- **Payments paid on Stripe stayed "Issued"** (D5).
  - A payment is now booked from either a verified signed webhook or an authoritative lookup that this server makes to Stripe with its own credentials. Both go through one idempotent booking function, and whichever arrives second does nothing.
  - The lookup is triggered by the return page, by **Check payment status**, by the scheduled reconciliation job, and by an administrator's **Check with Stripe now** (step-up). The administrator check (step-up, on the invoice or the payment attempt) also repairs payments made before the upgrade. Each payment records its booking source. Square stays webhook-first.
  - If Stripe does not deliver webhooks within 10 minutes of a paid payment, one alert per environment, "Stripe is not delivering webhooks to this server", is raised. `/admin/payments/setup` then shows the last verified webhook, recent rejections, the endpoint URL, the required events and the usual causes.
  - This replaces decision 12 of increment 07 ("never mark paid without a signed webhook"). The browser still never tells the server that something was paid.

### Added

- **Customer order wizard** (D6). Opening a purchased order shows a step-by-step wizard for the current phase, with **Back** and **Next**: Review and accept, Questions, Upload documents, Record or upload audio, then Review and submit.
  - The former tabs are under **Order details**.
  - A waiting screen always names the next step and the single useful action.
- **Add packets to this project** (D3). An addition is a new linked order in the same project, with its own invoice and payment. Packets the project already has are shown as "Already in this project". The project's orders are listed under **Orders in this project**.
- **Billing information** (D4). It can be saved at registration (optional) or in account settings. At checkout, customers choose "Use my saved billing information" or "Enter different billing information".
- **Name parts** (D1). Registration, the profile, and admin customer creation ask for **First name**, **Last name** and **Preferred name** (optional), each at most 50 characters. Greetings on the home page and in e-mails use the preferred name, while invoices keep the full name.
- **Publish button** in the workflow designer header, and a **Publish** row action for drafts on `/admin/workflows` (D7).
- **Go-live checklist**: [GO_LIVE_CHECKLIST.md](docs/operations/GO_LIVE_CHECKLIST.md), to run on the owner's server (D8).

### Changed

- **Order numbers** (D2). New orders get `RP-<C4>-<F3><L3>-<P6>-<NNN>`, for example `RP-JJG5-ZEUGRE-ICEQUE-001`. Existing orders keep their `RP-YYYY-NNNNNN` reference.
- **Packet tiers** (D7). Choosing a packet tier expands its outcome and deliverables and collapses the others.

### Accessibility

The changed screens are designed and tested against WCAG 2.2 AA.
- **Automated checks.** The lead ran the axe-core WCAG 2.0, 2.1 and 2.2 A and AA rules in Chromium, in light and dark themes, on 19 changed pages, including registration with the billing section closed and open, the order pages, cart, checkout, saved billing, workflows and payment setup. No violations were found.
- **Widths.** No horizontal overflow at 240, 320, 390, 768, 1024 or 1440 px, after one fix to the saved-billing choice at 240 px (76e767f).
- **Keyboard focus.** Focus moves to each wizard step heading. It also stays in place when **Clear billing information** or **Check with Stripe now** is removed from the page (472ca21).
- **Not checked:** screen readers, physical devices, and browsers other than Chromium.


Requested by the owner on 2026-11-26 (prompt 30). See the [session log](docs/session-logs/2026-11-26-session-01.md).
- **No database migration.** New values use existing settings and columns.
- **Upgrade commands** are unchanged.
- **PR and merge commit:** PR #21, merge commit `762ea41`.

### Fixed

- **Customers placed an order but were not sent to Stripe** (`c082b4e`, `53786b0`). The cause on the owner's server is **not confirmed**: we had no access to its logs, and a real Stripe account is not testable here. Every such failure is now explicit, recorded and recoverable.
  - **Checkout result.** After the order and invoice commit, checkout returns a typed `payment_unavailable` result instead of falling through silently. The customer sees "Your order … is placed, but we could not open the secure payment page", with the order and the invoice, plus **Pay now** when online payment is available.
  - **Pay online with no online provider** (`dd5ddfa`).
    - Before 07.2, `payments.startInvoiceCheckout` returned mode `invoice` when no online provider was active, and the **Pay online** button silently did nothing.
    - It now answers 503 `UNAVAILABLE` / `ONLINE_PAYMENT_DISABLED`, and the customer sees why.
    - The internal service `startCheckout` used by cart checkout still returns mode `invoice`.
  - **Redirect allowlist.** The browser's allowlist now matches the server's (`https://checkout.stripe.com` only).
  - **Return and cancel pages.** `/checkout/return` and `/checkout/cancel` tell "awaiting payment" apart from "pending confirmation", and offer **Pay now** when online payment is available.
  - **Diagnosis.**
    - Every Checkout Session failure gets a specific reason code.
    - The audit events `payments.attempt.failed` (sanitised upstream status and code) and `cart.checkout_payment_start_failed` are written.
    - The operational alert "Customers cannot reach Stripe Checkout" is raised.
    - **Last checkout-session failure** is shown on `/admin/payments/setup`.
- **"Signing secret is not in the correct format"** (`53786b0`). The likely cause, inferred from the owner's screenshot and not confirmed, is a longer value without the `whsec_` prefix in **Primary**, while the 38-character `whsec_` secret was in **Secondary**.
  - **Normalised pastes.** Surrounding quotes and backticks, non-breaking spaces, zero-width characters and wrapped line breaks are removed.
  - **Per-field errors.** Each field gets its own error, which never echoes the value. It recognises publishable keys, API keys in the wrong field, endpoint IDs (`we_…`), masked values, and values too short or too long.
  - **Field controls.** Each field has a Show/Hide control, settings that stop browsers and password managers from filling it, and hints that say where to copy each value in Stripe.
  - **Primary and Secondary** are explained.
- **Characters in PDFs** (`8d20507`). Full WinAnsi characters such as `·`, `•`, `–`, `—`, curly quotes, `€`, `™` and accented letters now print correctly. Other characters are replaced with readable equivalents, never "?".

### Added

- **Verify Checkout session creation** on `/admin/payments/setup` (`payments.admin.verifyCheckoutSession`, step-up, audited `payments.setup.checkout_probe`) (`53786b0`).
  - It creates an unpaid probe session and expires it at once, at no cost.
  - It catches restricted keys without Checkout Sessions Write (`STRIPE_KEY_MISSING_PERMISSION`) and custom Checkout domains (`STRIPE_UNTRUSTED_REDIRECT_URL`).
  - **New activations** need a passing probe for the current key and mode (`47872b8`). This covers switching the provider to Stripe or changing the mode. Without one, the switch is refused with `STRIPE_CHECKOUT_SESSION_NOT_VERIFIED`, and **Activate Stripe Checkout** stays blocked.
  - **Servers already active on Stripe** stay active on upgrade without a probe. There, the probe is a "Recommended check", and only a failed probe for the current key and mode blocks checkout.
- **Pay now on the placed-order page** (`c90b183`). The page offers **Pay now** only when online payment is available. Otherwise it links to the invoice, the order and the payment status.
- **Status banner** on `/admin/payments/setup` (`53786b0`): **Online card checkout: ACTIVE** or **NOT ACTIVE**, what customers experience right now, and the missing gates.
- **Branded invoice, payment receipt and refund note PDFs** (`8d20507`):
  - mark, wordmark, tagline and legal name;
  - brand colours with dark text on light fills;
  - a footer with page numbers, in Letter and A4;
  - an **Order** and **Project** block near the top of page 1.
- **Order and project everywhere** (`8d20507`, `8a9901b`, `fdd5583`):
  - an "Order & project" card on the customer and console invoice and receipt pages, with Order and Project in the lists;
  - Order and Project in the invoice issued, invoice paid and payment receipt e-mails, including under published template overrides.
- **Set as default** on `/admin/workflows` (`orders.admin.workflows.setDefault`) (`4fb93be`).
  - Administrators with `workflows.manage` can set the default, with fresh step-up.
  - It is audited as `workflow.default.changed`.
  - New orders on every create path use the new default's latest published version. Existing orders keep their version.

### Changed

- **Update prompt** (`1be1cc2`). The prompt now reads "ReadyPackets was updated on the server" and explains that this tab still runs the previous version.
  - **Later** hides it only until the next in-app navigation.
  - It never reloads by itself.
  - Below medium width it sits above the phone tab bar, with 44 px buttons.
- **Default issuer details.** The legal name now defaults to "Ready Packets Consulting LLC", and the logo to the ReadyPackets header mark.
  - Invoices that carry the old default "ReadyPackets" show the new name. A name an administrator set is kept.
  - Invoices are drawn on demand, so existing invoices pick up the branding.
  - Stored receipt and refund note PDFs are never rewritten, because of their integrity hash. Their pages and resent e-mails still show the order and project.
- **Restricted-key permissions** are documented: Checkout Sessions Write, Payment Intents Read, and Charges Read (Write for refunds).
- **Rotating secrets.** Rotating the key or the Primary signing secret, or changing the mode or the egress preset, pauses online checkout until the matching check is run again.

### Accessibility

- **Payments pages** (`0cb03fa`). Long reason codes wrap at 240 px, and the disabled **Activate Stripe Checkout** button is linked to its explanation with `aria-describedby`.
- **PDFs.** The PDFs set the document language and title. They mark the content as tagged, give the logo alternative text, and keep the text selectable. **PDF/UA is not claimed**: the standard Helvetica font is not embedded with a Unicode map, and there are no full table structure tags.
- **Screens.** The changed screens are designed and tested against WCAG 2.2 AA.
- **Not done.** No screen-reader pass and no physical-device pass were done.


Requested by the owner on 2026-11-25 (prompts 28 and 29). PR #19. Mostly client-side: the one server change is the single-page app fallback for dotted mail template keys. There is no server permission, schema or migration change, and the upgrade commands are unchanged. See the [session log](docs/session-logs/2026-11-25-session-01.md).

### Fixed

- **"You do not have permission to perform this action" for staff and administrators.** This appeared on step 3 of `/orders/new` and on `/cart` when an administrator used the customer portal. The server rule stays: staff and administrator accounts cannot own orders or carts.
  - `/orders/new`, `/cart`, `/cart/checkout`, `/checkout/return` and `/checkout/cancel` now show staff a handoff panel, "Orders are placed for a customer".
  - The panel's **New order for a customer** button goes to `/admin/orders?new=1`, which opens the console dialog. That dialog accepts a discount code.
  - No cart requests are made for staff, and the customer navigation hides **Create an order** and **Cart** for them.
- **Mail template editor links with a dot in the key.** A full page load, reload or bookmark of an editor such as `/admin/email-templates/auth.password_reset` returned 404 (`916f52a`, `d9f9c50`).
  - The single-page app now serves its page for registered built-in keys and `custom.<slug>` keys only.
  - Other dotted or extension paths, and dotfiles, still return 404.
- **Narrow-width layout.** Several pages no longer overflow or clip at narrow widths:
  - the customer `/orders` progress bar (`6856d8b`);
  - the cart suggestion "Add-on" badge at 1024 px (`6afac07`);
  - the policy acceptances log, coverage tab and the customer Policies tab (`e0aeb58`, `42f0fac`);
  - Graph & SharePoint, which overflowed by 8 px at 320 px, and the production pipeline (`7cef9cb`);
  - the custom report builder's query-mode control (`21a1e30`);
  - the shared DataTable phone cards, which cap the label column at 40% and stack below 320 px (`3178353`);
  - the mail template sensitive-variable badge below 320 px (`b6bd3cf`).

### Changed

- **Visible portal switch.** **Customer portal** is in the console top bar (medium screens and up) and drawer. **Admin portal** or **Staff portal** is in the customer shell top bar, drawer and a staff notice that cannot be dismissed.
  - Staff and administrators opening `/` land on `/admin`, unless this browser tab chose the customer portal. The choice is per tab and is cleared at sign-out.
  - Customers never see the switch.
  - The switch is first in both mobile drawers. The staff notice shows its switch button only below medium width, because the top bar has one above that (`92d3c3b`).
- **Phone tab bar labels.** They are now Home / Orders / New order / Messages / More.
- **Discount code hints.**
  - The field is in the cart summary once the cart has an item, and at checkout. Both depend on **Discount codes** being switched on at `/admin/promotions` (off when shipped) and the cart being on at `/admin/settings/features`.
  - An empty cart says "Have a discount code? Add an item first to apply it here or at checkout."
  - The order form's Review step says "Have a discount code? You can enter it in your cart and at checkout."
- **QA tools.** `scripts/qa` gained an opt-in context-reuse mode and deferred retries, plus fixtures for staff in the customer portal and for forms ([scripts/qa/README.md](scripts/qa/README.md)).

### Accessibility and responsive

- **Scrollbars.** Both navigation rails have a thin themed scrollbar, with a forced-colours fallback.
- **Landmarks.** The staff, preview and maintenance notices are named complementary landmarks (axe `region`, `cf39e10`).
- **Accessible names.** Prohibited accessible names were removed in 8 files, and a source guard test was added (`6e215e6`).
- **Canvas targets.** The flow canvas fit zoom floor went from 0.75 to 0.8, so step and transition targets stay above 24 px (`389dfa6`).
- **Sweep.** All runs used Chromium, synthetic QA data and QA builds of this branch.
  - **Responsive matrix:** 3,712 cases (232 states × 8 widths from 240 to 2560 px × light and dark). 3,656 passed on the first fix build, with 24 failures in 12 states, all fixed since.
  - **axe (WCAG 2.2 A and AA plus best practice):** 1,392 cases, with 33 cases of violations, all cleared. The final confirmation runs had no violations.
  - **Manual checks:** a keyboard and zoom pass, including 200% and 400% browser zoom.
  - **Not checked:** 16 route states that have no fixture.
  - Details are in [STATUS.md](docs/application-context/STATUS.md#verification-for-increment-071).
- **Limits.**
  - Chromium only; no Safari or Firefox run.
  - No physical phones or tablets.
  - No screen-reader pass (NVDA, JAWS, VoiceOver or TalkBack).
  - The axe incomplete items, mainly contrast, were not reviewed by hand.
  - The interfaces are designed and tested against WCAG 2.2 AA. This is not a conformance claim.

## Fixes after increment 05

### Fixed

- **Authenticator setup no longer locks** ([ADR 0046](docs/adr/0046-authenticator-setup-supersede.md)). A person who abandoned authenticator setup and signed in again was refused for up to ten minutes with "An authenticator setup is already in progress".
  - A new sign-in now gets a new QR code at once. The earlier setup is discarded, is never shown to the new session, and the replacement is audited (`auth.totp.enrollment_superseded`).
  - A setup that expired or was replaced now says so (`TOTP_SETUP_EXPIRED`, `TOTP_SETUP_REPLACED`), and the setup page shows a new QR code with instructions instead of "the code was not accepted".
  - The setup page states that the QR code and setup key work for 10 minutes.

### Changed

- The owner confirmed the redelivery and retry rules of ADR 0041 (no code change).

## Increment 07

Requested by the owner on 2026-11-24 (prompt 26) and checked in the lead's QA on 2026-11-25. What was and was not verified is recorded in [STATUS.md](docs/application-context/STATUS.md#verification-for-increment-07).

### Added

- **Phases-first workflows** ([ADR 0055](docs/adr/0055-phases-first-order-workflow.md)):
  - definition format 3, with up to 20 named phases the customer sees;
  - a customer phase wizard with Next and Submit and lock, acknowledgement evidence, staff review and an administrator reopen with a reason;
  - questions with versioned answers, and an administrator checklist.
  - Formats 1 and 2 keep working and show derived phases. Existing orders are never re-pinned.
- **Progress bar** on every order. Each phase counts by its weight (1–100, default 1), and the derived value is floor(done weight × 100 ÷ total weight), capped at 99 until the order reaches a `done` status. The bar shows the higher of that and an explicit completion update, and it goes down only on an audited administrator reopen. It has no animation under reduced motion.
- **Standard workflow.** A fresh install gets the phases "ReadyPackets standard workflow", starting with **Payment**. On upgrade, the default workflow gets a phases draft to review and publish, and nothing is published automatically.
- **Status catalogue** (`/admin/workflows/statuses`, [ADR 0056](docs/adr/0056-status-catalogue-and-attention.md)) and the "Awaiting staff review" / "Awaiting customer response" filters on `/admin/orders`.
- **Phase actions** ([ADR 0057](docs/adr/0057-phase-actions-completion-rules.md)):
  - a human-confirmed bundle of status, completion (fixed or a range drawn once), e-mail, webhook and dashboard alert, with an optional delay of up to 30 days;
  - rule ordering and new payment, intake and phase triggers;
  - unattended rules never change status.
- **Operational alerts** (`/admin/alerts` and an `/admin` widget, [ADR 0058](docs/adr/0058-outbound-webhooks-and-operational-alerts.md)):
  - P101 / P201 lifecycle auto-queue, off by default per workflow. P101 is queued when a real payment is recorded (a Stripe webhook or a recorded manual payment), not when an administrator's status change passes the payment phase, and never retroactively. P201 is queued when the intake phase is submitted, after a delivered P101;
  - production pipeline payload signing, off by default (generate a secret first). New webhook subscriptions are signed by default and start paused;
  - stop, retry and redeliver on deliveries;
  - integrations hub cards that show live state, with the old planning placeholders removed.
- **Phase-bound files** ([ADR 0059](docs/adr/0059-phase-bound-files.md)):
  - per-phase limits, with audio duration checked on the server;
  - on a phases order, every customer upload names the current phase and an enabled upload action (`STAGE_REQUIRED` otherwise). Orders on older workflow formats keep uploads without a phase;
  - WAV and other audio keep the original and add a WebM/Opus copy (a re-encode);
  - playback grants with range requests;
  - phase ZIP, and a whole-order ZIP for administrators behind step-up. ZIPs hold the current customer-visible versions, so audio is the WebM/Opus copy. Files are named `<order ref>-<phase slug>.zip` or `<order ref>-all-files.zip`.
- **Stripe completion** (`/admin/payments/setup`, [ADR 0060](docs/adr/0060-stripe-completion-and-payment-state.md)):
  - an order payment state, and a "Pay online" button on invoices;
  - bank debits wait for the asynchronous success event;
  - a setup checklist, self-tests and a rejections log;
  - activation needs the egress preset, a successful API check and a self-test for the current staged key and mode, then a confirmation. Live mode also needs the typed words `ACTIVATE LIVE PAYMENTS`;
  - a paid session with portal metadata that matches no order is flagged for staff, with a warning alert;
  - card payments below Stripe's minimum charge still follow `payments.small_totals`.
- **Microsoft 365 / SharePoint sync** ([ADR 0061](docs/adr/0061-microsoft-365-file-sync.md)):
  - one-way, per phase, with originals, conversion-staging and intake-delivery targets under `CustomerName-CustomerID/OrderNumber`;
  - a write test, and resync with a dry run.
- **SAML 2.0 with Microsoft Entra ID** (`/admin/sso`, [ADR 0062](docs/adr/0062-saml-entra-id.md)):
  - SP-initiated, with signed assertions and pinned certificates;
  - MFA modes `claim` (recommended for new setups), `entra` (behind the typed words `ENTRA MANAGES MFA`) and `portal`. An upgraded existing SSO configuration starts in `portal`, and switching protocol disables SSO until it is enabled again;
  - a local administrator with MFA always remains.

### Not built

- **Document conversion profiles** (they need LibreOffice or Ghostscript on the server).
- **Two-way SharePoint sync.**
- **Unattended status changes.**
- **Some SAML features:** IdP-initiated SAML, single logout and encrypted assertions.
- **Stripe Elements.**

### Operations

- **Migration `0007_increment_07`**: additive. 16 new tables, 40 new columns on 11 existing tables and one widened enum (`payment_webhook_events.status`) in 96 statements, with no `DROP`. Reported by the lead at `f4fa798`: it applied cleanly on a copy of an increment 06 database (189 → 205 tables, 8 migrations), and existing orders got `payment_state = not_required` and `attention = none`.
- **Upgrade notes:** [UPGRADE.md — increment 07 and migration 0007](docs/operations/UPGRADE.md#increment-07-and-migration-0007). It covers the hash check against one journal row, the SAML proxy paths, playback range pass-through and the Stripe webhook's country-only exemption.

## Increment 06

<!-- From INCREMENT_06_CONTRACT.md and the owners' handoffs. Verification is recorded in docs/application-context/STATUS.md; PR #13. -->

### Added

- **Recording on orders** ([ADR 0047](docs/adr/0047-recording-and-preflight.md)): a Record button wherever audio is accepted.
  - **Formats.** The browser picks its best format at runtime. Without a recorder, the device's own recorder or an upload is offered.
  - **Preflight.** The check covers the microphone, the level meter and a 5-second test that never leaves the device.
  - **Conversion.** The server converts recordings to WebM/Opus. This is a high-quality re-encode, not a bit-identical copy, and the original is kept.
  - **Defaults.** On by default: 128 kbps, 30 minutes.
- **Installable app (PWA)** ([ADR 0048](docs/adr/0048-pwa.md)):
  - an "Install app" entry, with steps for iOS, iPadOS and macOS Safari;
  - shortcuts and maskable icons;
  - a service worker that caches only public static files.
- **Reports** (`/admin/reports`, [ADR 0049](docs/adr/0049-reports.md)):
  - built-in reports for orders, customers, referrals, support, payments and discounts, carts, files and sign-ins;
  - custom reports for administrators from whitelisted datasets, with no free-form SQL;
  - CSV export with step-up.
- **Phase tasks** ([ADR 0051](docs/adr/0051-phase-tasks.md)):
  - four task kinds: upload, acknowledge (including an order note), record, and respond to a document;
  - file types restricted per task and checked on the server;
  - workflow package `formatVersion` 2.
- **Word documents in the portal** ([ADR 0052](docs/adr/0052-word-editing-in-portal.md)): documents are edited in the browser, and each save is a new version.
  - Headers, footers, tracked changes, comments, text boxes, footnotes, complex fields and exact layout are not kept in the edited version.
  - The original is never changed.
- **Policies** ([ADR 0053](docs/adr/0053-policy-notices-and-enforcement.md)):
  - import from Word, Markdown or PDF (PDF is text only);
  - an update notice with a countdown and "Send notice to everyone now";
  - optional enforcement that ends sessions after a warning and grace period (off by default);
  - a typed-name check against the account name (on by default);
  - an order agreement (MNDA) gate (off by default).
- **Receipts** ([ADR 0054](docs/adr/0054-receipts.md)):
  - one receipt per confirmed payment, as a branded PDF;
  - e-mailed and listed under Invoices → Receipts;
  - refunds add a refund note.
- **Discount limits:**
  - the percentage can be set from 0.01 % to 100 %, with two decimals;
  - a new "Set order total to" kind for $0.00 and $0.01 test orders;
  - limits are editable on the Discount codes page.
- **Cart suggestions:** a starter set built from the catalogue is seeded disabled, with a switch at the top of the page and "Enable all" / "Disable all".
- **Workflow export and import:** on by default, with Export, Export selected, Export all and Import on the Workflows page.
- **Side panel:** a stronger accent in both themes.

### Security

- **Sign-in bans** ([ADR 0050](docs/adr/0050-signin-bans-backoff-correlation.md)):
  - automatic, escalating IP bans for repeated sign-in failures;
  - loopback, trusted proxies and allow-listed entries are never banned, and nothing is banned while client addresses cannot be determined;
  - a break-glass command clears bans.
- **Back-off:** progressive rate-limit back-off, with `Retry-After`.
- **Correlated incidents** (`/admin/audit/incidents`):
  - covers brute force, spraying, stuffing, MFA fatigue, ban evasion and similar patterns;
  - incidents are forwarded to the SIEM as `security.incident.*` and `security.ban.*`.
- **Document conversion:** runs in the browser only, with size, page and ZIP-ratio guards, and the CSP keeps no `unsafe-eval`.

### Operations

- **Totals below the card minimum.** Stripe refuses card charges below its minimum (0.50 USD or the equivalent). `payments.small_totals` defaults to `waive`: the amount is recorded as waived and shown on the receipt. Set it to `block` to refuse such orders instead.
- **Migration `0006_increment_06`** (`d9b84c2`) is additive. There are no drops, renames or data rewrites.
  - **New tables (17):** `compliance_payment_receipts`, `compliance_receipt_refund_notes`, `order_task_notes`, `order_task_waivers`, `policy_enforcement_actions`, `policy_enforcement_preferences`, `policy_notice_preferences`, `policy_notice_recipients`, `policy_notices`, `protection_signin_bans`, `protection_signin_strikes`, `report_definitions`, `report_runs`, `security_correlation_state`, `security_incident_events`, `security_incident_timeline` and `security_incidents`.
  - **Other changes:** 13 added columns on 8 existing tables, and one enum widening (`promo_batches.discount_type` gains `set_total`).
  - **Indexes and keys:** only new indexes and foreign keys.
- **Runtime:** Node ≥ 22.13 and < 23. The upgrade commands are the same as for increment 05.
- **Upgrade notes:** [UPGRADE.md — increment 06 and migration 0006](docs/operations/UPGRADE.md#increment-06-and-migration-0006). They cover the service-worker and manifest headers, and the upload size for recordings and file uploads.
  - On managed Nginx or Caddy, the multipart limit stays at 256 MiB. Legacy Nginx rises from 55 MiB to 256 MiB.
  - Uploaded or captured audio sources follow the Files hard maximum, which is 100 MiB and configurable.

## Increment 05

### Added

- **Workflow export and import** (`/admin/workflows`), per [ADR 0042](docs/adr/0042-workflow-transfer.md). Enable `orders.workflow_transfer.enabled` first.
  - Export one workflow, a selection or all of them as an integrity-checked JSON package (`workflows.export`).
  - Import with a preview, then choose for each workflow to create it, add it as a draft or skip it (`workflows.import`, administrators, step-up).
  - Imports are always drafts. Automations are not transferred.
- **Cart suggestions** (`/admin/carts/suggestions`, `/cart`; [ADR 0043](docs/adr/0043-cart-upsell.md)): enable `feature.cart.upsell` (needs `feature.cart`). Up to three server-priced add-on, tier-upgrade or bundle-completion suggestions appear in the cart. Nothing is added without the customer's action. Administrators manage offers with `carts.upsells.manage`. `cart.abandoned_ttl_hours` (default 72) sets when inactive carts expire.
- **Discount codes and links** (`/admin/promotions`, `/promo`; [ADR 0044](docs/adr/0044-discount-codes.md)): enable `feature.promotions`.
  - Percent or fixed codes with scope, dates, limits, allow-lists and single-use batches of up to 5,000 codes.
  - Links (`/promo#promo=<CODE>`) carry the code in the URL fragment, and it is kept only in the browser tab.
  - Redemption is atomic at order creation. The "Largest discount per order" guard (setting `promotions.policy`, field `maxDiscountPercent`) defaults to 50%.
  - Codes work in the cart, at checkout and in the order wizard, not in API v1.
  - A redemption is released only when nothing was paid, no invoice is payable, no provider capture is pending and no online payment was ever started, and only once the order is in a cancel state; administrators can release one by hand under the same rule.
- **Policy acceptance log centre** (`/admin/policy-acceptances`; [ADR 0045](docs/adr/0045-policy-acceptance-log-centre.md)): Log, Coverage and Policy updates tabs, and a **Policies** tab on the admin customer profile. It is always on and read-only. Reading needs `policies.acceptances.read`; CSV export needs `policies.acceptances.export` and step-up, and is limited to 5,000 rows.

### Security

- **Discount code abuse controls:** each code check is rate limited per account and per address. After 5 failed checks in 15 minutes, checking is paused for 15 minutes, and `promotion.attempts_blocked` is sent to the SIEM. Every refusal uses the same message, a verified e-mail is required, staff cannot redeem for themselves, and codes are never logged.
- **Import package handling:** size, depth and count limits, strict schema, digest check (not a signature), and no rendering of imported text as HTML.

### Operations

- **Migration `0005_increment_05`**: additive only (8 new tables, 9 new columns on `orders`, `carts` and `policy_acceptances`, plus indexes and constraints). No existing column is changed or dropped. `deploy/upgrade.sh` applies it; see [UPGRADE.md](docs/operations/UPGRADE.md).
- **Reverse proxy:** the two workflow-import requests accept a body of up to 4,456,448 bytes; every other request keeps the 256 KiB limit. Refresh the nginx or Caddy configuration from `deploy/` when upgrading, otherwise larger workflow packages are refused by the proxy.
- All four features except the acceptance log are off after the upgrade. Switch them on under **Settings** (`/admin/settings`: "Workflow export and import") and **Features** (`/admin/settings/features`: "Cart suggestions (upsell)", "Discount codes and links").

## Increment 04

### Added

- **Workflow phases and requirements** (`/admin/workflows`): enable `orders.workflow_rules.enabled`, then publish a workflow version with phase locks, upload slots and acknowledgements.
- **Console order tools** (`/admin/orders`, `/admin/customers/:customerId`): create and reassign by capability with no switch; enable `orders.console_access.enabled` to grant or revoke delegated access.
- **Audio recording and conversion** (`/admin/files`): enable `files.audio_conversion.enabled` for browser recording and local WebM/Opus conversion; the original is retained.
- **Customer maintenance** (`/admin/maintenance`): enable the customer access notice and set a window separately from worker drain; staff and administrators can still sign in.
- **Knowledge Base and Help Centre** (`/admin/knowledge`, `/help`): enable `feature.knowledge` and publish customer-facing articles.
- **Community forum** (`/admin/community/settings`, `/community`): enable `feature.community` and configure categories, posting rules and moderation.
- **Referrals** (`/admin/referrals`, `/account/referrals`): enable `feature.referrals` and configure `referrals.program` for reward rules and approval.
- **Inbound API v1** (`/admin/api`, `/admin/api/log`): enable `publicApi.enabled` and issue scoped keys; eligible logged requests can be replayed with fresh verification.
- **Signed webhooks** (`/admin/integrations/webhooks`): enable `feature.integrations.webhooks`; configure inbound endpoints or outbound subscriptions and review or rerun eligible deliveries.
- **Cookies and consent** (`/admin/privacy`): enable `feature.privacy.consent` for the preference centre and ledger; `feature.integrations.posthog` and `feature.integrations.clarity` separately gate their vendors.
- **Cart and checkout** (`/admin/carts`, `/cart`): enable `feature.cart`; server-side pricing, orders and invoices work without an online payment provider.
- **Hosted online payments** (`/admin/payments`): set `payments.config.provider` to Stripe or Square after testing; `none` keeps invoice payment. [ADR 0035](docs/adr/0035-hosted-checkout-payments.md) partially supersedes ADR 0014.
- **Storage Copy log** (`/admin/storage/copies`): no separate switch; records attempts when order files, backups or SharePoint order data are copied to enabled destinations.

### Changed

- **Customer navigation** (customer portal): desktop sidebar, smaller-screen drawer and phone shortcuts with More, with no separate switch; feature-dependent links stay hidden while off.
- **Theme and responsive layout** (portal and console): System, Light and Dark are available without a feature switch; shared controls and layouts adapt to screen size.
- **Accessibility** (`/accessibility`): public accessibility information and UI designed and tested against WCAG 2.2 AA; see the [verification record](docs/verification/ACCESSIBILITY.md) for coverage and gaps.
- **Unknown mail outcomes** (`/admin/mail`): no automatic resend or failover; an administrator may queue a separate send after fresh verification and explicit acknowledgment of duplicate risk. No feature switch.

### Security

- **Application Protection** (`/admin/protection`): starts in Detect mode; review events before switching to Enforce or adding IP/country controls. Rate-limit budgets remain bounded.
- **Session centre and restrictions** (`/admin/sessions`, `/admin/sign-in-log`, `/admin/session-restrictions`): logs and session-ending tools are available by capability; restrictions apply only as configured.
- **Payment confirmation** (`/admin/payments`): enabled providers require both a valid webhook and matching payment details fetched from the provider; the browser return cannot mark an invoice paid.

### Operations

- **Native upgrade** (`deploy/upgrade.sh`): `0003_increment_04` is additive, with 48 new tables and 10 nullable columns on existing tables. Keep the encrypted backup and keys off-host before migration.
- **Media and country data**: native install, upgrade and the image include FFmpeg and `prlimit` for optional audio conversion. The operator provides any optional country MMDB locally; no network lookup.

### Added — part B, console order workspace

- **Console order page** (`/admin/orders/:orderId`): a header with Rename order, Change reference, Reassign customer, Invoice and Refund, then status, payment and total badges. The tabs, in order, are Overview, Phases, Intake, Files, Messages, Automation, Sync, Invoices, Refund, Order history, Acceptances, Notes and Sharing. Each has its own address, and on narrow screens they become a drop-down list. No feature switch.
- **Rename an order**: needs `orders.rename` (staff and administrators). The check is version-aware and the reference does not change. Each rename writes the audit event `order.renamed`, which records lengths only, and keeps the old and new names in the order's name history. Staff see "Renamed: old → new" in Order history; customers see "Order renamed".
- **Order history** (replaces Activity): the order's status transitions next to its audited activity, paginated and filterable by category. Customers see only the subset meant for them.
- **Automation tab** (formerly Production), per [ADR 0041](docs/adr/0041-order-automation-tab.md):
  - The Phase I and Phase II cards say why a button is disabled.
  - Pipeline history per order, with Retry for failed dispatches.
  - Redeliver needs `orders.production.redeliver`, step-up, a reason and the phrase `REDELIVER`.
  - Optional Phase III and Phase IV endpoints, hidden until configured.
  - "Run actions" for workflow stage automations needs `orders.automations.run`.
- **Refunds**, per [ADR 0038](docs/adr/0038-provider-refunds.md), which supersedes "refunds are manual" in ADR 0035:
  - Stripe and Square refunds go through the provider's API, idempotent per refund; an unknown outcome is reconciled and never resent.
  - Manual payments get recorded refunds.
  - Needs `payments.refund` (administrators), step-up and the phrase `REFUND ORDER`.
- **Policy acceptance gateway**, per [ADR 0039](docs/adr/0039-policy-acceptance-gateway.md): a workflow gate at order start or before a named step, with a checkbox or typed-name signature. The server refuses work on the order until each acting user accepts, and the evidence is append-only. There is an Acceptances tab and a printable receipt.
- **Order file sync and folder routing**, per [ADR 0040](docs/adr/0040-order-file-sync-folder-routing.md):
  - Folder templates per slot, with a workflow default, edited in the workflow designer and validated on save and at copy time.
  - Uploads, recordings and converted audio are copied to the connections assigned to order files.
  - Per-order SharePoint sync (or File sync) tab, with Retry for failed transfers (`files.manage`).

### Operations — part B

- **Migration `0004_increment_04_part_b`**: additive only. It adds 3 tables (`order_name_history`, `order_policy_acceptances`, `payment_refunds`), 13 nullable columns and indexes, and is applied by `deploy/upgrade.sh`. See [UPGRADE.md](docs/operations/UPGRADE.md).

## [Unreleased]

### Added

- Increment 03 (administration and integrations). See `docs/engineering/INCREMENT_03_CONTRACT.md` and ADRs
  0024–0028. Everything below ships turned off until an administrator configures it.
  - **E-mail delivery**: sender name and address, reply-to, an audit copy mailbox (a copy of every outgoing
    message, with one-time links removed), SMTP and Microsoft Graph transports with a primary and a secondary
    route (the secondary is used only when the primary definitely did not accept the message), optional
    encrypted retention of sent content, and a "View message" action on the Mail page.
  - **E-mail template centre**: system templates for registration, password reset, maintenance windows, order
    confirmation, invoices and more; custom templates; rich HTML or plain text; declared placeholders;
    versions with publish and restore; inert preview and test send.
  - **Settings forms**: every setting can be edited through a generated form, with the JSON editor kept as a
    second tab.
  - **Order workflow designer**: step-by-step wizard and a drag-or-keyboard canvas over the same draft, with
    validation, "Tidy layout", and versioned publishing (existing orders keep their version).
  - **Automations**: event, schedule and manual triggers; conditions; actions (templated e-mail, in-app
    notice, webhook); wizard and canvas builders; test without sending; run history; portal-wide switch and
    rate limits.
  - **Microsoft Entra ID single sign-on** (OpenID Connect, one tenant): configuration page, "Sign in with SSO"
    button on the sign-in page when enabled, account linking, optional first-sign-in account creation (never
    administrators), local break-glass sign-in for administrators, and a host-side `recover-admin` command.
  - **Storage connections**: Amazon S3, Wasabi, Backblaze B2, custom S3-compatible, Azure Blob, Dropbox,
    Google Drive, SharePoint library and OneDrive for Business as copy destinations for order files and
    backups, with per-provider forms, connection test, and outbound allow-list presets.
  - **SharePoint order sync**: one-way mirror of order rows to a SharePoint list, with backfill and per-order
    status.
  - **Off-site backups**: verified encrypted backups can be copied to assigned storage connections; the
    Backups page shows a 3-2-1 status computed from real verified copies.
  - **Native upgrade**: `deploy/upgrade.sh` and `docs/operations/UPGRADE.md`; the `native-install` workflow
    now also installs the previous release, adds data, upgrades and smoke-tests.

### Changed

- Customer IDs for new customers are `RPCUS-` followed by nine characters from 0-9 and A-Z drawn from the
  operating system's random source. Existing customers keep their ID.

- Native auto-installer for fresh Ubuntu 26.04 LTS servers (amd64 and arm64). Installs prerequisites and
  checksum-pinned Node.js and pnpm, can add swap, and configures public or self-signed TLS for a fixed portal
  host and optional redirect alias. It loads the bundled offerings and saves the first administrator's
  temporary password in a root-only file with one-time display. See the [operator guide](docs/operations/AUTO_INSTALL.md).
- Docker Compose stack for evaluation and testing on any host name (`deploy/docker/`): digest-pinned image
  build, generated secrets in volumes, MySQL 8.4 with required TLS and least-privilege accounts, Caddy with
  automatic certificates, a one-command server setup (`install-vps.sh`) and an operator wrapper
  (`rp-docker.sh`). The `container` workflow builds and exercises the stack end to end.

### Fixed

- Dialogs no longer make the browser report a Content-Security-Policy violation: the scroll lock used by the
  dialog library tried to add a `<style>` element, which the portal's policy forbids. It now relies on rules in the portal's own stylesheet.
- `deploy/upgrade.sh` no longer stops at the draining phase with "clean shutdown not proved": it read each
  service's exit record after disabling the service, when systemd had already dropped the record. It now
  stops, checks and then disables, and the refusal prints the record it read.
- E-mail confirmation: a confirmation link followed inside the portal while the "Confirm your email" page
  is already open is now used (the preview profile's demo link did nothing before), the server is called
  once per link, and a signed-in person whose address is already confirmed sees "Email confirmed" with
  "Continue" instead of a "Send a new link" button that had nothing left to do.
- Removing analytics vendor data no longer throws where the browser refuses cookie access (for example a
  sandboxed frame).
- Forced password change after the first sign-in: the page now asks for the "Temporary password" (with a
  hint), no longer shows the misleading advice about passwords "used here before", reports a wrong
  temporary password on that field, and gives password managers the account's sign-in name so that a
  password saved for another account on the same address is not filled in.

## [0.1.0] - Unreleased

### Added

- Initial secure rebuild of the ReadyPackets customer portal, staff workspace and administration console:
  local authentication with mandatory MFA, modular server (identity, assurance, orders, files, engagement,
  compliance, audit center, SIEM forwarding, platform settings, jobs and mail outbox, portable export/import,
  backup, integrations), hardened HTTP edge, and the React client.
- Portable package contract v3 with a standalone verifier and a deterministic synthetic golden fixture.
- Continuous integration and security scanning workflows, Dependabot configuration, code owners, issue and
  pull request templates, `SECURITY.md`, and the SDLC guide.

### Security

- Security reviews and their remediation status are recorded in `docs/security/`.
