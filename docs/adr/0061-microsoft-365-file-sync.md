# 0061 — Microsoft 365 / SharePoint one-way file sync per phase

Status: Accepted (2026-11-25, after the lead's integrated QA of increment 07 at `7c6bb71`; verification in [STATUS.md](../application-context/STATUS.md#verification-for-increment-07))

## Context
The owner asked for Microsoft 365 / SharePoint sync "so order files can be properly synced". Their earlier editor routed files per phase to originals, conversion-staging and intake-delivery targets under `CustomerName-CustomerID/OrderNumber`. Storage connections and folder routing exist ([ADR 0027](0027-storage-connections.md), [ADR 0040](0040-order-file-sync-folder-routing.md)).

## Decision
- **One-way.** The portal stays authoritative; nothing done in SharePoint changes the portal.
- **Per phase in the editor:**
  - a document folder and an audio folder (defaults `{phase_key}/Docs` and `{phase_key}/Audio`);
  - three targets: originals, conversion staging and intake delivery. Each is an approved destination or "Do not transfer".
- **Layout.** The managed layout is `CustomerName-CustomerID/OrderNumber/<phase folder>`. The root segments are frozen at first export. Superseded for new orders by the increment 18 amendment below.
- **Tokens.** New tokens `{phase_key}`, `{order_number}` and `{customer_folder}`. Old workflows keep their tokens.
- **Sources:**
  - scanned originals, from customers and staff;
  - recordings, and the WebM derivative **and** its original;
  - saved Word edits, as new versions;
  - receipt PDFs, to a restricted "Receipts" target. This source is off by default.
- **Operations:**
  - **Destination test.** It proves the portal can write, not only read.
  - **Resync.** One file, one order, or a bounded run with a dry-run count first.
  - **Health.** Last success, backlog and blocked items, with alerts ([ADR 0058](0058-outbound-webhooks-and-operational-alerts.md)).
  - **File sync tab.** It shows the role, the destination and the state.
- **Failure handling:**
  - uploads never fail because Graph is offline;
  - unknown outcomes are reconciled, never blindly replayed.
- **Not built.** Two-way sync, remote delete or move, placeholder files and shared links. Server-side document conversion profiles (PDF compression, PDF ↔ Word ↔ text) need LibreOffice or Ghostscript and are proposed for a later increment; audio to WebM stays.

## Assumptions to confirm with the owner
- File sync targets and receipts to Microsoft 365 are off until configured.
- "Conversion staging" receives the original audio and the WebM derivative; no document conversion runs.

## As implemented

Package L, as reported by the owner. Managed file sync against mocked Graph and the `Sites.Selected` write check are covered by peer-reported automated tests; no real SharePoint site or Entra tenant was used.

- **Connection.** File sync uses a dedicated private SharePoint connection with the Graph and Graph upload egress presets.
- **Write check.** After the ordinary read test, the write check is session-based and creates no file.
- **Approval.** A destination is approved explicitly, either for phase files or as the only, restricted Receipts target. The phase selectors default to off.
- **Resync.** It is bounded to 100 existing failed or blocked intents, with a dry run first.
- **Uncertain uploads.** They are inspected, not replayed.
- **No backfill.** Files from before sync was switched on are not copied.
- **Intake delivery scope (lead decision).** Intake delivery gets only customer-visible, admitted phase files (admitted = passed the portal's byte and type checks and the configured scanner if present; production does not configure external antivirus by default) and verified audio derivatives, on publication. Staff-only files and pending or unconverted originals go only to Originals. There is no phase-submit hook.
- **OneDrive.** It needs tenant-wide application file permissions, so SharePoint with `Sites.Selected` is preferred.

## Consequences
- SharePoint mirrors the portal's phase structure. Changes made in SharePoint are not reflected back.
- The `Sites.Selected` permission must be granted to the specific site before the destination test passes.

## Amendment: increment 18 (customer-ID folders)

Status: accepted. Contract: `docs/engineering/INCREMENT_18_CONTRACT.md`, sections G and I (R17 to R23, R26, R31).

- **One tree.** `orderStorageLayout` in `shared/orderFolderPlan.ts` gives both copy routes, retries and provisioning the same root: the order anchor of the workflow's storage folder, by default `customers/<customer ID>/orders/<order reference>`. The anchor may use only `{customer_ref}`, `{order_ref}` and fixed text; otherwise the default is used. The customer segment is the increment 16 customer ID recorded on the order. No segment contains a display name.
- **Layout column.** Migration 0016 adds `storage_managed_order_roots.layout` (`legacy_name` | `customer_id`, NOT NULL DEFAULT `legacy_name`, no backfill). The layout is also stored inside the encrypted root; a mismatch is refused. Existing roots stay `legacy_name`, so an order in progress is not split.
- **Switch.** An administrator action re-freezes legacy roots to `customer_id` in batches of 100 under row locks, keeping the owner binding. It records the earlier root, encrypted like the root, for an admin-only paged list. Copy jobs re-read the root and layout under that lock. Nothing in Microsoft 365 is moved, renamed or deleted. Audit `storage.file_sync.root_layout_switched` records counts only.
- **Reserved customer IDs (R26).** The customer folder segment must equal the raw customer ID. If sanitising would change it (for example `CON` or `NUL`), no path is built and the copy is refused with a staff-visible reason. New or changed IDs that are reserved names, or that look like a 26-character internal identifier, are refused.
- **Phase folders (R19).** The plan creates a phase's folders only in the tree that will receive that phase's files. A changed plan is applied on the order's next event and only creates missing folders. There is no mass re-provisioning at upgrade.
- **Erasure.** Order purge and customer purge delete the order roots, including the earlier-root column.
- **Personal data.** The unused customer folder label helper was deleted. By earlier design (increments 08 and 16), customer IDs and order references themselves contain a few letters of the customer's name. Customer-ID folders therefore still carry those letters, but never the display name.
- **Verification.** Tested with the local fake Microsoft Graph only. Not verified against a real Microsoft 365 tenant.
