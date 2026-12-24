# Increment 13 contract — default order folders (template) and creation for every order

Lead: /root. Branch: `feat/increment-13` (from `main` 7d542b5). Migration: `0013_increment_13` (additive only).

## Request (owner, 2026-12-04, message 44)

> have the SharePoint automatically create the folders for each order and create a section in the admin panel that can be used to modify the default folder creation to be able to add folders and subfolders as well as remove them.

Evidence: five screenshots of a document library. An order folder holds one folder per phase, and each phase folder holds four sub-folders whose names differ from phase to phase. The portal today (increment 11) can only create two folders per phase (the phase's Document folder and Audio folder), only on destinations that already receive order files, and only for orders that change after the upgrade.

Never copy a folder, order or customer name from the screenshots into code, tests or documents. Use synthetic names (`Zeus Greene`, `RPCUS-A1B2CJJG5`, project `Ice Queen`; folders such as `Stage One/Notes`).

## Findings (lead, read from code at 7d542b5)

1. `storage.ensure_order_folders` (increment 11) already runs on every order change, but `resolve()` in `server/modules/storage/index.ts` returns no destination unless a Microsoft 365 connection is assigned to `order_files` (route A) or selected in a phase (route B). An installation with neither creates nothing.
2. The folder plan (`shared/orderFolderPlan.ts`) comes only from the pinned workflow: phase Document / Audio folders. There is no place to add other folders.
3. Existing orders get folders only on their next change or with "Create folders now" on the order page (increment 11 D5 left bulk creation out).
4. Limits already enforced: 8 segments per path, 80 distinct folder levels per order and destination, `isResolvedOrderFileFolder` segment rules. Nothing is ever deleted, renamed or moved in Microsoft 365.

## Decisions

### D1 — the template (shared, pure, tested)

`shared/orderFolderTemplate.ts` (pure, no I/O), owner orders maintainer.

- Shape: `OrderFolderTemplateNode = { name: string; children: OrderFolderTemplateNode[] }`; the template is `{ folders: OrderFolderTemplateNode[] }`. Literal names only. No tokens: `{` and `}` are refused, so tokens can be added later without ambiguity.
- Name rules (one exported `orderFolderNameIssue(name): code | null`, used by server and client): NFC; 1 to 80 characters and at most 120 UTF-8 bytes; equal to its trimmed form; does not end with `.`; none of `/ \ % # : " < > ? * | { }` or control characters; not reserved (the `reserved` rule of `shared/orderFileFolder.ts`; export it rather than copying it). The result must also pass `isResolvedOrderFileFolder([name])`.
- Tree rules: at most 4 levels; at most 60 folders in total; sibling names unique ignoring case (SharePoint is case-insensitive) after NFC.
- Exports: zod schema `orderFolderTemplateSchema` (strict, depth-bounded, not recursive without a bound), `validateOrderFolderTemplate(template) → issues[]` (`{ path: number[]; code }`, fixed codes: `NAME_EMPTY`, `NAME_TOO_LONG`, `NAME_INVALID_CHARACTER`, `NAME_RESERVED`, `NAME_TRAILING`, `DUPLICATE_SIBLING`, `TOO_DEEP`, `TOO_MANY`), `flattenOrderFolderTemplate(template) → string[][]` (every node's path, parents before children, template order), `parseOrderFolderOutline(text) → { folders, issues }` (one path per line, segments separated by `/`, blank lines ignored, at most 200 lines of at most 400 characters; merges into a tree; reports the line number of a bad line), `countOrderFolders`.
- Constants exported: `ORDER_FOLDER_TEMPLATE_MAX_DEPTH = 4`, `ORDER_FOLDER_TEMPLATE_MAX_FOLDERS = 60`, `ORDER_FOLDER_NAME_MAX = 80`.

### D2 — the plan includes the template

`shared/orderFolderPlan.ts`, owner orders maintainer.

- `resolveOrderFolderPlan(source, values, template?)`. `template` is the flattened relative paths (already validated; validate again here and drop + count what is invalid).
- **Order folder on route A** = `orderFolderBaseOf(source.template)`: the template segments before the first segment that holds `{phase}` or a file token (`{slot}`, `{yyyy}`, `{mm}`), expanded with the order tokens. The base must contain `{order_ref}` or `{order_name}`; otherwise the template folders are not created on route A for that workflow (each counted in `orderFilesSkippedInvalid`) and the plan reports `templateBase: "missing"`. With the default template the base is `customers/{customer_ref}/orders/{order_ref}`.
- **Order folder on route B** = the frozen `[customer_folder, order_number]` root. Template paths are added (relative to that root, like the phase folders) for every route B destination of the order.
- Order of entries: workflow folders first (unchanged), then template folders in template order. Same de-duplication (case-insensitive at the storage side), same 8-segment and 80-folder limits; an over-limit or invalid entry is dropped and counted, never thrown.
- With no template (or an empty one) the plan and its hash are byte-for-byte what they are today. A test pins this.
- New pure export `orderFolderBaseOf(template)` returns `{ segments: string[] (unresolved), hasOrderToken: boolean }` for the admin page hint.

### D3 — storage: template store, destinations, plan, folder list

Owner portable ops maintainer. Migration `0013_increment_13` (additive only).

- Table `storage_order_folder_templates` (immutable versions; the current template is the highest `version`; no row = empty template): `id`, `version` (unique, starts at 1), `template` JSON (the validated tree), `extra_connection_public_ids` JSON (see below), `folder_count`, `created_by_user_id`, `created_at`. Keep the newest 50 versions (prune inside the save transaction).
- tRPC (all `storage.manage`, admin, full session):
  - `storage.orderFolderTemplate.get` → `{ version, folders, extraConnectionPublicIds, folderCount, updatedAt, updatedByName | null, connections: [{ publicId, name, kind, enabled, usedFor: ("order_files" | "phase_files")[], selectable }], limits }`. `connections` lists Microsoft 365 connections only.
  - `storage.orderFolderTemplate.save({ expectedVersion, folders, extraConnectionPublicIds })` → new version. **Step-up required** (same mechanism as the other storage mutations that require it). Validates with D1 on the server; refuses with `ORDER_FOLDER_TEMPLATE_INVALID` and the issue list. `expectedVersion` mismatch → `CONFLICT` / `ORDER_FOLDER_TEMPLATE_CHANGED`. `mutation` rate limit. Serialised: concurrent saves cannot both win (lock a singleton or rely on the unique `version` and translate the duplicate-key error to the conflict).
- **Extra destinations.** `extraConnectionPublicIds` (at most 5) are Microsoft 365 connections (`sharepoint`, `onedrive`) that get order folders even though they receive no order files. Each must exist, be enabled, be a Microsoft kind and support the `order_files` purpose at save time; `resolve()` re-checks all of that on every use (a disabled or removed connection is simply not a destination; no error). For folder purposes an extra destination is treated exactly as a route A destination: workflow route A folders plus template folders under the route A order folder. Route label in the views: `order_folders`.
- `resolve()` loads the current template once per call in the same transaction and passes it to `resolveOrderFolderPlan`. The existing change listener, ledger, hash, fences, retries, alerts and trash hooks are unchanged; a changed template changes `plan_hash`, so the next change to an order (or the bulk run, D4) stages the job. Saving a template stages nothing by itself.
- `storage.orderFolders.forOrder` additionally returns, per destination, `paths: string[]` (each path joined with `/`, at most 80) and `templateBase: "ok" | "missing" | "not_applicable"`. Same authorization as today (`orders.read_all` plus order read). Paths contain the customer and order references the caller can already see on the order; they are returned to the browser only, never logged or audited.
- Audit (`category: integration`): `storage.order_folder_template.updated` with `safeCounts: { version, folders, added, removed, extra_destinations }` only. No folder names in audit, logs, alerts or job payloads.
- Removing a folder from the template never deletes anything in Microsoft 365. It only stops the folder being created for orders provisioned later.

### D4 — existing orders (bulk run)

Owner portable ops maintainer (Orders port by orders maintainer).

- tRPC `storage.orderFolders.bulkStart({ scope: "open" | "all" })` (`storage.manage`, **step-up**, `expensive` rate limit) and `storage.orderFolders.bulkStatus` → `{ run: { state: "running" | "completed" | "failed" | "canceled", scope, scanned, staged, startedAt, finishedAt, reasonCode } | null, eligibleOrders: { open, all } }`; `storage.orderFolders.bulkCancel` (`storage.manage`).
- Table `storage_order_folder_runs`: `id`, `public_id`, `state`, `scope`, `cursor_order_id`, `scanned`, `staged`, `template_version`, `requested_by_user_id`, `job_public_id`, `reason_code`, `created_at`, `updated_at`, `finished_at`. At most one `running` run (enforced in the database, not only in code).
- Job `storage.ensure_order_folders_bulk` `{ runPublicId }`: walks live orders (not trashed, not tombstoned) by ascending id from the cursor in batches of at most 50; for each order, in its own transaction, takes the order row lock first (same lock order as order mutations) and calls the existing `stage(order, tx, "auto")`, which stages a per-order job only when the plan hash or destination version differs. So an order that is already up to date costs no provider call. Advances the cursor and counters in the same transaction as the batch bookkeeping; re-enqueues itself until done; stops when the run is no longer `running`. `retrySafe`.
- Pacing: per-order jobs staged by a bulk run are spread so that at most 60 become runnable per minute (pass `runAt` through `stage`). Provider throttling is already handled per job (Retry-After, backoff).
- Orders port `orders.listOrderIdsForFolders({ afterId, limit, scope }, tx)` → `{ id, publicId }[]` (open = not in a terminal status). Read-only, no PII.
- Audit: `storage.order_folders.bulk_requested` (actor, scope, eligible count), `storage.order_folders.bulk_completed|bulk_canceled|bulk_failed` (`safeCounts: { scanned, staged }`).

### D5 — admin section and order page

- **Page** `/admin/storage/order-folders`, nav "Order folders" in group Integrations after "Storage connections" (`storage.manage`). Owner recovery ops maintainer. Sections:
  1. **Default folders** — the tree editor. Starts empty ("No default folders yet"). Actions: Add folder (top level), and per folder: Add subfolder, Rename, Move up, Move down, Remove. Removing a folder that has subfolders asks for confirmation and says how many go with it. "Add several at once" opens a dialog with a text box (one path per line, for example `Stage One/Notes`), using `parseOrderFolderOutline`; bad lines are listed with their line number and nothing is added until the text is clean. Inline validation with `orderFolderNameIssue` and the tree rules; a count "n of 60 folders". Save (step-up) and Discard changes; an unsaved-changes warning on leaving. A permanent note: "Removing a folder here does not delete anything in Microsoft 365. Folders already created stay where they are."
  2. **Where folders are created** — the Microsoft 365 connections from `get`: those already used for order files or phases are listed as always included; the others have a checkbox (the extra destinations). When no connection would receive folders, a warning says so and links to Storage connections. A hint shows the order folder: "Inside each order's folder, for example `customers/RPCUS-A1B2CJJG5/orders/RP-000123`" (default template; the page says a workflow's own storage folder setting changes this).
  3. **Existing orders** — "Create folders for existing orders": scope choice (Open orders / All orders) with the eligible counts, confirmation dialog, step-up, then progress from `bulkStatus` (polled while running, bounded like the order page: stops on error and after completion), Cancel. Disabled with an explanation while there are unsaved changes.
  4. **Folders your workflows create** — read-only list per published workflow and phase of the phase Document and Audio folder (from D6), so the administrator can keep names consistent with the template.
- **Tree editor accessibility.** Nested lists with ordinary buttons (not an ARIA tree widget). Each button's accessible name includes the folder's full path. After Add, focus moves to the new name field; after Remove, to the previous sibling, else the parent, else the Add folder button. Changes are announced in a polite live region. 44 px targets, visible focus, no information by colour alone, no horizontal scrolling at 320 px (indent capped), works in dark theme and forced colours. Move up/down instead of drag and drop.
- **Order page**, "Folders in Microsoft 365" section (owner UI foundation maintainer): a "Show folders" disclosure per destination listing `paths`; the `order_folders` route label ("Order folders only"); when `templateBase` is `missing`, a plain sentence: the workflow's storage folder has no order folder (no `{order_ref}` before `{phase}`), so the default folders were skipped.

### D6 — what workflows create (read-only)

Orders port `orders.listWorkflowFolderSummaries(tx)` (owner orders maintainer): for each published workflow (current version), `{ workflowPublicId, name, format, storageFolderBase: string (unresolved, from orderFolderBaseOf), hasOrderToken, phases: [{ key, label, documents: string, audio: string }] }` with `{phase_key}` already replaced and other tokens left as written. At most 100 workflows. Exposed as `storage.orderFolderTemplate.workflowFolders` (`storage.manage`).

### D7 — not in this increment

Per-workflow templates; tokens in template names; moving files into template folders (files still go where the workflow's phase settings send them); deleting or renaming folders in Microsoft 365; Dropbox and Google Drive; restoring an earlier template version from the page (versions are kept in the table).

## Amendments

### A1 — rulings on storage questions (lead, 2026-12-04)

- Return shapes: `save` → `{ version }`; `bulkStart` → the same shape as `bulkStatus`; `bulkCancel()` → `{ canceled }` for the latest active run.
- Pacing may use an additive nullable `next_order_run_at` column on `storage_order_folder_runs`.
- A template saved while a run is in progress does not stop the run. Every resolve reads the current template. `template_version` on the run is the starting version; `bulkStatus` adds `templateChangedSinceStart`, and the page then says to run it again. Saving the template is never blocked by a run.
- `usedFor: "phase_files"` means an active, approved phase-mode destination; it does not mean every order uses it. Such a connection stays selectable as an extra destination. `selectable` = enabled, Microsoft kind, supports the `order_files` purpose, and not currently assigned to `order_files`. In section 2 of the page only `order_files` connections are described as "included for every order"; phase destinations are described as "included for orders whose workflow phase selects it".
- Orders port `countOrderIdsForFolders(tx)` → `{ open, all }` for the eligible counts.

### A2 — security design review rulings (HTTP security maintainer on 030f233; lead decisions)

These replace the earlier text wherever they differ, including A1's third point.

**Order folder anchor (D2, blocker).**
- The route A order folder must contain `{order_ref}` before `{phase}` or any file token. `{order_name}` alone is not enough: names repeat and collide after sanitising. No fallback. Without it `templateBase` is `missing` and no template folder is created on route A for that workflow.
- On an **extra destination** (`order_folders`) with `templateBase: "missing"` nothing at all is created, not even the workflow's own route A folders, so a newly approved library never receives shared, order-less paths. Existing route A destinations keep today's workflow-folder behaviour unchanged.
- Route B: the frozen root's order segment comes from the order reference (`managedOrderRootNames`), so it is a valid anchor. A test pins that.

**Extra destinations are an explicit approval (D3, blocker).**
- Stored as `extra_destinations: [{ connectionPublicId, destinationVersion }]` (replaces `extra_connection_public_ids`). Saving is the step-up approval of that exact connection at that exact destination version.
- A connection is accepted at save time only if it passes the same checks an `order_files` assignment requires (enabled, Microsoft kind, provider supports `order_files`, and whatever test/authorisation state the assignment guard demands). Use the existing shared guard; do not write a second one.
- `resolve()` includes an extra destination only when the live connection still passes that guard and its `destinationVersion` equals the approved one. A retargeted connection is not a destination until an administrator approves it again; `get` reports it as `needsReapproval`. The existing worker fences (ledger row destination version, enabled state, `beforeWrite`) apply unchanged, so a queued job never writes to the old or the new location after a retarget.
- An extra destination is used for folder creation only. It never becomes a file-copy destination.
- Folder creation stays under the connection's configured root, one segment at a time, create-or-reuse with `conflictBehavior: fail`; an existing item that is not an ordinary folder (a file, a shortcut or remote item) is a refusal with a fixed reason code, never a rename or a follow. Portable ops maintainer confirms this in the Graph adapter and adds the missing test if there is none.
- When one connection is a destination through more than one route, its paths are merged, de-duplicated and capped at 80 together (as today).

**Bulk run (D4, blocker and medium).**
- Start pins the template version and an upper order-id watermark; the scan never goes past the watermark. Eligible counts are as of the start transaction.
- Per order, one transaction in this order: lock the order row → re-check live, not tombstoned, in scope → lock the run row and check `state = running` and the job claim → stage and advance cursor and counters. Nothing waits for an order row while holding the run row. An order is staged at most once per run.
- If the current template version differs from the pinned one, the run ends `canceled` with reason `TEMPLATE_CHANGED` (the page says: the default folders changed, start again). Saving the template is never blocked by a run. `templateChangedSinceStart` from A1 is dropped.
- Start, cancel and finish are compare-and-set on the concrete run id and state. `bulkCancel({ runPublicId })`: a stale cancel cannot cancel a later run. Cancel needs a full live admin session with `storage.manage` and the `mutation` rate limit, **no step-up**: it only stops further scheduling, which is the safe direction. Folder jobs already queued still run; the page says so.
- One running run enforced in the database (covering start and enqueue). A worker that fails permanently leaves the run `failed` with a reason code and its counters.
- **Back-pressure instead of a fixed rate alone.** Per-order jobs from a run are spaced at most 12 per minute (durable: `next_order_run_at`). Before each batch the bulk job counts `pending` rows in `storage_order_folder_sets`; when more than 30 are pending it stages nothing and re-enqueues itself in 60 seconds, so throttled or failing provider work pauses the run. No progress for 6 hours ends the run `failed` / `BULK_STALLED`. The jobs worker runs at most two jobs at once, which bounds provider concurrency. Within one per-order job, each distinct folder level costs at most one lookup and one create per destination (cache parent ids for the duration of the job). No database lock is held across a provider call (as today).
- Normal staging and bulk staging of the same order keep the existing hash and reservation rules; a bulk run never moves an already queued job earlier.

**Names and paths (D1 to D3, medium).**
- One validator, used on what is stored and again on the resolved segment arrays. Names must already be NFC (the server refuses non-NFC; the page normalises as the administrator types). Refused: empty, `.`, `..`, the listed delimiters, any `\p{C}` character (controls, bidi and invisible format characters, lone surrogates, private use), reserved names matched case-insensitively (device names with or without an extension, `.lock`, `desktop.ini`, a `~$` prefix, `_vti_` anywhere).
- One caseless key (`orderFolderNameKey`, locale-independent, exported from the shared file) is used for sibling uniqueness, de-duplication and the 80-level budget. It is a comparison key only; the path sent to the provider is the NFC name as typed.
- Path budget: a template path is dropped and counted when the connection's configured root folder plus the resolved path is longer than 320 characters (Microsoft's 400-character limit also counts the site and library part, which the portal does not know).
- Segments are encoded once by the adapter; no raw Graph URL concatenation (confirm, no change expected).

**What is shown and logged (D3, D5, D6, medium).**
- `forOrder` returns `paths` only to a caller with `storage.manage` (plus order read); for other staff `paths` is `null` and the disclosure is not rendered. Paths are relative to the connection's configured root and are labelled "Planned folders" (planned, not confirmed to exist). No provider URL, site, drive or item id.
- `workflowFolders` needs `storage.manage` and the capability the workflow designer list requires.
- No folder name in audit rows, logs (including request logs and provider error bodies), alerts, job payloads or job failure text: fixed codes and counts only. Tests cover a provider error that echoes a folder name. On the admin page, name fields carry the project's existing masking attributes for PostHog and Microsoft Clarity.

**Upgrade and churn (low).**
- Golden tests: with no template row, and with an empty template and no extra destination, the serialised plan and hash are byte-identical to increment 11 for route A, route B and mixed fixtures. The hash covers only the effective paths per destination (never the template version or view fields). The migration stages nothing.
- Saving a template identical to the current one creates no new version (`save` returns the current `version` and `changed: false`).

### A3 — clarifications to A2 (HTTP security maintainer; lead decisions)

- **Revoking an extra destination.** The worker's existing re-check (`readCurrent`, also run as `beforeWrite`) calls `resolve()`, which reads the current template. A removed extra destination is therefore no longer a destination (the job stops with `DESTINATION_INACTIVE`), or, if the connection still qualifies through route A or B, its plan hash differs (the job stops with `PLAN_CHANGED`). A queued job never writes on the strength of a revoked approval. A test pins both cases.
- **Path length.** The 320-character budget is the portal's own conservative limit, not a guarantee of Microsoft's 400-character limit, because the site and library part is not known. When the provider refuses a path as too long, the result is a fixed, non-retryable reason code and no other target is tried. Documents must not promise that every path fits.
- **`Forms`.** A template-added path, and any path on an extra destination, whose first segment is `Forms` (ignoring case) is dropped and counted. Existing route A paths are not changed (hash stability).
- **`{order_ref}` untruncated.** If the order reference does not survive sanitising unchanged (it would be truncated or altered), the base is `missing`.
- **Concurrency bound.** The two-jobs-at-once bound is per worker process. The supported deployments run one worker process (`readypackets-worker.service`, one worker container); UPGRADE.md and the admin guide say so where the run is described. The pending count used for back-pressure includes delayed and retrying work (those rows stay `pending`).

### A4 — implementation rulings (lead, 2026-12-04)

- **Rate limits.** `orderFolderTemplate.save` and `orderFolders.bulkCancel` use the `api` category, as the existing storage admin mutations do; `bulkStart` uses `expensive`.
- **Orders ports.** `listOrderIdsForFolders({ afterId, throughId?, limit, scope })` (`throughId` inclusive) and `countOrderIdsForFolders(tx)` → `{ open, all, upperOrderId }`.
- **Migration.** Three statements: two `CREATE TABLE` and one additive index on `storage_order_folder_sets` for the pending check (`LIMIT 31`). Run columns include `upper_order_id` and `next_order_run_at`.
- **Watchdog.** A job `storage.check_order_folder_bulk` (no provider call, no names) marks a run `failed` when its job was lost or exhausted, and applies the 6-hour stall limit. `bulkStatus` stays read-only.
- **Comparators.** Existing route A and B workflow paths keep the increment 11 comparison, de-duplication, 80-level budget and hash serialisation exactly. `orderFolderNameKey` applies to template-added paths, to everything on an extra destination, and when a template path is compared with a workflow path (the template path is dropped as the duplicate).
- **Extra destinations and slot templates.** On an extra destination every route A path must lie under the workflow's resolved order folder; any other path (for example an order-less slot template) is filtered and counted.
- **Provider refusal for length.** Reason code `PROVIDER_PATH_TOO_LONG`, terminal, not retried.

## Upgrade behaviour

Nothing changes on upgrade: no template row means an empty template, no extra destinations and identical plan hashes, so no folder job is staged because of the upgrade.

## Ownership

| Part | Owner |
| --- | --- |
| D1, D2, D6 port, Orders port for D4, tests, `orders/API.md` | orders maintainer |
| D3, D4 (migration, schema, service, tRPC, job, audit), tests against `graphDriveFake`, `storage/API.md` | portable ops maintainer |
| D5 page `/admin/storage/order-folders` + component and a11y tests | recovery ops maintainer |
| D5 order page changes + tests; a11y review of the tree editor | UI foundation maintainer |
| Audit catalogue / SIEM mapping for the new events | audit maintainer |
| Docs: ADMIN_GUIDE, CHANGELOG, STATUS, APPLICATION_CONTEXT, UPGRADE.md (migration 0013), go-live rows `FTP-*`, session log `2026-12-04-session-03.md` | platform maintainer |
| Independent tests of the whole path; isolation and authorization probes for every new procedure | assurance maintainer |
| Security review: design now, code when landed | HTTP security maintainer |
| Contract, integration, lint/typecheck/tests/build, live QA, PR, merge, preview | lead |

## Rules for everyone

- Shared working tree on `feat/increment-13`: commit only your own paths with `scripts/dev/commit.sh "<msg>" <paths>` (adds the co-author trailer once; never add a second). No `git stash`, no force push, no `pkill -f`, no branch switching in the shared tree. `source scripts/dev/env.sh` first; typecheck with `scripts/dev/tc.sh`; eslint/vitest under `flock /tmp/rp-light.lock pnpm exec …`; run only the test files you touch (the lead runs the full suite when the tree is quiet).
- Synthetic data only. No real Microsoft 365 tenant is available: tests use `graphDriveFake`; say "not verified against a real tenant" in reports.
- The repository is public: no secrets, no host names, no customer data.
- If the contract is wrong or unclear, message the lead before deviating. Report back with commit hashes, the exact commands you ran and their results, and what you did not verify.
