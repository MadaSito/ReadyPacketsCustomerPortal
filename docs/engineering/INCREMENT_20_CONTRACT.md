# Increment 20 contract: interrupted housekeeping jobs and the unknown-jobs upgrade gate

**Source.** The owner's server, relayed by the lead on 2026-12-11 at 03:49 EST. The installed release is 8f1464c6 (increment 18). Running `deploy/upgrade.sh --yes <newer main>` built the release, which reported "Memory peak: 994.5M (swap: 0B)", and then stopped with "there are 10 unresolved 'unknown' job attempt(s) in job_runs". That is the same count as before the previous upgrade. The lead's go-ahead for the design came at 03:53 EST.

**Baseline.** Investigated against main 03d72307 (read-only).

**Owners.**
- Design and jobs server side (`server/modules/jobs/**` and the handlers' registration flags): assurance_builder.
- UI: client_builder.
- Deploy scripts, UPGRADE.md, other docs and the PR: delivery_builder.
- SIEM catalogue: observability_builder.
- Design and code review: mfa_security_reviewer.

**Gate.** No feature code until the design verdict has no open High or Medium.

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

## C. Superseded settlement (server, assurance_builder)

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

R9. In `JobEngine.interrupt` and `#settleExpired` (queue.ts:355-391), an attempt is superseded when ALL of these hold:
- the row has `schedule_name` and `schedule_slot` set (a schedule-slot row);
- `row.type` is in the allow-list;
- the job would otherwise be settled to `unknown` (not retry-safe).

A superseded attempt:
- settles as `failed` with reason `JOB_INTERRUPTED_SUPERSEDED`, `allow_retry=false`, the payload cleared and `interruption_pending=false`;
- has its attempt row set to `interrupted` with the original reason code;
- is not requeued or replayed. The next slot does the work.

An ad-hoc enqueue of a listed type (no schedule slot) keeps today's behaviour and becomes `unknown`.

R10. **Audit.** Instead of `job.unknown`, the same transaction writes one `job.interrupted.superseded` event:
- category `job`, outcome `failed`, severity WARN;
- attributes `job_type`, `schedule_name`, `schedule_slot`, `original_reason` (one of `JOB_WORKER_STOPPED`, `JOB_HANDLER_INTERRUPTED`, `JOB_LEASE_EXPIRED`, `JOB_LEASE_INTERRUPTED`, `JOB_SETTLEMENT_INTERRUPTED`) and `attempt`;
- no payload.

`#settleExpired` keeps writing `job.lease.expired` first. observability_builder adds both events to the SIEM catalogue.

R11. **Fencing.** This changes no fencing or lease rule. A process whose lease was reaped can, today, still finish database work in a transaction that does not re-check ownership. That is true whether the row becomes unknown or superseded. All listed handlers are idempotent, so an overlap with the next slot is harmless. That is the reason they qualify.

R12. **Visibility.** Superseded attempts show in /admin/jobs as Failed with the reason text in section G. The ops "attention" check is not changed in this increment (open question Q4: alert after N consecutive superseded slots of one schedule).

### Drift guard

R13. A test enumerates the real container's registrations, the same way as the investigation: wrap `JobEngine.prototype.register`, then `createContainer(testConfig(...))`, then `schedules()`. It fails if:
- any allow-listed type is not registered as a schedule;
- any allow-listed type is retry-safe (the entry would be pointless);
- any of the R8 never-list types is in the allow-list;
- any scheduled, non-retry-safe type is in neither the allow-list nor the explicit `GATED_SCHEDULED_TYPES` set. Today that set is the 4 R8 scheduled types, each with a one-line reason. So every new scheduled type needs an explicit decision.

R14. Unit tests in `server/modules/jobs/jobs.test.ts`. Each of these cases becomes `failed JOB_INTERRUPTED_SUPERSEDED`, writes one `job.interrupted.superseded`, and is not requeued:
- a listed schedule-slot attempt interrupted by stop;
- the same, interrupted by a handler throw;
- the same, interrupted by lease expiry.

These stay `unknown`, as today:
- an ad-hoc listed attempt;
- a gated schedule-slot attempt (`backup.create`);
- a mail job.

Also: End maintenance is no longer blocked by a superseded attempt.

## D. Backlog action (server, assurance_builder; UI, client_builder)

R15. **Query `jobs.admin.housekeepingBacklog`** (`jobs.read`). It returns:
- `{ items: { type, count }[] }` for unknown, unreconciled schedule-slot rows whose type is in the allow-list, ordered by type;
- `otherUnresolved`: the count of every other unknown, unreconciled row;
- `maintenanceActive`;
- `total`.

It returns no payloads, IDs or reasons.

R16. **Mutation `jobs.admin.reconcileHousekeeping`.**
- **Access:** the `maintenance.manage` capability, which needs a full admin session and step-up within 10 minutes. Open question Q1: require a fresher step-up, for example 5 minutes.
- **Input:** `{ confirmation: z.literal("RECONCILE HOUSEKEEPING"), expectedTotal: int 1..10000 }`.
- **Preconditions:** worker maintenance must be ON, else `MAINTENANCE_REQUIRED`. Then, in one transaction, it locks the gate row with `gateDraining(tx, "share")` and selects matching rows `FOR UPDATE`. If the matching total differs from `expectedTotal`, it refuses with `HOUSEKEEPING_BACKLOG_CHANGED`.
- **Effect:**
  - Sets `reconciled_at` and clears `payload_enc` on at most 200 rows, oldest first.
  - Writes one `job.unknown.acknowledged` per row, with reason `JOB_RECONCILIATION_HOUSEKEEPING` and attributes `job_type` and `schedule_name`.
  - Writes one summary event, `job.unknown.bulk_acknowledged`, with the counts per type.
- **Returns:** `{ reconciled, remaining }`.
- Rows that are not on the list (external effects) are never touched, and stay one by one through `acknowledgeUnknown`.

R17. **Tests:**
- refused without maintenance, without step-up, for a non-admin, with the wrong confirmation, and with a stale `expectedTotal`;
- reconciles only listed schedule-slot rows (an ad-hoc listed row, a `backup.create` row and a mail row are untouched);
- caps at 200;
- one audit event per row, plus the summary event;
- `/admin/maintenance` reaches `queue_drained` afterwards when nothing else is unresolved.

## E. Existing unknown rows at the upgrade to increment 20

R18. Rows already `unknown` stay `unknown`. Superseding applies only to attempts settled after the new release starts. There is no data migration and no schema change; the 64-character `reason_code` fits `JOB_INTERRUPTED_SUPERSEDED`.

R19. The upgrade TO increment 20 runs the gate of the new `upgrade.sh` while the OLD release is still live. The new backlog action does not exist yet, so the owner clears today's 10 one by one first (section H). After increment 20, the backlog action (R16) clears any later listed rows.

R20. **The gate message names the types.** For example:

```
there are 10 unresolved 'unknown' job attempt(s) in job_runs; reconcile them in Administration -> Jobs (/admin/jobs) before upgrading
  audit.chain.seal: 6
  security.correlation.run: 3
  http.rate_limit.cleanup: 1
```

It shows type names and counts only, from `SELECT type, COUNT(*) … GROUP BY type ORDER BY type`. It shows no payloads, IDs or reasons.

## F. Upgrade path (deploy/, delivery_builder implements)

R21. **Check before the build as well as after.** `upgrade.sh` runs the unknown-jobs check (with the R20 per-type lines) BEFORE `build_release`, so the operator learns about it before a long build. The existing check after the build (:136-138) and the check after the stop (:198-200) stay. The message and refusal are identical; nothing is weakened.

R22. **The build must not starve live services.** `build_as_user` gets these properties:
- `Nice=10`, `CPUWeight=20`, `IOWeight=20`;
- `IOSchedulingClass=best-effort`, `IOSchedulingPriority=7`;
- `OOMScoreAdjust=800`, so the kernel kills the build first rather than mysqld or the worker. Killing the build is safe: the staged directory is removed by its trap and the script stops before any service is stopped.

When swap is active (`SwapTotal > 0`):
- `MemoryHigh=<max(768M, MemTotal - 768M)>` to throttle the build into swap;
- `MemoryMax=<MemTotal + SwapTotal - 512M>` as the hard ceiling.

Without swap, no memory ceiling is set, because a ceiling would make a 1 GB build fail every time. When `MemTotal + SwapTotal < 3 GB`, `upgrade.sh` prints one warning line. It is a warning, not a gate:
- with `SwapTotal == 0`: "Low memory and no swap: building now can slow the portal and interrupt background jobs. Start maintenance first, or add swap (see UPGRADE.md)."
- with `SwapTotal > 0`: "Low memory: building now can slow the portal and interrupt background jobs. Start maintenance first (see UPGRADE.md)."

`build_as_user` is also used by `install.sh:90` (fresh installs, with MySQL live). The same properties therefore apply there, which is intended. The warning is printed only by `upgrade.sh`.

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

No existing gate or confirmation is removed or relaxed.

R25. **UPGRADE.md** (delivery_builder). A new first step, before running `upgrade.sh`:

> **Start maintenance before you run the upgrade.** Open Administration → Maintenance, click "Start maintenance", and wait until Drain status reads "Queue drained". The upgrade builds the new release before it stops anything. On a small server the build can slow the database and the background worker enough that scheduled jobs are interrupted. With maintenance on, no background job runs during the build, so none can be interrupted.

Also:
- The table row for the unknown-jobs refusal gets the per-type output and points to the backlog action (increment 20 and later) or the one-by-one acknowledgement.
- A note explains "swap: 0B" (R23).

## G. Exact UI strings (client_builder)

Panel on /admin/jobs, above the job list. Rules settled with client_builder on 2026-12-11:

- **Housekeeping rows exist (`total > 0`).**
  - Title: "Housekeeping jobs awaiting reconciliation"
  - Intro: "These scheduled housekeeping jobs only change the portal database, and each later run repeats their work. Recording reconciliation marks the interrupted attempts as checked. Nothing is run again."
  - Table headers: "Job type", "Interrupted attempts"
- **Only other rows (`total === 0` and `otherUnresolved > 0`).** No intro, table or button; only a warning callout.
  - Title: "Unresolved job attempts"
  - Text: the `otherUnresolved` sentence below.
- **Other rows.** When `otherUnresolved > 0`: "1 other unresolved job attempt can have effects outside the portal, such as e-mail, file storage, webhooks or backups. Review it in the list below." The plural is "{n} other unresolved job attempts can have effects outside the portal, such as e-mail, file storage, webhooks or backups. Review them one by one in the list below."
- **The button.**
  - It is shown only to users with `maintenance.manage`. Users with only `jobs.read` see the table read-only.
  - When maintenance is off, the button is disabled with: "Start maintenance first. This action is available only while maintenance is on." The words "Start maintenance" link to /admin/maintenance.
  - Label: "Record reconciliation for housekeeping jobs"
- **The dialog.**
  - Title: "Record reconciliation for {k} housekeeping job attempt(s)?", where `k = min(total, 200)`. When `total > 200`: "Record reconciliation for 200 of {total} housekeeping job attempts?" Use proper singular and plural ("1 attempt" / "{n} attempts").
  - Text: "This records that you have checked these interrupted housekeeping attempts. It does not run them again."
  - The typed confirmation `RECONCILE HOUSEKEEPING` comes from the existing ConfirmDialog `confirmText` prompt. Do not repeat it in the dialog text.
  - Buttons: "Record reconciliation", "Cancel"
- **Success:** "Recorded reconciliation for {reconciled} job attempt(s)." (singular and plural as above). If `remaining > 0`, add: "{remaining} more remain. Run the action again."
- **Errors.**
  - `HOUSEKEEPING_BACKLOG_CHANGED`: "The list changed. Review the updated counts and try again."
  - `MAINTENANCE_REQUIRED`: "Start maintenance first. This action is available only while maintenance is on."
  - Step-up uses the existing prompt.
- **Reason label.** `jobs.admin.list` and `detail` already return `reasonCode` (admin.ts:38-45).
  - In the list, when `reasonCode === "JOB_INTERRUPTED_SUPERSEDED"`, show "Interrupted; the next scheduled run does this work" as a secondary line under Status. There is no new column.
  - In job detail, show the same text in the Summary "Reason" row.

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
- **The backlog action (R16) keeps human attestation.** It needs an admin, step-up, maintenance on, typed confirmation, a stale-count check, one audit event per row and a 200-row cap. It is limited to the allow-list, so external-effect rows cannot be bulk-attested.
- **No command-line path exists**, so no root shell can bypass MFA.
- **The deploy change (R22) only lowers the build's priority.** The out-of-memory preference makes the build, not the database or worker, the victim.

## J. Open questions

- Q1. Should the backlog action require a fresher step-up (5 min) than the 10-minute `maintenance.manage` window?
- Q2. Should the backlog action require maintenance ON (proposed), or also be allowed while it is off?
- Q3. Audit owner: should the retention history show an old `running` row as "Interrupted"? (This is outside the jobs scope.)
- Q4. Should an ops attention alert fire after N (for example 3) consecutive superseded slots of one schedule, so a persistently throwing housekeeping job is not quiet?
- Q5. Are the memory values in R22 acceptable, and should a `NODE_OPTIONS=--max-old-space-size` limit also apply to the build steps? It is not proposed by default, because it could make the build fail.
- Q6. Production registrations could differ from the test config if a module registers only when it is enabled. Can the R13 test also run with a production-like config?

## K. What cannot be verified off the owner's server

- The types and reasons of the 10 rows.
- Whether the out-of-memory killer acted.
- Whether the host has swap.
- The host's RAM.
- Whether the worker restarted during the build.

All of these are covered by the read-only checks in R27.
