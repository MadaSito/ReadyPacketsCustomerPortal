# Increment 22 contract: bulk reconciliation of "Unknown outcome" jobs

Status: AGREED. The lead answered Q1-Q4 (see §6). Server owner: identity maintainer; UI: client maintainer. Base: main `d6e3afa4`.
Synthetic examples only. Nothing in this increment re-runs, retries or resends a job.

## 1. What exists today (read from the code at `d6e3afa4`)

| Item | Where | Behaviour |
|---|---|---|
| Single action | `jobs.admin.acknowledgeUnknown` (`server/modules/jobs/router.ts:46`) | Input `{ publicId: ULID, confirmation: z.literal("RECONCILED") }`. The word is checked by the router schema only; the service takes no word, no note and no attestation. Rate limit: default `api` bucket. |
| Service | `jobAdmin.acknowledgeUnknown(principal, publicId)` (`admin.ts:305-318`) | `authorize(principal, "maintenance.manage")`, then one transaction: `SELECT … FOR UPDATE`; missing → `NOT_FOUND`; `state !== "unknown"` or `reconciled_at` set → `CONFLICT JOB_RECONCILIATION_UNAVAILABLE`; else sets `reconciled_at = now`, `payload_enc = NULL` and writes the audit event. Returns `{ publicId, state: "unknown", reconciledAt }`. |
| Permission + step-up | `authorize()` (`admin.ts:75-90`) | Full admin session, no pending steps, `maintenance.manage` (in `STEP_UP_CAPABILITIES`), step-up younger than `STEP_UP_MAX_AGE_MS` (10 min). Refusal writes `job.admin.denied` (`security`, reason `CAPABILITY_NOT_GRANTED` or `STEP_UP_REQUIRED`) and throws `FORBIDDEN CAPABILITY_NOT_GRANTED` or `STEP_UP_REQUIRED`. |
| Audit event | `jobAudit(…, "job.unknown.acknowledged", "completed", "JOB_RECONCILIATION_ATTESTED")` (`queue.ts:90-104`) | Category `job`, action `transition`, resource `{ type: "job", publicId }`, `jobId`, `correlationId` = the job's own correlation id. Attributes only for scheduled jobs (`job_type`, `schedule_key`, `schedule_slot`, `attempt`). |
| Jobs list row | `jobs.admin.list` (`admin.ts` `jobView`) | Already returns `reconciledAt` (null = no reconciliation recorded). This is the per-row flag (S4). Increment 22 adds the optional list filter `unreconciledOnly: boolean`, with the same predicate as the gate. |
| Upgrade gate | `deploy/upgrade.sh:145-151,220` | `SELECT COUNT(*) FROM job_runs WHERE state = 'unknown' AND reconciled_at IS NULL`. Not changed. |
| "Portal-only housekeeping" list | `SUPERSEDABLE_SCHEDULED_TYPES` (`server/modules/jobs/housekeeping.ts`) | Closed list of database-only, idempotent scheduled types. Increment 22 reuses it: a type NOT in this set has an external effect. No second list. |

## 2. Shared rule function (S2)

`acknowledgeUnknown` is split into:

- `authorize(principal, "maintenance.manage")` (unchanged, called once per request), and
- `reconcileUnknownJob(tx, publicId, batchId?)` → `{ outcome, type, reconciledAt }`, where `outcome` is one of `reconciled | not_found | skipped_already_reconciled | skipped_not_unknown`.

`reconcileUnknownJob` holds every rule (lock, state check, the update, the per-job audit event). The single action maps
`not_found` → `NOT_FOUND`, and both `skipped_*` → `CONFLICT JOB_RECONCILIATION_UNAVAILABLE` (unchanged behaviour and codes).
The batch calls the same function once per item, each in its own transaction.

The per-job audit event is written inside the item's transaction (`jobAudit(…, tx)`), as the single action has always
done. If that audit write fails, the transaction rolls back. The job stays unreconciled with no event, and the batch
reports it as `failed`. The single action already guarantees this, so both paths behave the same.

## 3. New procedures

### 3.1 `jobs.admin.reconcileMany` (mutation)

Capability `maintenance.manage` + fresh step-up, checked ONCE before any item (same `authorize`). Rate limit: default `api`
bucket, like `acknowledgeUnknown`.

Input (`z.strictObject`):

| Field | Schema | Notes |
|---|---|---|
| `publicIds` | `z.array(z.string().max(26)).max(1000)` | Transport bound only. The service enforces non-empty, ULID shape, `JOB_RECONCILE_BATCH_MAX = 100` and uniqueness with stable codes. |
| `confirmation` | `z.literal("RECONCILED")` | Same router rule as the single action. A wrong word gives the standard schema error (tRPC `BAD_REQUEST`) at the router. The service checks again, as defence in depth, with `JOB_RECONCILE_CONFIRMATION_INVALID`; only direct service callers can reach that check. |
| `externalSystemsChecked` | `z.boolean()` | Required to be `true` when any found job's type is not in `SUPERSEDABLE_SCHEDULED_TYPES`. |

No `note` field. The single action has none (Q1, confirmed).

Output:

```ts
{
  batchId: string;                       // ULID, new per request
  items: Array<{                          // one per input id, input order
    publicId: string;
    outcome: "reconciled" | "skipped_already_reconciled" | "skipped_not_unknown" | "not_found" | "failed";
    jobType: string | null;               // null when not_found
    reconciledAt: Date | null;            // set for reconciled and skipped_already_reconciled
  }>;
  counts: { requested: number; reconciled: number; skipped_already_reconciled: number;
            skipped_not_unknown: number; not_found: number; failed: number };
}
```

`failed` means an error inside one item's transaction, including its own audit write. Only that item is rolled back: it stays unreconciled and gets no per-job event. The other items are unaffected.

Refusals (whole request, nothing written except `job.admin.denied` where noted):

| Condition | Error |
|---|---|
| Not a full admin / missing capability | `FORBIDDEN CAPABILITY_NOT_GRANTED` + `job.admin.denied` |
| Step-up missing or older than 10 min | `STEP_UP_REQUIRED` + `job.admin.denied` |
| Empty list | `VALIDATION JOB_RECONCILE_BATCH_EMPTY` |
| More than 100 ids | `VALIDATION JOB_RECONCILE_BATCH_TOO_LARGE` (details `{ max: 100 }`) |
| Duplicate id | `VALIDATION JOB_RECONCILE_BATCH_DUPLICATE` |
| An id that is not a ULID | `VALIDATION JOB_RECONCILE_BATCH_INVALID_ID` |
| Word not exactly `RECONCILED` | router: standard schema error (`BAD_REQUEST`); service (direct callers only): `VALIDATION JOB_RECONCILE_CONFIRMATION_INVALID` |
| Summary audit event cannot be written (after the items) | `AUDIT_UNAVAILABLE JOB_RECONCILE_SUMMARY_UNRECORDED`, details `{ batchId }`. The items processed so far stay recorded with their per-job events. The client should report this and refetch. Sending again gives `skipped_already_reconciled` and writes a summary. |
| `externalSystemsChecked !== true` and a found job has an external-effect type | `VALIDATION JOB_RECONCILE_ATTESTATION_REQUIRED` (checked before any item is written) |
| More than 1000 ids / wrong types / extra keys | router schema refusal |

Re-sending the same batch: every item reports `skipped_already_reconciled`; no job row changes, no per-job event; one new
summary event (`reconciled: 0`).

### 3.2 `jobs.admin.awaitingReconciliation` (query)

Capability `jobs.read` (same as `jobs.admin.list`). Input `z.strictObject({ type: z.string().max(100).regex(JOB_TYPE).optional() })`.

Output:

```ts
{
  total: number;                                  // state = 'unknown' AND reconciled_at IS NULL (the gate's query), after the type filter
  byType: Array<{ type: string; count: number; externalEffect: boolean }>; // type order ascending
  jobs: Array<{ publicId: string; type: string }>; // oldest first (created_at, id), at most 100
  truncated: boolean;                             // total > jobs.length
  batchMax: 100;
}
```

`byType` counts ALL awaiting jobs (it sums to `total`), not just the capped `jobs` list. `byType[].externalEffect` is the
only classification source the client uses. It is computed from `SUPERSEDABLE_SCHEDULED_TYPES`, and a test pins one
housekeeping type (`protection.cleanup`) and one external type (`storage.copy_managed_order_file`).

### 3.3 `jobs.admin.list` filter

Optional `unreconciledOnly: boolean`. When it is true, the list returns only `state = 'unknown' AND reconciled_at IS NULL`.

## 4. Audit (S3)

Per reconciled job: `job.unknown.acknowledged` exactly as today (same category, action, outcome, reason, resource,
correlation id = the job's), plus attributes `batch_id` (ULID) and `job_type` when written by a batch. Skipped and
not-found items write no per-job event.

One summary per accepted request: `job.unknown.batch_reconciled`, category `job`, action `reconcile_batch`, outcome
`completed` (or `failed` when any item failed), reason `JOB_RECONCILIATION_ATTESTED`, resource `{ type: "job_admin" }`, correlation id = the request's,
attributes `{ batch_id, external_systems_checked: boolean }`, `safeCounts` (snake_case):
`requested, reconciled, skipped_already_reconciled, skipped_not_unknown, not_found, failed, external_effect, housekeeping`.
It is written after the items, outside their transactions. `external_effect` and `housekeeping` count the reconciled items only.

Counts by job type: `safeCounts` keys must match `^[a-z][a-z0-9_]{0,39}$`, and job types contain dots and exceed that set,
so per-type counts are NOT in the summary (see Q2). They are derivable from the per-job events filtered by `batch_id`
(each carries `job_type`).

Privacy: no payload, note or personal data. `batch_id` is already in `SIEM_NEVER_FORWARDED_ATTRIBUTE_KEYS` (local only, like
trash batches); `job_type` is forwarded only for the closed housekeeping vocabulary. Both events reach the audit centre and
the forwarder through the normal `job` category. SIEM catalogue entries for both events belong to observability maintainer.

No migration.

## 5. Not changed (S5)

No job is re-run, retried, re-queued or resent. `deploy/upgrade.sh` and its unknown-jobs gate are unchanged; there is no
bypass. The single action keeps its input, codes and audit event.

## 6. Lead decisions

- Q1 CONFIRMED: there is no note in the batch, because the single action has none.
- Q2 CONFIRMED: each per-job event carries `job_type` and `batch_id`. The summary has outcome counts and splits the reconciled items into `external_effect` and `housekeeping`.
- Q3 CONFIRMED: the batch requires `externalSystemsChecked` when any selected job has an external effect. The single action is unchanged.
- Q4 CONFIRMED: per-job events are written in each item's transaction, so a failed item is never left reconciled without its event. A failed summary returns `AUDIT_UNAVAILABLE` with `batchId` in the error details. A test covers the failure and the re-send.
- The router literal is kept for `confirmation` on both procedures. Clients see the standard schema error (§3.1).
- SIEM catalogue entries for both events: observability maintainer, on this branch.
