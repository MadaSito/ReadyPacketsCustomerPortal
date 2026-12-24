# Increment 20 contract: interrupted housekeeping jobs and the unknown-jobs upgrade gate

**Source.** The owner's server, relayed by the lead on 2026-12-11 at 03:49 EST. The installed release is 8f1464c6 (increment 18). Running `deploy/upgrade.sh --yes <newer main>` built the release, which reported "Memory peak: 994.5M (swap: 0B)", and then stopped with "there are 10 unresolved 'unknown' job attempt(s) in job_runs". That is the same count as before the previous upgrade. The lead's go-ahead for the design came at 03:53 EST.

**Baseline.** Investigated against main 03d72307 (read-only).

**Owners.**
- Design and jobs server side (`server/modules/jobs/**` and the handlers' registration flags): assurance maintainer.
- UI: client maintainer.
- Deploy scripts, UPGRADE.md, other docs and the PR: delivery maintainer.
- SIEM catalogue: observability maintainer.
- Design and code review: security reviewer.

**Gate.** No feature code until the design verdict has no open High or Medium, and the lead's GO.

**Amendment 1 (2026-12-11, about 04:05 EST).** This folds in, in one commit, the lead's rulings (Q1-Q6, challenges 1-3), the reviewer's M1 fix as chosen by the lead and confirmed by the reviewer with five binding conditions (R9a, R12, R14), the reviewer's lows L1-L6 and delivery maintainer's deploy points. Section D (the bulk backlog action) is DROPPED. Section L records the challenge answers with evidence.

**Data.** Synthetic examples only.

## A. What exists today (code facts)

### When a job ends as "unknown"

An attempt ends as `unknown` when the job type is not retry-safe AND one of these happens:

- **The worker stops while the job runs.** The reason is `JOB_WORKER_STOPPED` (worker.ts:111-118 → queue.ts:355-362).
- **The handler throws.** The reason is `JOB_HANDLER_INTERRUPTED` (queue.ts:314). This includes database errors and timeouts. None of the audit, protection or rate-limit handlers catch errors.
- **The lease runs out.** The reason is `JOB_LEASE_EXPIRED`.
  - The lease lasts 30 s (queue.ts:35) and is renewed every 6 s (worker.ts:12).
  - Any worker reaps rows where `state='running' AND lease_until <= now` (queue.ts:365-390) once a second (worker.ts:11, :33).
- **Settlement is interrupted.** The reasons are `JOB_SETTLEMENT_INTERRUPTED` and `JOB_LEASE_INTERRUPTED` (worker.ts:38, queue.ts:318).

**Every code path that writes `job_runs.state='unknown'`** (from a source read of every `update(jobRuns)` in `server/**`, test files excluded; no other module writes `job_runs`):

| # | Writer | Reason codes | Superseding (R9) |
|---|---|---|---|
| W1 | `#settle`, `outcome === "interrupted"` branch (queue.ts:404). Callers: `interrupt` (queue.ts:355) from the handler throw (:314), the lease abort (:318), settlement (worker.ts:38) and worker stop (worker.ts:116); `#settleExpired` (queue.ts:387) from `reap` (:373) and `reconcileOutboxLease` (:383). | `JOB_HANDLER_INTERRUPTED`, `JOB_LEASE_INTERRUPTED`, `JOB_SETTLEMENT_INTERRUPTED`, `JOB_WORKER_STOPPED`, `JOB_LEASE_EXPIRED` | The ONLY place the decision is made. |
| W2 | `#settle`, `inheritedUnknown` (queue.ts:402-404) | `JOB_PRIOR_ATTEMPT_UNKNOWN` | Never. It needs `interruption_pending`, which is only set on a queued retry of a retry-safe type. |
| W3 | `#settle` with `outcome === "unknown"` returned by the handler through `finish` | handler's own | Never. The handler declared uncertainty. |
| W4 | `cancelQueued` with `interruptionPending` (admin.ts:167-184) | `JOB_RETRY_CANCELED_UNCERTAIN` | Never. Retry-safe rows only. |

Other `update(jobRuns)` calls only write `running` (claim, queue.ts:231), a lease renewal (:282), `queued` for an admin retry (admin.ts:299) and `reconciled_at` (admin.ts:315).

At most 2 jobs run at once per worker (`CONCURRENCY`, worker.ts:13). So one stop or crash leaves at most 2 unknowns, and a batch of about 10 needs several episodes.

### The upgrade gate

- `deploy/upgrade.sh:136-138` counts rows with `state='unknown' AND reconciled_at IS NULL` and refuses to continue.
- `build_release` runs earlier, at :132. Before it, no service is stopped and maintenance is not checked.
- The build runs with no CPU, I/O, memory or out-of-memory priority settings (`build_as_user`, lib.sh:233-242).
- An already-built release is reused without rebuilding (lib.sh:267-273, message at upgrade.sh:160).

### The likely cause of the owner's 10

The jobs most likely became unknown while the build competed with the live worker and MySQL on a small host. This fits all the observations:

- About 1 GB of memory peak.
- The same 10 each time.
- The earlier re-run passed because it reused the built release, so no second build happened.

This is not proven; section H lists the read-only checks.

### Scheduled job types that are not retry-safe

Counted from the real composition root (`createContainer` with the test config): 40 schedules and 64 handlers. 14 scheduled types are not retry-safe:

| Type | Every |
|---|---|
| audit.chain.seal | 10 s |
| audit.chain.sweep | daily |
| audit.checkpoint.create | hourly |
| audit.retention.run | daily |
| backup.create | daily |
| backup.verify | daily |
| backup.retention.prune | daily |
| backup.remote_copy.sweep | 15 min |
| files.retention | hourly |
| http.rate_limit.cleanup | 60 s |
| orders.increment07.startup | 10 min |
| protection.cleanup | 15 min |
| protection.signin_bans.cleanup | 15 min |
| security.correlation.run | 60 s |

### Reconciliation today

- Reconciliation is one job at a time: `jobs.admin.acknowledgeUnknown`.
- It needs the `maintenance.manage` capability, which requires step-up within 10 minutes (shared/capabilities.ts:179, trpc.ts:45).
- It needs the typed confirmation `RECONCILED` (router.ts:46).
- It writes `reconciled_at` and the audit event `job.unknown.acknowledged`, reason `JOB_RECONCILIATION_ATTESTED` (admin.ts:305-318).
- No command-line tool or script writes `reconciled_at`.

### Maintenance behaviour (verified for C)

- **Start maintenance** (`setMaintenance`, admin.ts:234-257) only flips `job_maintenance.active`, under a row lock with an expected-state check. It is audited as `job.maintenance.changed`.
- It does NOT abort, interrupt or signal running jobs. They run to completion and settle normally.
- From then on, `scheduleTick` queues no new slot (queue.ts:204) and `claim` starts nothing (queue.ts:219).
- Only `backup.remote_copy.sweep` and `backup.remote_copy` check maintenance themselves. They return `canceled MAINTENANCE_DRAINING` at their start (offsite.ts:1494).
- **End maintenance** is refused while any job is running or unresolved (unknown and not reconciled, or queued with an interruption pending): `JOB_DRAIN_UNPROVED` (admin.ts:240-245).
- The Maintenance page shows `open`, `draining`, `unproved` or `queue_drained` (admin.ts:227-233).

So starting maintenance cannot create an unknown. Only a stop, crash, throw or lease expiry can.

## B. Scope

R1. Scheduled, database-only housekeeping jobs no longer leave the owner with manual reconciliation after a restart, reboot, upgrade or transient database error.

R2. The unknown-jobs gate stays for every job type with effects outside the portal database. That covers mail, object or file storage, remote copies, webhooks, production deliveries, backups and exports.

R3. Nothing that is interrupted is replayed. No job type's retry-safety flag changes in this increment.

R4. There is no command-line tool, no automatic maintenance switch and no gate bypass. `--yes` keeps its meaning.

## C. Superseded settlement (server, assurance maintainer)

### The allow-list

R5. `server/modules/jobs/housekeeping.ts` exports a closed, in-code `SUPERSEDABLE_SCHEDULED_TYPES` (a `ReadonlySet`). Each entry has a one-line proof comment:

| Type | Why superseding is safe (evidence) |
|---|---|
| audit.chain.seal | Each batch is one transaction holding the chain head `FOR UPDATE` (chain.ts:151-152). The next run seals whatever is left. |
| audit.chain.sweep | The same code with `fullScan` (audit/index.ts:121-124). |
| audit.checkpoint.create | Seal, then `checkpointWithEvent` in one transaction (integrity.ts ~130). A later run adds a checkpoint; nothing outside the database. |
| audit.retention.run | See R6. |
| security.correlation.run | Reads audit events and upserts incidents by `dedupeKey` (incidents.ts:220+). There is no mail and no enqueue. Ban and session actions there are admin-only paths, not this job. |
| http.rate_limit.cleanup | A bounded DELETE of expired rows (rateLimiter.ts:184-198). |
| protection.cleanup | Bounded DELETEs of expired rows (protection/index.ts:191-197). |
| protection.signin_bans.cleanup | Bounded DELETEs of expired rows (signInBans.ts:250-257). |
| orders.increment07.startup | Install-once, then batched transactional backfill and progress refresh. It is idempotent by design (stageStartup.ts:147-157; stages.test "start-up work … is idempotent"). The payment summary is read in the same transaction (stageStartup.ts:67-100). |
| backup.remote_copy.sweep | See R7. |

R6. **audit.retention.run is proven database-only and is listed.**
- Each batch is one transaction. It locks the gate, writes the `audit.retention.batch_removed` audit event and tombstones, then deletes (retention.ts:183-232).
- A crash leaves either the whole batch or nothing.
- The run row is written first with `status='running'` (retention.ts:242-252) and finished at :292-293.
- **What an unfinished run row means:**
  - It stays `running`, with the counts of the batches that committed (:230). `finished_at` is null and there is no checkpoint.
  - Nothing reads it as a lock. The only reader is the history list (retention.ts:77, last 20 runs).
  - The next daily run applies the same policy cutoffs, so it removes whatever is still eligible.
- The only visible effect is a history entry that stays "running".
- Out of scope here (audit owner; open question Q3): that list could show a `running` row older than one hour as "Interrupted".

R7. **backup.remote_copy.sweep is proven database-only and is listed.**
- The handler (offsite.ts:1488-1560) first returns `canceled` under maintenance.
- `listAssigned` is a database read (storage/index.ts:591-594).
- For each candidate archive it locks the archive and its `backup_remote_copies` rows. It skips copies that are queued, running or completed. In one transaction it enqueues `backup.remote_copy` with an idempotency key `backup-remote:<copy>:attempt:<n>` and records the attempt (offsite.ts:690-760).
- The upload itself is the separate, UNSCHEDULED `backup.remote_copy` job. That job keeps the gate.
- `evaluateAndRecordPolicyTransition` (offsite.ts:468-517) reads the policy, computes status from database rows and `listAssigned`, and writes the policy setting, plus `backup.policy.unmet` in a transaction. It does no mail and no network call. Downstream SIEM delivery is the separate, retry-safe `siem.deliver` job.
- An interrupted sweep has therefore either committed each candidate's staging or not, and the next sweep (15 min) repeats it.

R8. **Never listed (a test enforces this):**
- `backup.create`, `backup.verify`, `backup.retention.prune`.
- `files.retention`. It deletes stored objects (`storage.delete`, files/index.ts:1043-1052), so it is not database-only. It is idempotent, but it keeps the gate.
- Every unscheduled type.

The other scheduled types are already retry-safe and unaffected.

### Settlement rule

R9. **Where.** The decision lives in `#settle`, on the `outcome === "interrupted"` branch only (queue.ts:403-420, writer W1), so `interrupt`, `reap` and `reconcileOutboxLease` share it. An attempt is superseded when ALL of these hold:
- `row.schedule_name` and `row.schedule_slot` are set;
- the schedule registered under that name exists and its `type === row.type`;
- `row.type` is in `SUPERSEDABLE_SCHEDULED_TYPES`;
- the registered handler is not retry-safe (otherwise it would be queued, as today);
- the reason is supersedable (R9a);
- it is not `inheritedUnknown` (W2), and never a handler-returned `unknown` (W3).

R9a. **Supersedable reasons (M1 as chosen by the lead, confirmed by the reviewer).**
- Always supersedable: `JOB_WORKER_STOPPED`, `JOB_LEASE_EXPIRED`, `JOB_LEASE_INTERRUPTED`, `JOB_SETTLEMENT_INTERRUPTED`.
- `JOB_HANDLER_INTERRUPTED` is supersedable ONLY when the thrown error is a transient MySQL driver error, recognised by `isTransientDatabaseError(error)` in `housekeeping.ts`:
  - **Which object is read (reviewer condition 1).**
    - It reads only the database error itself. That is either the thrown error, or, when the thrown error is a Drizzle `DrizzleQueryError` (`instanceof`, drizzle-orm errors.js:10-16), its `.cause`, one level and never deeper.
    - The object read must be a mysql2 error: a server error has a numeric `errno` and a string `sqlState`; a connection error has `fatal === true` and a string `code`.
    - It never reads `message`. It never accepts a bare Node code (for example an `ECONNRESET` from an HTTP client or a file call) on an object that is not a mysql2 error.
  - **The closed list (condition 2):**
    - lock: errno `1213` (ER_LOCK_DEADLOCK), `1205` (ER_LOCK_WAIT_TIMEOUT);
    - connection: code `PROTOCOL_CONNECTION_LOST`, code `ECONNRESET` on the pool connection (`fatal === true`), errno `2006` (CR_SERVER_GONE_ERROR), `2013` (CR_SERVER_LOST). mysql2 marks connection-level errors fatal (mysql2 lib/base/connection.js:172-173, :255, :264);
    - query time: errno `1317` (ER_QUERY_INTERRUPTED), `3024` (ER_QUERY_TIMEOUT).
  - **Explicitly never superseded (condition 3; named in the code and tested):** `1044`, `1045`, `1142`, `1143`, `1290`, `1836`, `1146`, `1054`, `1062`, `1451`, `1452`, `3819`, any error without a listed code, and every non-database error including `ChainKeyMismatchError` (chain.ts:422).
  - **N2 (binding, code time): the never-list is checked first.** `isTransientDatabaseError` checks the never-list errnos (and their codes) before any transient rule, so an error that is both fatal and on the never-list (for example `1045` at the connection handshake, which mysql2 marks fatal) is never superseded.
  - **Code-time precision:** the connection errnos `2006` and `2013` count only on a connection-shaped error (`fatal === true`); a server-shaped object carrying errno 2006 without `fatal` stays unknown. The lock and query-time errnos require a numeric `errno` and a string `sqlState`.
  - To make this possible, the catch at queue.ts:311 becomes `catch (error)` and passes `isTransientDatabaseError(error)` to `interrupt` as a boolean. The error object itself is not stored or logged by this change.
- **Every other throw stays `unknown` exactly as today.** It still blocks End maintenance and the upgrade gate. No handler is changed; none catches `ChainKeyMismatchError`. No existing loud signal becomes quieter.

A superseded attempt:
- settles as `failed` with reason `JOB_INTERRUPTED_SUPERSEDED`, `allow_retry=false`, the payload cleared and `interruption_pending=false`;
- has its attempt row set to `interrupted` with the original reason code;
- is not requeued or replayed. The next slot does the work.

An ad-hoc enqueue of a listed type (no schedule slot) keeps today's behaviour and becomes `unknown`.

R9b. **A throw of the engine's own abort sentinel (amendment 2; lead decision after the reviewer rated it "accept with conditions").**
- **Why.** The owner's worker ran without a restart, so their unknown rows came from lease expiry, a handler throw or a settlement interruption. A slow database during a build can fail a heartbeat while the lease is still live; the handler then stops by throwing, and before this rule the row stayed `unknown`.
- **Answers on file (lines at the increment 20 code head before this amendment, e135a327):**
  - *Which listed handlers observe the abort.* The engine aborts with no reason object, and the only thing an abort makes anyone throw is `assertStillOwned`'s fresh `conflict("JOB_LEASE_LOST")` (queue.ts:267). Nothing throws `signal.reason`.
    - The engine itself calls `assertStillOwned()` before every handler (queue.ts:322). That applies to all 10 types, in a small window.
    - `audit.chain.seal`, `audit.chain.sweep`, `audit.checkpoint.create`, `audit.retention.run` and `security.correlation.run` (audit/index.ts:117-138) never read `job.signal` or call `assertStillOwned`. They run to the end, and execute then settles `JOB_LEASE_INTERRUPTED` (queue.ts:329-330), which is supersedable.
    - `http.rate_limit.cleanup` (rateLimiter.ts:199), `protection.cleanup` (protection/index.ts:192), `protection.signin_bans.cleanup` (signInBans.ts:251) and `orders.increment07.startup` (orders/index.ts:240) check once, at the start.
    - `backup.remote_copy.sweep` checks at the start (offsite.ts:1502) and in each candidate transaction (:1526). It rethrows `JOB_LEASE_LOST` by identity (:1562-1563).
  - *Lease-expiry ordering.* If the heartbeat finds the lease already past (queue.ts:301), the handler's settle fails `#owned` and returns false, so the reaper settles `JOB_LEASE_EXPIRED`. Both orderings end superseded. If the heartbeat transaction throws while the lease is live (queue.ts:303), the handler's throw settles FIRST, because `#owned` succeeds and the reaper cannot win. The row was `unknown`; this is the case R9b closes.
  - *Worker-stop ordering.* After the 12 s grace the worker aborts and waits 3 s (worker.ts:104-106), then calls `interrupt(JOB_WORKER_STOPPED)` (:116).
    - A throw inside the 3 s window settles first (it was `unknown`; R9b closes this).
    - A return inside the window gives `JOB_LEASE_INTERRUPTED`.
    - A handler still running after it gives `JOB_WORKER_STOPPED`.
    - Both of the last two are superseded.
- **The rule (reviewer conditions 1-5, binding):**
  - `EngineAbort { reasonCode: "JOB_LEASE_INTERRUPTED" | "JOB_WORKER_STOPPED" }` is module-private in queue.ts. Nothing exports a constructor, type guard or helper.
  - The heartbeat aborts with `EngineAbort("JOB_LEASE_INTERRUPTED")`, both when the lease is not owned and when its transaction throws. The worker stop aborts through `engine.abortForStop(claim)` with `EngineAbort("JOB_WORKER_STOPPED")`. Every other abort site stays reason-less.
  - Only the aborted branch of `assertStillOwned` records, and only the `JOB_LEASE_LOST` object it has just created. It records into a per-claim `WeakSet`, held by the engine per claim object.
  - A `JOB_HANDLER_INTERRUPTED` throw that is not a transient database error (`isTransientDatabaseError` is checked first) qualifies only if all three hold:
    - `signal.aborted`;
    - `signal.reason instanceof EngineAbort`;
    - the thrown value `===` an object recorded for THIS claim.
    - There is no `.cause` unwrapping and no matching by name, message or code.
  - The effect is confined to `#supersedes` for listed slot rows. The attempt's reasonCode stays `JOB_HANDLER_INTERRUPTED`. The event's `original_reason` is the EngineAbort reason, so the 5-value vocabulary is unchanged. Nothing about the thrown value is logged or stored.
- **Known limit:** rethrowing the same object is the only qualifying path. The remote sweep's `isJobLeaseLostError` rethrow (offsite.ts:1562-1563) qualifies because it rethrows by identity; a handler that wraps or rebuilds the error stays `unknown`, which fails loud.
- **Tests (housekeeping.test.ts):**
  - **Superseded:**
    - the engine's pre-handler check after a lease-live heartbeat failure;
    - a mid-run check in the handler's transaction, rethrown by identity;
    - a stop-window throw (`JOB_WORKER_STOPPED`).
  - **Stay `unknown`:**
    - a `ChainKeyMismatchError` after an engine abort;
    - a handler-built `JOB_LEASE_LOST`;
    - a wrapped sentinel;
    - a reason-less abort;
    - a thrown `signal.reason`;
    - claim A's sentinel thrown under claim B;
    - an ad-hoc listed row and a gated slot.

R10. **Audit and volume bound (L2).** Instead of `job.unknown`, the same transaction writes AT MOST one event, by these rules. The counter is derived from `job_runs` itself through the existing unique index `job_runs_schedule_slot_uq (schedule_name, schedule_slot)`. **No schema change.**
- **Streak.** For one schedule name, the streak is the run of consecutive slot rows, newest first, whose final state is not `completed`. Its start is the first slot after the newest `completed` slot of that schedule (one indexed `MAX(schedule_slot)` query).
- **First superseded attempt of a streak:** `job.interrupted.superseded`, outcome `failed`, severity WARN.
- **Later superseded attempts of the same streak:** no per-attempt event. Instead, when the slot is the first in a new 60-minute window counted from the streak start, write `job.interrupted.superseded.ongoing` (WARN) with `superseded_count`, the number of superseded rows since the streak start. That is at most 24 summary events per schedule per day; today's worst case for `audit.chain.seal` (every 10 s) would be 8,640 `job.unknown` events per day.
- Each superseded row is still a `failed` row with an attempt record in /admin/jobs, so nothing becomes invisible. Only the audit event volume is bounded.
- `#settleExpired` keeps writing `job.lease.expired` first, as today. That is an existing per-attempt event; this increment does not change it.

R10a. **SIEM keys (L6), closed or numeric.** Both new events, and the R12 events, carry only:
- `job_type`: a closed vocabulary equal to `SUPERSEDABLE_SCHEDULED_TYPES`;
- `schedule_key` (renamed from `schedule_name` at code time: the audit sanitiser drops any key containing `name` as a possible personal field, and `schedule_key` is the key the existing job events already use): a closed vocabulary equal to the schedule names registered for those types. The R13 test asserts the vocabulary matches the registrations;
- `original_reason`: closed, the 5 R9a reasons;
- `slot_epoch_s`, `attempt`, `superseded_count`, `streak_length`: numeric. `slot_epoch_s` is a new key, because the existing local `schedule_slot` attribute (queue.ts:88-89) is an ISO string and keys are global. The existing `jobAudit` attributes are not changed.
- No payload, no error text, no IDs other than the standard job resource.

Observability maintainer adds the events and keys to the SIEM catalogue (`server/modules/siem/projection.ts`).

R11. **Fencing (L5).** This changes no fencing or lease rule. Not every handler re-checks ownership. Some do, with `job.assertStillOwned(tx)` and the fencing token (for example the sweep at offsite.ts); others commit database work without re-checking. In both cases, a process whose lease was reaped can still finish committed database work, whether the row becomes unknown or superseded. An unknown row never blocks the next slot (`scheduleTick` checks only the slot's own row), so superseding adds no overlap that does not exist today. All listed handlers are idempotent, so an overlap with the next slot is harmless. That is the reason they qualify.

R12. **Attention after 3 non-completed slots (Q4, mandatory; answers challenge 3).**
- **Mandatory (reviewer condition 4).** It counts superseded, failed and unknown slots alike. That is what catches a held chain-head lock that repeats 1205 every slot.
- **Trigger.** When a slot row of an allow-listed schedule settles as non-completed (superseded, other `failed`, or `unknown`), a check (see N1 below for where it runs) reads the newest 3 slot rows of that schedule name through the unique index. If all 3 are settled non-completed and the streak has just reached length 3, it writes `job.schedule.not_completing` at ERROR severity (outcome `failed`, keys from R10a plus `streak_length`). This applies to every reason, including a `ChainKeyMismatchError` unknown, which adds a signal instead of removing one.
- **Where it shows.** The attention item is derived, not stored: `jobs.admin.scheduleAttention` (capability `jobs.read`) returns, for each allow-listed schedule whose newest 3 settled slot rows are all non-completed, `{ scheduleName, jobType, streakLength, since, lastReasonCode }`. That is at most 10 schedules times 3 rows, read through the unique index, with no new table. Client maintainer shows it:
  - as a callout at the top of /admin/jobs;
  - as the same callout on /admin/maintenance.
  The ERROR SIEM event reaches external monitoring.
- **Clearing.** The next `completed` slot of that schedule ends the streak. In that transaction, if the previous slot row was non-completed and the streak had reached 3, it writes `job.schedule.recovered` (INFO, with `streak_length`). The derived item disappears by definition. There is no manual clear; acknowledging individual rows does not clear it, only a completed run does.
- **N1 (binding, code time): concurrent settles cannot miss the event.** The check runs in its own read-committed transaction right after the settling transaction commits (running it inside the settling transaction would make two concurrent settles of the same schedule deadlock on each other's rows). It locks the newest 3 settled slot rows of the schedule `FOR UPDATE` before reading them, so two settles that commit together are serialised: the second one sees both rows and raises the event. A duplicate is prevented by checking for an existing `job.schedule.not_completing` (or `recovered`) event with the same `job_id` (the streak's first run, through `ix_audit_job`). A test settles two slots concurrently and asserts exactly one event. Residual limit: a process crash between the commit and the check skips the event for that slot; the derived `scheduleAttention` item still shows, and the next non-completed slot does not re-raise it (the streak is past 3), so the in-app callout is the reliable signal.
- **N3 (binding, code time): a canceled slot is neutral.** A `canceled` slot row (for example a slot canceled while draining) neither extends nor ends a streak; the check and the streak length skip it. Only `completed` ends a streak.
- **Streak length** counts the consecutive non-completed settled slot rows back from the newest, skipping canceled ones, capped at 1000; `since` is the slot time of the first of them.
- **Alternative not chosen.** Using the operational alerts centre (`opsAlerts.emit` and `resolve`, /admin/alerts) would need a new `source` enum value, meaning a migration on `operational_alerts.source` (opsAlerts/schema.ts:6-8, :16). It is not proposed, to keep this increment free of schema changes. It is open question Q7.

### Drift guard

R13. **Registration test (Q6: both a runtime enumeration and a source scan).**
- **Runtime.** Wrap `JobEngine.prototype.register` and `registerSchedule`, call `createContainer(testConfig(...))`, then `schedules()`. It fails if:
  - any allow-listed type is not registered as a schedule, or is registered retry-safe;
  - any R8 never-list type is in the allow-list;
  - any scheduled, non-retry-safe type is in neither the allow-list nor `GATED_SCHEDULED_TYPES` (today the 4 R8 scheduled types, each with a one-line reason);
  - the R10a `schedule_key` vocabulary differs from the registered names of the listed types.
- **Source scan.** The test reads every non-test `server/**/*.ts` file. It collects each `registerSchedule(` call site and asserts that each one's file is in the set of files whose schedules appeared at runtime, or in an explicit `CONDITIONAL_SCHEDULE_SITES` list with a one-line reason. So a module that registers a schedule only under a production setting cannot be missed silently.
- Either way this fails safe: a type that is not on the list keeps the gate.
- **Writer scan (challenge 2).** The same test asserts that the only non-test files containing `update(jobRuns)` are queue.ts and admin.ts. It also asserts that the literal `"unknown"` is assigned as a job state only in `#settle` (W1-W3) and `cancelQueued` (W4). A new writer of `unknown` therefore fails the test until it is classified here.
- **Boot-time assertion (optional, from the reviewer).** At `JobEngine` start, an allow-listed type registered retry-safe logs one `log.error` and is treated as NOT supersedable (it is simply queued, as retry-safe). It does not throw, so a false positive can never stop a production start.

R14. **Unit tests** in `server/modules/jobs/housekeeping.test.ts` (a new file, so the large jobs.test.ts is unchanged and still passes).
- **Superseded** (each becomes `failed JOB_INTERRUPTED_SUPERSEDED`, is not requeued, and follows the R10 event rule):
  - a listed slot attempt for each of the 5 reasons: worker stop, lease expiry through `reap`, lease interruption, settlement interruption, and a handler throw of errno 1213;
  - a thrown `DrizzleQueryError`-shaped error whose `.cause` has errno 1205;
  - each remaining listed code: 2006, 2013, 1317, 3024, `PROTOCOL_CONNECTION_LOST`, and `ECONNRESET` with `fatal: true`.
- **Stay `unknown`, exactly as today**, and still block End maintenance (`JOB_DRAIN_UNPROVED`) and the gate query:
  - `ChainKeyMismatchError` from `audit.chain.seal`;
  - errno 1045, and each of 1044, 1142, 1143, 1290, 1836, 1146, 1054, 1062, 1451, 1452 and 3819;
  - `ECONNRESET` without `fatal`, and a non-mysql2 `Error` with `code: "ECONNRESET"` (a bare Node code);
  - a plain `Error` whose message contains "Deadlock" (to prove there is no message matching);
  - a code nested two `.cause` levels deep;
  - an ad-hoc listed attempt, a gated slot attempt (`backup.create`), a mail job, and a slot row whose schedule's registered type differs from `row.type`;
  - a handler-returned `unknown` and an `inheritedUnknown`.
- **Volume.** 5 consecutive superseded slots write one `job.interrupted.superseded`, and an `.ongoing` only once the 60-minute window passes, with the right `superseded_count`.
- **Attention.**
  - 3 consecutive superseded slots write one `job.schedule.not_completing` at ERROR and `scheduleAttention` lists the schedule (condition 5).
  - 3 consecutive 1205 throws (a held chain-head lock) are superseded and raise it the same way (condition 4).
  - 3 consecutive non-completed slots of mixed kinds (superseded, failed and unknown) also write one `job.schedule.not_completing` at ERROR, and `scheduleAttention` lists the schedule.
  - A 4th does not write it again.
  - A completed slot writes `job.schedule.recovered` and empties `scheduleAttention`.
  - 2 non-completed slots then a completed one write neither event.
- **End maintenance** is no longer blocked by a superseded attempt.
- **N1:** two slots settled concurrently write exactly one `job.schedule.not_completing`.
- **N3:** a canceled slot between non-completed slots is neutral.
- A mail job on a schedule slot (worker stop and a 1213 throw) and an `inheritedUnknown` row both stay unknown.
- **R9b engine abort (amendment 2):** see R9b for its tests.

## D. Backlog action: DROPPED

R15-R17 are removed by the lead's ruling (answer to challenge 1, section L). There is no `jobs.admin.housekeepingBacklog`, no `jobs.admin.reconcileHousekeeping` and no bulk panel. The reviewer's L1 (the dialog total against the cap) goes with it. Reconciliation stays one by one through `jobs.admin.acknowledgeUnknown`, as today.

## E. Existing unknown rows at the upgrade to increment 20

R18. Rows already `unknown` stay `unknown`. Superseding applies only to attempts settled after the new release starts. There is no data migration and no schema change; the 64-character `reason_code` fits `JOB_INTERRUPTED_SUPERSEDED`.

R19. The upgrade TO increment 20 runs the gate of the new `upgrade.sh` while the OLD release is still live, so the owner clears today's 10 one by one first (section H). Rows that appear later, after restoring an older backup or after a Docker update (section L), are also reconciled one by one in /admin/jobs.

R20. **The gate message names the types.** For example:

```
there are 10 unresolved 'unknown' job attempt(s) in job_runs; reconcile them in Administration -> Jobs (/admin/jobs) before upgrading
  audit.chain.seal: 6
  security.correlation.run: 3
  http.rate_limit.cleanup: 1
```

It shows type names and counts only, from `SELECT type, COUNT(*) … GROUP BY type ORDER BY type`. It shows no payloads, IDs or reasons.

**Sanitising (reviewer L4).** `upgrade.sh` uses `mysql --raw`, so the per-type query selects `type` only where `type REGEXP '^[a-z0-9_.]{1,64}$'`. Rows with any other type are counted on one line, `(unrecognised type): N`. The total in the refusal line stays the full count.

## F. Upgrade path (deploy/, delivery maintainer implements)

R21. **Check before the build as well as after.** `upgrade.sh` runs the unknown-jobs check (with the R20 per-type lines) BEFORE `build_release`, so the operator learns about it before a long build. The existing check after the build (:136-138) and the check after the stop (:198-200) stay. The message and refusal are identical; nothing is weakened.

R22. **The build must not starve live services.** `build_as_user` gets these properties:
- `Nice=10`, `CPUWeight=20`, `IOWeight=20`;
- `IOSchedulingClass=best-effort`, `IOSchedulingPriority=7`;
- `OOMScoreAdjust=800`, so the kernel kills the build first rather than mysqld or the worker. Killing the build is safe: the staged directory is removed by its trap and the script stops before any service is stopped.

When swap is active (`SwapTotal > 0`):
- `MemoryHigh=<max(768M, MemTotal - 768M)>` to throttle the build into swap;
- `MemoryMax=<max(MemTotal + SwapTotal - 512M, MemTotal)>` as the hard ceiling.

**Deviation accepted by the lead at code time:** MemoryMax is floored at MemTotal. With very little swap, `MemTotal + SwapTotal - 512M` would fall below RAM and below MemoryHigh. Both MemoryHigh and MemoryMax are rounded down to whole MiB. Implemented in `deploy/lib.sh` `build_priority_compute`.

Without swap, no memory ceiling is set, because a ceiling would make a 1 GB build fail every time. When `MemTotal + SwapTotal < 3 GB`, `upgrade.sh` prints one warning line. It is a warning, not a gate:
- with `SwapTotal == 0`: "Low memory and no swap: building now can slow the portal and interrupt background jobs. Start maintenance first, or add swap (see UPGRADE.md)."
- with `SwapTotal > 0`: "Low memory: building now can slow the portal and interrupt background jobs. Start maintenance first (see UPGRADE.md)."

`build_as_user` is also used by `install.sh:90` (fresh installs, with MySQL live). The same properties therefore apply there, which is intended. The warning is printed only by `upgrade.sh`.

**Preflight.** Before the first build step, `upgrade.sh` and `install.sh` (through `build_as_user`) run `systemd-run --wait --collect --quiet <the R22 properties> /bin/true` once. If that fails, they print "build priority settings not supported here; building without them" and use today's property set for this run. The preflight decides only which property set is used; a failure of any real build step still stops the script as today.

**N4 (binding, code time): the fallback keeps the sandbox.** When the preflight fails, the fallback drops ONLY the R22 priority properties: `Nice`, `CPUWeight`, `IOWeight`, `IOSchedulingClass`, `IOSchedulingPriority`, `OOMScoreAdjust`, `MemoryHigh` and `MemoryMax`. It never drops the existing build sandbox properties (lib.sh:234-241): `User`, `NoNewPrivileges`, `ProtectSystem`, `ProtectHome`, `PrivateTmp`, `PrivateDevices`, the empty `CapabilityBoundingSet`, `InaccessiblePaths` and `ReadWritePaths`. CI asserts this with `systemctl show` on the transient unit for both the full and the fallback set.

**I/O is best effort.** The I/O settings (`IOWeight`, `IOSchedulingClass`, `IOSchedulingPriority`) are best effort: the kernel applies them only with the BFQ scheduler or io cost control, and most virtual disks use neither. systemd skips unsupported controller writes with a log line only. The stated protections are `Nice`, `CPUWeight`, `OOMScoreAdjust` and, with swap, `MemoryHigh` and `MemoryMax`.

**Swap information line.** Before the build, `upgrade.sh` prints exactly one of: "swap: active N MB" (SwapTotal), "swap: none", or "swap: /swapfile.readypackets present but could not be switched on". It is information only, never a gate.

`migrate_release` and `ops_run` are not changed.

R23. **Why "swap: 0B".** That figure is systemd's per-unit accounting for the transient build unit (its swap use), not whether the host has swap. On its own it neither confirms nor rules out host swap.
- `upgrade.sh:100-106` only re-enables `/swapfile.readypackets` if the file exists with mode 600, owner root and one link.
- Only `auto-install.sh` creates that file: with `--swap yes`, or with `auto` when RAM plus swap is under 3 GB (auto-install.sh:183-190). `install.sh` never does.
- So an install done with `install.sh`, `--swap no`, or auto on a host that already had enough swap has no such file.
- The owner checks with `swapon --show`, `free -m` and `ls -l /swapfile.readypackets`. This cannot be verified off the server.

R24. **CI**, in the existing native-install workflow, on a real systemd runner:
- `shellcheck`, as today.
- **Build-unit probe.** Source `deploy/lib.sh` and run `build_as_user` with an explicit `--unit=<name>` and a probe command. The probe prints `/proc/self/oom_score_adj` and `nice`, then sleeps briefly.
  - It asserts `800` and `10` itself.
  - While the unit runs, the parent asserts `systemctl show -p CPUWeight,IOWeight,Nice,OOMScoreAdjust,IOSchedulingClass,IOSchedulingPriority <unit>` (expect 20, 20, 10, 800, best-effort, 7). `--collect` removes the unit afterwards.
  - It checks `cpu.weight` from the cgroup file only if that file exists. It does not check `io.weight` from cgroup files, because that depends on the runner's kernel and controllers.
- **Synthetic-row test** in `native-install-upgrade.sh`.
  - Insert one synthetic `unknown` row of type `audit.chain.seal`.
  - Run `upgrade.sh --yes`, then assert that it stops with exactly the existing refusal text plus the per-type line `audit.chain.seal: 1`.
  - Assert that neither `releases/.reviewed.*` nor `releases/.build.*` appeared and that `releases/` is unchanged. The pre-build check sits before `build_release` (upgrade.sh:132), after `db_schema` and `mysql_schema` are defined (:125-130).
  - Then delete the synthetic row (test-only); the existing upgrade checks continue unchanged.

- **Preflight fallback.** A CI case forces the preflight to fail (an unsupported property injected only in the test). It asserts the one line, a successful build with today's properties, and that a deliberately failing build step still stops the script with a non-zero exit.
- The synthetic-row case also inserts one row with a type outside `^[a-z0-9_.]{1,64}$` and asserts `(unrecognised type): 1` with the raw value not printed.

No existing gate or confirmation is removed or relaxed.

R25. **UPGRADE.md** (delivery maintainer). A new first step, before running `upgrade.sh`:

> **Start maintenance before you run the upgrade.** Open Administration → Maintenance, click "Start maintenance", and wait until Drain status reads "Queue drained". The upgrade builds the new release before it stops anything. On a small server the build can slow the database and the background worker enough that scheduled jobs are interrupted. With maintenance on, no background job runs during the build, so none can be interrupted.

Also:
- The table row for the unknown-jobs refusal gets the per-type output and points only to the one-by-one acknowledgement in /admin/jobs.
- Known limits (docs and merge record): "The Docker update path (`rp-docker.sh up`) has no unknown-jobs gate, no drain check and no pre-upgrade backup. Before updating a Docker install, start maintenance and wait for 'Queue drained', take a backup, then run `rp-docker.sh up`. Attempts left 'unknown' after a restore or a Docker update are reconciled one by one in /admin/jobs."
- Known limit (Q3): the audit retention history can show an interrupted run as "running"; that is out of scope for this increment.
- A note explains "swap: 0B" (R23).

## G. Exact UI strings (client maintainer)

The bulk panel is dropped with section D. Remaining UI:

- **Reason label.** `jobs.admin.list` and `detail` already return `reasonCode` (admin.ts:38-45).
  - In the list, when `reasonCode === "JOB_INTERRUPTED_SUPERSEDED"`, show "Interrupted; the next scheduled run does this work" as a secondary line under Status. There is no new column.
  - In job detail, show the same text in the Summary "Reason" row.
- **Attention callout (R12)**, on /admin/jobs above the list and on /admin/maintenance, one per item from `jobs.admin.scheduleAttention`, severity error:
  - Title: "A scheduled job is not completing"
  - Text: "{scheduleName} has not completed for {streakLength} scheduled runs in a row, since {since}. Open its runs below and check the reason of the latest one." Format `{since}` with the existing date format. When `streakLength` exceeds 99, show "more than 99".
  - On /admin/jobs, a link "Show these runs" filters the list by that job type. On /admin/maintenance, the link "Open Jobs" goes to /admin/jobs.
  - **Maintenance wording (code-time review CL2):** on /admin/maintenance only, the text's last sentence is "Open Jobs and check the reason of the latest run." instead of "Open its runs below and check the reason of the latest one."
  - **Accessibility (code-time review CL1):** the items are static callouts under one heading, "A scheduled job is not completing". A single polite `role="status"` count line reads "1 scheduled job is not completing" or "{n} scheduled jobs are not completing". There is no `role="alert"` on load.
  - It is visible to users with `jobs.read`. It has no button; it clears by itself once a run completes.

## H. Interim for the owner (before increment 20)

R26. **The order of steps.**
1. Start maintenance and wait for "Queue drained". From here nothing new is claimed or queued, so no new unknown can appear.
2. In /admin/jobs, acknowledge each of the 10 with `RECONCILED`. First check that their types are housekeeping types (section C). If any is `backup.create`, `backup.verify`, `backup.retention.prune`, `files.retention` or an external type, check that effect first.
3. Run the same `deploy/upgrade.sh --yes <commit>`. It reuses the already-built release, so there is no new build (lib.sh:267-274). If the earlier build had been interrupted, `releases/<sha>` does not exist and it builds again. With maintenance on, that is harmless.
4. After "Upgrade verified", end maintenance with fresh MFA.

Do not set `reconciled_at` directly in SQL; that skips the audit trail.

R27. **Read-only checks to confirm the cause.** These cannot be verified off the owner's server:

```
SELECT type, reason_code, COUNT(*), MIN(updated_at), MAX(updated_at)
FROM job_runs WHERE state='unknown' AND reconciled_at IS NULL GROUP BY type, reason_code;
```

```
journalctl -k --since -12h | grep -iE 'oom|killed process'
```

```
journalctl -u readypackets-worker --since -12h | tail -50
```

```
swapon --show; free -m; ls -l /swapfile.readypackets
```

## I. Security notes

- **Superseding (R9) never re-executes.** The worst case of a wrong allow-list entry is a hidden partial external effect. It is mitigated by the code-only list with per-type proof, the R8 never-list, the R13 drift test, and the restriction to schedule-slot rows.
- **Only transient database errors are superseded (R9a).** Any other throw, including `ChainKeyMismatchError`, stays `unknown` and keeps blocking End maintenance and the upgrade gate, as today.
- **Persistent faults become louder, not quieter (R12).** After 3 non-completed slots there is an ERROR event and a visible callout.
- **No bulk attestation surface.** Section D is dropped, so no filter could attest a security-relevant `unknown` row in bulk.
- **No command-line path exists**, so no root shell can bypass MFA.
- **The deploy change (R22) only lowers the build's priority.** The out-of-memory preference makes the build, not the database or worker, the victim.

## J. Decisions and open questions

- Q1 (decided): there is no bulk action, so no step-up question remains. `acknowledgeUnknown` keeps the existing 10-minute `maintenance.manage` window.
  Later: increment 22 added a bulk action with the same rule, permission and step-up; see [INCREMENT_22_CONTRACT](INCREMENT_22_CONTRACT.md).
- Q2 (decided): moot with section D dropped. Maintenance ON remains the recommended practice before an upgrade (R25).
- Q3 (decided): out of scope. It is listed as a known limit in the docs (R25).
- Q4 (decided): mandatory, as R12.
- Q5 (decided): no `NODE_OPTIONS` memory limit in this increment.
- Q6 (decided): both a runtime enumeration and a source scan, as R13. The boot assertion only logs, it never throws.
- Q7 (decided): the R12 attention item stays derived. No migration.
- Q8 (decided): the 60-minute summary window in R10 is accepted.
- N1-N4 (binding reviewer lows, recorded at code time): N1 and N3 in R12, N2 in R9a, N4 in R22.

## K. What cannot be verified off the owner's server

- The types and reasons of the 10 rows.
- Whether the out-of-memory killer acted.
- Whether the host has swap.
- The host's RAM.
- Whether the worker restarted during the build.

All of these are covered by the read-only checks in R27.

**Evidence received after the upgrade (general terms only).** The owner's upgrade completed and was verified, with migrations up to date. Read-only checks showed:
- no out-of-memory kill in a kernel log window that included the build;
- the worker ran continuously between the previous upgrade and this one and stopped cleanly on SIGTERM, so the 10 unknown rows of that period are not worker-stop interruptions. That leaves lease expiry, a handler throw or a settlement interruption;
- scheduled jobs just before maintenance were healthy (tens of milliseconds).
Starvation during the build is still unproven: the log window received did not cover it. This changes nothing in the design; the R22 OOM preference stays as a harmless safeguard.

## L. Answers to the lead's challenges (amendment 1)

**Challenge 1: is the bulk action reachable?** Only in one-off cases, so section D is dropped (lead's ruling, 04:00 EST).
- **Native path: never.** `upgrade.sh` refuses while unresolved unknown rows exist, before the build (:136-138) and after the services stop (:198-200). So the first increment 20 start sees none, and afterwards R9 settles listed slot interruptions as `failed`.
- **Docker update path: once per update.** `rp-docker.sh cmd_up` (:121-196) has no unknown-jobs gate, no drain check and no pre-upgrade backup. It builds at :185 and stops `caddy web worker` at :189-193; the old worker's code writes `unknown` for a listed job that was running. It then migrates through the compose `migrate` service (compose.yaml:138-140). This leaves 0-2 rows (CONCURRENCY 2). It is documented as a known limit (R25).
- **Restoring an older database backup.** offlineRestore.ts has no release or schema compatibility check on `job_runs` rows, so rows that were unknown when that backup was taken come back.
- **Rollback.** A code-only symlink rollback is not supported (UPGRADE.md:193); a database rollback is the restore case.
- **New unknown rows on increment 20.** Under R9a, non-transient throws of listed types (for example `ChainKeyMismatchError`) still become `unknown`. The section D filter would have matched them and allowed bulk attestation of exactly the signal M1 protects. That decided the drop.

**Challenge 2: all paths to unknown.** See the W1-W4 table in section A. Only W1 can supersede (R9). The R13 writer scan stops a new writer from bypassing the classification, and R14 covers all 5 reasons.

**Challenge 3: a persistently failing handler.**
- What the operator sees: each superseded slot is a Failed row with the reason line (section G). After 3 non-completed slots in a row, a callout on /admin/jobs and /admin/maintenance appears and an ERROR `job.schedule.not_completing` event goes to the audit log and SIEM; it clears on the next completed slot (R12).
- A non-transient throw such as `ChainKeyMismatchError` additionally stays `unknown` and blocks End maintenance and the gate, as today.
- Flood bound: one WARN event at the start of a streak, then at most one `.ongoing` count per 60 minutes per schedule, instead of up to 8,640 events per day for `audit.chain.seal` (R10).
