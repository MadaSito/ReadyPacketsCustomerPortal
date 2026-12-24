# Increment 11 contract — order folders created in Microsoft 365 ahead of files

Lead: /root. Branch: `feat/increment-11` (from `main` 8c34be0). Migration: `0011_increment_11`.

## Request (owner, 2026-12-04)

> when orders sync to Sharepoint it should create the folders that are set in the order workflow configuration if the folders dont exist

Evidence: a SharePoint library where an order folder holds a single sub-folder, `unphased`.

## Findings (lead, read from code at 8c34be0)

1. Folders are only ever created as a side effect of writing a file (`adapter.put`). Nothing creates a folder for an order ahead of its files.
2. Two routes write order files to Microsoft 365:
   - **Route A, storage assignment `order_files`** (`storage/fileCopies.ts`, job `storage.copy_order_file`). Path = slot template, else workflow "Default storage folder", else `customers/{customer_ref}/orders/{order_ref}/{phase}`. `{phase}` is the legacy phase *label* of the file's status (`orders/folders.ts`), or the literal `unphased` when the status has no phase.
   - **Route B, managed Microsoft 365 file sync** (`storage/managedFileSync.ts`, job `storage.copy_managed_order_file`), phases-first (format 3) workflows only. Path = `[customer folder, order folder, ...phase Document folder | Audio folder]` on the destinations selected in the phase (Originals, Conversion staging, Intake delivery; default "Do not transfer").
3. The per-phase **Document folder** / **Audio folder** settings (defaults `{phase_key}/Docs`, `{phase_key}/Audio`) are used by route B only. Route A ignores them.
4. `unphased` appears for a file whose status belongs to no phase: every file of a workflow without phases, and loose statuses elsewhere.

## Decisions

### D1 — one folder plan per order (pure, shared, tested)
`shared/orderFolderPlan.ts` (pure, no I/O) + Orders port `orders.getOrderFolderPlanSource({ orderPublicId }, tx)` (the unresolved source; the pure resolver is in the shared file) reading the order's **pinned** workflow version only.

- **Phases** = `stageModelOf(definition).stages` (explicit for format 3; derived for formats 1 and 2, so every workflow has phases).
- **Phase folder of a phase**, per kind (`documents`, `audio`):
  - format 3: the phase's configured Document folder / Audio folder (`stage.folders`), resolved with the stage tokens (may be several segments);
  - formats 1 and 2: one segment, the phase label (legacy phase label, else the status staff label) — legacy phased workflows keep today's paths.
- **Route A plan**: workflow template (or the default), with `{phase}` replaced by the phase folder (all its segments). One entry per phase and kind, de-duplicated. A template without `{phase}` yields that single folder. A template segment that depends on the file (`{slot}`, `{yyyy}`, `{mm}`) and everything after it is not pre-created (the plan stops at the last file-independent segment). Slot templates: resolved for each slot of each status with `{slot}` = slot key and `{phase}` = that status's phase folder; date tokens truncate as above.
- **Route B plan**: for each format-3 phase with at least one selected destination: `[customer, order, ...Document folder]` and `[customer, order, ...Audio folder]` for every destination selected in that phase, using the frozen order root (`storage_managed_order_roots`; created now if absent, same rule as receipts).
- Limits: at most 8 segments per path (existing `copySegment`/`validSegments` rules; the 8 is unchanged), at most 80 folders per order and destination. An over-limit or invalid entry is dropped from the plan and counted (`skippedInvalid`); it never blocks the rest.
- Workflow save: a format-3 workflow whose route A template + longest phase folder exceeds 8 segments gets a designer issue (`WORKFLOW_FOLDER_INVALID`, field `storageFolder`), so the administrator sees it before orders use it.

### D2 — route A files follow the same plan (no more `unphased` for a status that has a phase)
`getOrderFileFolderRouting` takes `stageKey` and the file kind (audio/video → `audio`, else `documents`) and returns `phaseFolder: string[] | null` computed by the D1 rules: by the file's `stageKey` when set, else by the stage that owns its `statusKey`. The copy worker expands `{phase}` with those segments. `unphased` remains only for a file with no status, or a status outside every phase (for example canceled).

Not changed: copies already recorded keep their encrypted target path (retries go where they first went); files already in SharePoint are never moved, renamed or deleted; phase "Do not transfer" still means no automatic copy of that phase's files through either route.

### D3 — folders are created when the order syncs
- Job `storage.ensure_order_folders` `{ orderPublicId }`. Staged inside the order transaction from `orders.registerChangeListener` (create, update, transition, reference change, reassign, lock), and from restore-from-trash, when at least one Microsoft 365 destination applies to the order:
  - active `order_files` assignments whose connection kind is `sharepoint` or `onedrive`;
  - approved `phase_files` targets selected by a phase of the order's pinned workflow.
  Other provider kinds are out of scope (object stores have no folders; Dropbox and Google Drive untested).
- Ledger `storage_order_folder_sets` (migration 0011): one row per `(order_public_id, connection_public_id)` with `plan_hash` (SHA-256 of the sorted resolved plan), `destination_version`, `state` (`pending`, `created`, `failed`, `blocked`), `reason_code`, `folder_count`, `skipped_invalid`, `job_public_id`, `attempts`, timestamps. The listener stages a job only when a row is missing, or its hash or destination version differs, so an unchanged order causes no job, no provider call and no changed ledger row (implementation after security review: one exact-key conditional upsert per destination plus one indexed read, instead of a range lock that could deadlock under InnoDB repeatable read). No paths, names or provider IDs are stored in the ledger.
- Worker, per destination, in ledger order: recheck under the job fence (order live — not trashed, not tombstoned; assignment / target still active; destination version; plan hash unchanged), then `adapter.ensureFolder(path, signal, beforeWrite)` for each folder, shallowest first. The Graph adapter creates one segment at a time with `conflictBehavior: fail` and reuses an existing folder, so an existing folder is left exactly as it is. Nothing is deleted, renamed or moved, ever.
- Failure: retryable adapter errors retry with backoff (max 5 tries, honouring Retry-After up to 24 h); a terminal failure sets `failed`/`blocked` with a fixed reason code, emits an operational alert (source `file_sync`, dedup on the ledger row) and never blocks file copies (a later `put` still creates its own folders). Success resolves the alert.
- Audit (`category: integration`): `storage.order_folders.attempted|completed|failed`, IDs, counts and reason codes only.
- Trash: a trashed order stages nothing and an in-flight job stops at the next `beforeWrite`. Permanent deletion removes the ledger rows; folders in Microsoft 365 are left (same rule as increment 09 D2.6).

### D4 — visible and actionable in the console
- tRPC `storage.orderFolders.forOrder` (staff/admin with `orders.read_all`): per destination `{ connectionPublicId, name, kind, route: "order_files" | "phase_files", state, reasonCode, folderCount, skippedInvalid, updatedAt }`.
- tRPC `storage.orderFolders.ensureNow` (staff/admin with `files.manage`, `expensive` rate limit): re-stages the job for one order ("Create folders now"), also the way to repair a folder someone deleted. Audited `storage.order_folders.requested`.
- Order page → file sync tab: a "Folders in Microsoft 365" section with state per destination, plain-language reason for failures, and the button. Phase form and workflow designer hints say when folders are created and what `{phase}` expands to. WCAG 2.2 AA as usual (status not by colour alone, `role="status"` updates, 44 px targets, keyboard).

### Security review outcomes (HTTP security maintainer, 87acf80 and follow-ups)
- Fixed: coherent assignment/connection snapshot in the route A fence; 80-folder cap counts every distinct folder level; `ensureNow` takes the order lock before session checks (same lock order as order mutations); ledger staging uses exact-key reservations; provisioning requires the connection's configured root folder to exist; UI polling bounded to a 120 s window and stops on error.
- Accepted with a warning: a custom route A template without `{order_ref}` lets orders share folders (true before this increment for any such template; file names carry the immutable file ID and writes never overwrite). The designer shows `WORKFLOW_FOLDER_SHARED` (warning, does not block publishing).
- Accepted: after a terminal failure an unchanged order is not retried automatically; staff use "Create folders now". An HTTP request already in flight to the provider cannot be revoked.

### D5 — not in this increment
Bulk creation for all existing orders (existing orders get folders on their next change or with "Create folders now"); moving files out of `unphased`; any change to "Do not transfer"; Dropbox / Google Drive folders.

## Ownership

| Part | Owner |
| --- | --- |
| D1 plan (shared + Orders port), D2 Orders side, workflow save issue, tests, `orders/API.md` | orders maintainer |
| D2 copy worker, D3 migration/ledger/job/listener/alerts/audit, D4 tRPC, trash hooks, tests against `graphDriveFake`, `storage/API.md` | portable ops maintainer |
| D4 UI + hints + component and a11y tests | UI foundation maintainer |
| Docs: ADMIN_GUIDE, CHANGELOG, STATUS, APPLICATION_CONTEXT, UPGRADE.md (migration 0011), go-live rows, session log 2026-12-04 | platform maintainer |
| Independent tests of the whole path (order created → folders exist on the fake drive; idempotence; trash; failure/alert) | assurance maintainer |
| Security review (authz, fences, path safety, no secrets/PII in logs, rate limits) | HTTP security maintainer |
| Contract, integration, lint/typecheck/tests/build, live QA, PR, merge, preview | lead |

## Rules for everyone
- Shared working tree: commit only your own paths with `scripts/dev/commit.sh "<msg>" <paths>` (adds the co-author trailer once). No `git stash`, no force push, no `pkill -f`. `source scripts/dev/env.sh` first; typecheck with `scripts/dev/tc.sh`; eslint/vitest under `flock /tmp/rp-light.lock pnpm exec …`.
- Synthetic data only in code, tests and docs (`Zeus Greene`, `RPCUS-A1B2CJJG5`, project `Ice Queen`). Never copy a real order number, name or folder from the owner's screenshots.
- No real Microsoft 365 tenant is available: tests use `graphDriveFake`. Say "not verified against a real tenant" in reports.
- Report back with commit hashes, the exact commands you ran and their results, and anything you did not verify.
