# Increment 22 contract: bulk reconciliation of "Unknown outcome" jobs

Status: DRAFT (server owner: identity_builder; UI: client_builder). Base: main `d6e3afa4`.
Synthetic examples only. Nothing in this increment re-runs, retries or resends a job.

## 1. What exists today (read from the code at `d6e3afa4`)

| Item | Where | Behaviour |
|---|---|---|
| Single action | `jobs.admin.acknowledgeUnknown` (`server/modules/jobs/router.ts:46`) | Input `{ publicId: ULID, confirmation: z.literal("RECONCILED") }`. The word is checked by the router schema only; the service takes no word, no note and no attestation. Rate limit: default `api` bucket. |
| Service | `jobAdmin.acknowledgeUnknown(principal, publicId)` (`admin.ts:305-318`) | `authorize(principal, "maintenance.manage")`, then one transaction: `SELECT … FOR UPDATE`; missing → `NOT_FOUND`; `state !== "unknown"` or `reconciled_at` set → `CONFLICT JOB_RECONCILIATION_UNAVAILABLE`; else sets `reconciled_at = now`, `payload_enc = NULL` and writes the audit event. Returns `{ publicId, state: "unknown", reconciledAt }`. |
| Permission + step-up | `authorize()` (`admin.ts:75-90`) | Full admin session, no pending steps, `maintenance.manage` (in `STEP_UP_CAPABILITIES`), step-up younger than `STEP_UP_MAX_AGE_MS` (10 min). Refusal writes `job.admin.denied` (`security`, reason `CAPABILITY_NOT_GRANTED` or `STEP_UP_REQUIRED`) and throws `FORBIDDEN CAPABILITY_NOT_GRANTED` or `STEP_UP_REQUIRED`. |
| Audit event | `jobAudit(…, "job.unknown.acknowledged", "completed", "JOB_RECONCILIATION_ATTESTED")` (`queue.ts:90-104`) | Category `job`, action `transition`, resource `{ type: "job", publicId }`, `jobId`, `correlationId` = the job's own correlation id. Attributes only for scheduled jobs (`job_type`, `schedule_key`, `schedule_slot`, `attempt`). |
| Jobs list row | `jobs.admin.list` (`admin.ts` `jobView`) | Already returns `reconciledAt` (null = no reconciliation recorded). This is the per-row flag (S4); no change needed. |
| Upgrade gate | `deploy/upgrade.sh:145-151,220` | `SELECT COUNT(*) FROM job_runs WHERE state = 'unknown' AND reconciled_at IS NULL`. Not changed. |
| "Portal-only housekeeping" list | `SUPERSEDABLE_SCHEDULED_TYPES` (`server/modules/jobs/housekeeping.ts`) | Closed list of database-only, idempotent scheduled types. Increment 22 reuses it: a type NOT in this set has an external effect. No second list. |

## 2. Shared rule function (S2)

`acknowledgeUnknown` is split into:

- `authorize(principal, "maintenance.manage")` (unchanged, called once per request), and
- `reconcileUnknownJob(tx, publicId, context?)` → `{ outcome: "reconciled", row, reconciledAt } | { outcome: "not_found" } | { outcome: "skipped_already_reconciled", row } | { outcome: "skipped_not_unknown", row }`.

`reconcileUnknownJob` holds every rule (lock, state check, the update, the per-job audit event). The single action maps
`not_found` → `NOT_FOUND`, and both `skipped_*` → `CONFLICT JOB_RECONCILIATION_UNAVAILABLE` (unchanged behaviour and codes).
The batch calls the same function once per item, each in its own transaction.

## 3. New procedures

### 3.1 `jobs.admin.reconcileMany` (mutation)

Capability `maintenance.manage` + fresh step-up, checked ONCE before any item (same `authorize`). Rate limit: default `api`
bucket, like `acknowledgeUnknown`.

Input (`z.strictObject`):

| Field | Schema | Notes |
|---|---|---|
| `publicIds` | `z.array(ULID).min(1).max(1000)` | Transport bound only. The service enforces `JOB_RECONCILE_BATCH_MAX = 100` and uniqueness with stable codes. |
| `confirmation` | `z.literal("RECONCILED")` | Same router rule as the single action; the service re-checks it. |
| `externalSystemsChecked` | `z.boolean()` | Required to be `true` when any found job's type is not in `SUPERSEDABLE_SCHEDULED_TYPES`. |

No `note` field: the single action has none (see §6, question Q1).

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

`failed` = an unexpected error inside one item's transaction (rolled back for that item only; others are unaffected).

Refusals (whole request, nothing written except `job.admin.denied` where noted):

| Condition | Error |
|---|---|
| Not a full admin / missing capability | `FORBIDDEN CAPABILITY_NOT_GRANTED` + `job.admin.denied` |
| Step-up missing or older than 10 min | `STEP_UP_REQUIRED` + `job.admin.denied` |
| Empty list | `VALIDATION JOB_RECONCILE_BATCH_EMPTY` |
| More than 100 ids | `VALIDATION JOB_RECONCILE_BATCH_TOO_LARGE` (details `{ max: 100 }`) |
| Duplicate id | `VALIDATION JOB_RECONCILE_BATCH_DUPLICATE` |
| Word not exactly `RECONCILED` | router schema refusal; service `VALIDATION JOB_RECONCILE_CONFIRMATION_INVALID` |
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
  publicIds: string[];                            // oldest first (created_at, id), at most 100
  truncated: boolean;                             // total > publicIds.length
  batchMax: 100;
}
```

## 4. Audit (S3)

Per reconciled job: `job.unknown.acknowledged` exactly as today (same category, action, outcome, reason, resource,
correlation id = the job's), plus attributes `batch_id` (ULID) and `job_type` when written by a batch. Skipped and
not-found items write no per-job event.

One summary per accepted request: `job.unknown.batch_reconciled`, category `job`, action `reconcile_batch`, outcome
`completed`, reason `JOB_RECONCILIATION_ATTESTED`, resource `{ type: "job_admin" }`, correlation id = the request's,
attributes `{ batch_id, external_systems_checked: boolean }`, `safeCounts` (snake_case):
`requested, reconciled, skipped_already_reconciled, skipped_not_unknown, not_found, failed, external_effect, housekeeping`.
It is written after the items, in its own transaction.

Counts by job type: `safeCounts` keys must match `^[a-z][a-z0-9_]{0,39}$`, and job types contain dots and exceed that set,
so per-type counts are NOT in the summary (see Q2). They are derivable from the per-job events filtered by `batch_id`
(each carries `job_type`).

Privacy: no payload, note or personal data. `batch_id` is already in `SIEM_NEVER_FORWARDED_ATTRIBUTE_KEYS` (local only, like
trash batches); `job_type` is forwarded only for the closed housekeeping vocabulary. Both events reach the audit centre and
the forwarder through the normal `job` category. SIEM catalogue entries for both events belong to observability_builder.

No migration.

## 5. Not changed (S5)

No job is re-run, retried, re-queued or resent. `deploy/upgrade.sh` and its unknown-jobs gate are unchanged; there is no
bypass. The single action keeps its input, codes and audit event.

## 6. Contradictions / questions for the lead

- Q1: the single action has no note on the server. Proposal: no note in the batch either (keeps the audit free of free text).
- Q2: "counts by job type" in the summary cannot be safeCounts keys (dots in type names). Proposal: §4 (per-job `job_type`
  + summary totals split `external_effect` / `housekeeping`).
- Q3: the single action has no server-side attestation for external-effect jobs. The batch adds it as required; the single
  action is unchanged in this increment unless the lead asks.
- Q4: the summary is written after the items; if the audit store fails at that point, the items stay recorded (each with
  its own per-job event) and the request returns `AUDIT_UNAVAILABLE`.
