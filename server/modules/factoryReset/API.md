# Factory Reset Module (`server/modules/factoryReset`)

Owner: `observability_builder` (Increment 25; runner authored with `assurance_builder`).

## Responsibilities
- Preview, confirmation, waiting-period cancellation, expiry sweep (`platform.factory_reset.expiry_sweep` / `factory_reset.expiry.sweep`), off-box evidence dispatch, and fenced multi-stage deletion (`factory_reset_runs`, migration `0023`).
- Table manifest (`./manifest.ts`), closed count categories and safe-count chunking (`./categories.ts`), read-only inventory & preconditions (`./inventory.ts`), signed single-use preview token (`./token.ts`), gate helper (`./gate.ts`), and staged runner (`./runner.ts`).
- tRPC router (`export const factoryResetRouter` in `./router.ts`), mounted as `factoryReset: factoryResetRouter` in `server/trpc/root.ts`.

## Audit Events & Multi-Part Counts (LD-25-14)
- Every factory-reset audit event stays strictly within the global audit envelope cap (`MAX_SAFE_COUNTS = 16` in `server/modules/audit/envelope.ts`) so `dropped_attributes` is always `0`.
- Events that carry per-category `safe_counts` (`platform.factory_reset.previewed`, `.stage_completed`, `.stage_failed`, `.completed`, `.abandoned`) use `splitSafeCounts()` / `recordChunkedCountAudit()` (`./categories.ts`), ordering keys deterministically in canonical `CATEGORIES` order (`removed_<category>`, then `config_<category>`, then `not_removed_<category>`, then any remaining sorted keys).
  - When all keys fit within `MAX_SAFE_COUNTS` (`<= 16`), a single event is written unchanged.
  - When a count map exceeds `MAX_SAFE_COUNTS` (always true for `.previewed`, which records all 29–32 categories, and possible on `.completed`, `.abandoned`, or `.stage_failed` on a full installation), all parts are written sequentially inside the **same database transaction** (all parts or none) sharing one `correlation_id` and carrying:
    - `part_index` (1-based integer): position of this part within the logical event.
    - `part_total` (integer): total number of parts for this logical event.
- `inventory_sha256` (64-character lowercase SHA-256 hex digest of `inventory.fingerprint`) is recorded on every part of `platform.factory_reset.previewed` and on `platform.factory_reset.confirmed`, binding the confirmed run in the audit trail to the exact inventory verified at confirmation.

## Known Limitations
- **N-25bt (LD-25-13 — seal retry budget vs. database lock-wait timeout)**: Before any deleting stage begins, `ensureEvidence()` (`./runner.ts`) retries `auditCenter.sealPending()` up to `SEAL_ATTEMPTS` (`3`) times within `SEAL_RETRY_BUDGET_MS` (`40_000 ms`, strictly below `LEASE_MS = 60_000 ms`), calling `checkFence(fence)` before each retry. Under MySQL's default `innodb_lock_wait_timeout` (`50 s`), a single blocked seal attempt finishes before the 60 s lease expires and transitions cleanly to `failed` (`AUDIT_SEAL_INCOMPLETE`) without retrying. **Caveat**: if a host configures `innodb_lock_wait_timeout` above `LEASE_MS` (`60 s`), a single blocked `sealPending()` call can still outlast the lease. The observable symptom is that the run page transiently shows `Paused` with Continue/Abandon enabled while the blocked request is still in flight; the fencing token (`fencing_token`) still prevents any deletion if an administrator abandons or takes over the run before the blocked call returns.
