# Portable transfer verification

This is a business-record transfer, not a full installation backup or a legacy migration acceptance report. The portal export surface covers customer profiles, orders, order lines, order-status history, current active order files and selected phase acknowledgement metadata. The manifest records collector exclusions.

## Reproduce

```sh
source scripts/dev/env.sh
scripts/dev/test.sh server/modules/portable client/src/features/portable
scripts/dev/tc.sh 'server/modules/portable|client/src/features/portable'
scripts/dev/lint.sh server/modules/portable client/src/features/portable
```

- **Two isolated MySQL schemas**: The server suite uses distinct source and target installations, field-crypto keys, and real Identity, Orders, Files, and Portable services. It checks package verification outside the portal workflow, absence of the fixture credential marker, all three selection modes, export expiry and audit-gated removal, dry-run conflicts, stale session and audit refusal, tamper refusal, object move recovery, replay without duplication, pending identities, read-only orders, target bytes and source timestamps, and separate approval and acceptance actors.
- **Controlled faults**: The service suite uses real Identity session persistence and resolution, an assurance-state fixture, an in-memory object store, a simulated fence, fake audit and the test job registry. Its interrupted move case writes the private destination object before failing the simulated worker, then verifies that the next run uses receipts and exact bytes instead of making a duplicate. This does not validate actual queue lease loss, production audit durability, physical storage permissions, or proxy/TLS settings.
- **Worker session authority**: Import rehydrates the original approving session in each fenced transaction with `identity.sessions.principalForJob` and still requires the original approval to be fresh. The MySQL regression routes imported file adoption through the real `sessions.assertCurrent`, then verifies that a revoked approving session cannot write any order or file rows. The export publication job uses requester session state, not a synthesized principal; retention is system-only.
- **Admin UI**: jsdom/axe checks representative histories, upload availability, both wizard screens, focus transition, and held-content/reconciliation states. It excludes computed contrast and is not a browser, mobile, screen-reader or ADA compliance certification.

## Increment 05 (package E)

- **Tested (real MySQL source and target, one file):** an order with a promo discount and label exports `promoDiscount`/`promoLabel`, imports into `promo_discount_minor`/`promo_label`, and lists the `promotions` and `cart-upsell-offers` exclusions in the manifest. A 3.0 record without the fields projects to 0/null. A promo amount larger than the discount, or in another currency, is refused.
- **Checked by schema test only:** the regenerated `orders.schema.json` and RECORDS.md rows.
- **Not verified:** a backup restore of the new tables (owned by the backup module), restore with different keys (unsupported by design), and promotion or upsell transfer (excluded by decision).

## Increment 06

- **Tested (one file, `portable.test.ts`):** the manifest lists the new exclusions `security-operations`, `policy-notices` and `report-definitions` next to the increment 05 ones.
- **Reviewed, not tested:** the wording changes to `historical-evidence` (receipts) and `internal-order-notes` (task notes and waivers). No collector reads the new tables.
- **Not verified here:** that a backup restore covers the new tables (owned by the backup module).

## Increment 07

- **Tested (one file, `portable.test.ts`, real MySQL with migration 0007):** the manifest lists the new exclusions `ephemeral-access`, `phase-workspace`, `operational-diagnostics` and `installation-configuration`. Export and import of a complete order still pass with the new `orders` and `order_files` columns present. An order imported onto a format-3 default workflow (status in the second of three phases) has no `order_stage_progress` rows and `progress_percent` NULL; `orders.stages.workspace` opens it as the customer, reports format 3, current phase `review`, progress above 0 and only the last phase as future (orders' runtime derives state from the status and creates rows lazily).
- **Reviewed, not tested:** the per-table assignment of the 16 new tables (API.md "Increment 07 coverage"). No collector reads them.
- **Not verified here:** that a backup restore covers the new tables (owned by the backup module; it enumerates every base table). Phase assignment (`order_files.stage_key`) is not carried in a package by design.

## Release limits and proposed decisions

- **Historical modules**: This portal export does not collect engagement, support, billing or general compliance evidence. Only phase-scoped policy acceptance metadata is collected. Permissions/grants, internal notes and historical file revisions are excluded. When verified input contains historical evidence, inactive file versions, or optional unknown extensions, retain them inert rather than inserting live module rows or replaying side effects.
- **Custody and retention**: Local encrypted escrow survives request completion. The independent reader and file classifier use private plaintext spools/staging; an interrupted process can leave staging bytes. Provision encrypted, access-restricted volumes with space limits. Adopt an audited import retention and reviewed garbage-collection policy for quarantined input, escrow, prepared objects and orphaned workspaces before unattended operation.
- **Conflicts**: No auto-link on email and no overwrite. Existing immutable mappings may link the same reserved package and record digest. Source order references may be remapped by Orders with provenance retained. Explicit skips, external-target matches, and a UI to resolve conflicts are not implemented. Do not treat same-package retries as permission to modify previously imported rows.
- **Recovery**: The worker safe-retry contract is bounded by Jobs attempt limits and current approver authority. If attempts are exhausted or authorization/audit is unavailable, inspect the Job Console and oldest durable import checkpoint; the transfer can remain at its last checkpoint. No automatic rollback of committed rows, reservation clearance or unattended resume across expired approval. Decide how operators reauthorize or resolve held work without bypassing immutable receipts.
- **Availability and scope**: Encryption and verification hold the initiating request open; proxy limits and scratch budgets require environment testing. Packaging compares files to the snapshot and live checks, not an object-store snapshot. No scheduled, remote-delivered, multi-part, or production-tested bulk transfer. A passphrase protects custody but does not independently prove who originally produced a package.
- **Final acceptance**: Two distinct administrators are required across apply approval and acceptance. The accepting administrator attests separate access, lock and authorized-download checks; the automated service only verifies defined data and custody receipts. Neither legacy source compatibility nor production target acceptance was exercised by this suite.

## Increment 08

- **Tested (`portable.test.ts`, 12 cases, real MySQL with the 08 schema in the working tree; run under the light lock):**
  - Setup: a customer with stored parts (Zeus Greene, preferred "Zed") and a saved billing profile, a root order and one order added to it.
  - Export: exporting only the addition writes both orders, with `groupRootOrderPublicId` on the addition and no such key on the root. The customer record carries the parts and `billingProfile`, and the package verifies.
  - Import into a second installation: no plan conflicts and reconciliation finds 0 discrepancies. The target customer has the display name "Zeus Greene", the stored parts and an identical billing profile, and the target addition points at the target root.
  - Pure cases: a legacy record (display name in `preferredName`) keeps its name with no parts; a record with no billing profile gives null; invalid parts and an invalid country are refused. Group links: missing root, self-link, a root that is itself an addition, and a different currency or customer are each refused.
  - The existing cases still pass, including the legacy-shape customer.
- **Type-checked and linted:** full `tc.sh` shows no errors in portable paths; eslint passes on the touched files with `--max-warnings 0`. Contract tests: golden 4/4, roundtrip 8/8, legacy 13/13.
- **Not tested:** a package where an addition comes before its root (the worker reorders; our exporter always writes roots first); an increment 07 installation reading an 08 package; a real backup and restore with `customer_billing_profiles`.
- **Note:** the main block's `beforeAll` limit was raised from 20 s to 60 s because it timed out on the loaded 2-vCPU host.


## Increment 09

- **Tested (`portable.test.ts`, 14 cases, real MySQL with the 09 schema; run under the light lock):**
  - Setup on the source: a live customer and order, a trashed customer with a trashed order and one file, and a tombstoned customer and order. The trash and tombstone columns were set directly by the fixture.
  - Export (all records): the live rows carry no `trash` key. The trashed order carries `trash` with its batch id, and its file travels. The tombstoned customer has the placeholder address and "Deleted account", and its real address appears nowhere in the package. The tombstoned order is "Deleted order" with no child records. The package verifies.
  - Import into a second installation: no plan conflicts and reconciliation finds 0 discrepancies. The trashed customer and order stay in the trash with the same `trashed_at`, and the file is adopted onto the trashed order. The tombstones stay tombstones, and the order keeps its total.
  - Purge participant: a lost fence (`assertCurrentInTx` throws) leaves the objects and sealed records unchanged.
    - Purging the trashed order deletes its escrow and prepared objects (stat returns null afterwards) and redacts its 6 sealed records: the order, its line, two history entries, the file and the version.
    - A second run erases 0, so it is idempotent. Purging its customer then redacts 1 record. The live customer's and live order's records are untouched.
  - A half-purged order (`purge_started_at` without `purged_at`) refuses the export with `PORTABLE_PURGE_IN_PROGRESS`.
  - Pure cases: `trashOf` (absent, trashed, half-purged refused, purged before trashed refused); `orderTrashProblem` (live order under a trashed owner, trashed order under a tombstoned owner, tombstone with children); a live addition under a trashed root; and the `sealedClosure` ownership rules (group additions are not pulled in).
  - The manifest lists `trash-operations`. All earlier cases still pass.
- **Linted:** eslint `--max-warnings 0` on `server/modules/portable`. **Contract:** golden 4/4, roundtrip 8/8, legacy 13/13.
- **Not tested:**
  - A real backup and restore with the trash tables. Backup enumerates every base table, so it is covered by construction only.
  - An increment 08 installation reading a package with trash.
  - The purge participant running through the real trash coordinator; it was called directly here.
  - Imports of the same package that are still executing (they make the purge fail by design).
  - Kept financial records that reference a tombstone: billing evidence does not travel in this export, so the case does not arise yet.

## Increment 10

- **Two isolated MySQL installations (`portable.test.ts`, 15 cases):** Phase acknowledgement snapshots round-trip for note, policy and both. The policy snapshot uses the original acceptance time even when the phase's latest submit reused it. Selected order export retains a grantee's opaque acceptance ID without adding their profile or misattributing the acceptance to the owner. It excludes policy text, typed signatures, source addresses and user agents.
- **Import and reconciliation:** The phase policy version and acceptance are sealed historical holds. The order stays read-only; no target phase progress, policy document or live consent row is created. The order status catalogue retains its target colour. The sealed evidence belongs to the order for purge purposes. The direct compliance import rejects a `stageKey` acceptance instead of writing it.
- **Compatibility and field validation:** Existing archives still import. The portable round-trip tests verify exact invalid-field paths, the golden schema/fixture tests check the unchanged older shape, and legacy tests cover v1/v2 adapters. Required general compliance remains refused.
- **Scope of verification:** The MySQL fixtures build from current Drizzle definitions. This does not validate a production upgrade, browser workflow or backup restore. The shared stage file-sync helper, storage phase slots and managed file-sync regressions passed.
