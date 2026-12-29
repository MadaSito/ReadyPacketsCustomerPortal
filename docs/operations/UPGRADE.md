# Upgrading a Native ReadyPackets Installation

Step-by-step operator guide for upgrading an active native installation (created with [`deploy/auto-install.sh`](AUTO_INSTALL.md) or [`deploy/install.sh`](INSTALL.md)) from `/opt/readypackets-src`.

---

## 1. Prerequisites before starting

1. **Interactive SSH session** to the server with `sudo` access (use `tmux` or `screen` on unstable links so a dropped SSH connection cannot interrupt the prompt sequence).
2. **Disk and memory headroom**: at least **3 GB** free under `/opt` for staging and promoting the new release, plus at least **2× the size of `/var/lib/readypackets/storage` + 1 GB** free under `/var` for the verified `pre_upgrade` backup. (`deploy/upgrade.sh` checks both before stopping services. If `/swapfile.readypackets` exists and is switched off, it switches it back on; it never creates a swap file. See [Add swap on a small server](#add-swap-on-a-small-server).)
3. **Separate key custody**: ensure you already hold a separate off-host copy of `/etc/readypackets/` (specifically `/etc/readypackets/secrets/rp_backup_key` and `/etc/readypackets/secrets/rp_data_keyring`). Encrypted `.rpbk` backup archives **never** embed the backup key.
4. **Start maintenance before you run the upgrade.** Open Administration → Maintenance, click "Start maintenance", and wait until Drain status reads "Queue drained". The upgrade builds the new release before it stops anything. On a small server the build can slow the database and the background worker enough that scheduled jobs are interrupted. With maintenance on, no background job runs during the build, so none can be interrupted. The steps are in [section 3](#3-switch-on-maintenance-mode-in-the-portal-if-mfa-is-enrolled).
5. **Node.js**: Run `/usr/local/bin/node --version` before enabling maintenance. The release requires Node.js `>=22.13.0 <23`; update that executable using a trusted distribution channel if needed, then rerun the upgrader. The upgrader stops during preflight if the installed Node version is unsupported, before it stages the release or drains traffic. The fresh-install pin (`22.23.5`) is already compatible.

### Add swap on a small server

Building a release needs about 2 GB of memory. On a server with less than 3 GB of memory plus swap, add swap before you upgrade.
`deploy/upgrade.sh` switches this file back on before each build, but only if it is exactly what `deploy/auto-install.sh` creates:
`/swapfile.readypackets`, a regular file (not a link) owned by root with mode `0600` and one link.

1. Check what you have: `swapon --show`, `free -m`, `ls -l /swapfile.readypackets`. If `swapon --show` already lists swap of 2 GB or more, stop here.
2. Check free space: `df -h /` needs at least 2.5 GB free.
3. Create, switch on and keep the swap file:

   ```bash
   sudo sh -c 'umask 077 && dd if=/dev/zero of=/swapfile.readypackets bs=1M count=2048 status=progress'
   sudo chmod 0600 /swapfile.readypackets
   sudo mkswap /swapfile.readypackets
   sudo swapon /swapfile.readypackets
   grep -q '^/swapfile.readypackets ' /etc/fstab || echo '/swapfile.readypackets none swap sw,nofail 0 0' | sudo tee -a /etc/fstab
   ```

4. Confirm: `stat -c '%a %U %h' /swapfile.readypackets` prints `600 root 1`, and `swapon --show` lists the file.

`deploy/auto-install.sh` writes the same file the same way and adds the same `/etc/fstab` line (`sw,nofail`), so the file stays on after a restart. Some virtual servers do not allow swap; if `swapon` fails, remove the file (`sudo rm /swapfile.readypackets`) and the `/etc/fstab` line, then use a server with more memory or start maintenance before the upgrade. To remove the swap later: `sudo swapoff /swapfile.readypackets`, delete the `/etc/fstab` line, delete the file.

**What "swap: 0B" in the build output means.** Lines such as `Memory peak: 994.5M (swap: 0B)` are systemd's accounting
for the build step itself: how much swap that step used. They do not say whether the server has swap. The line
`ReadyPackets: swap: …` that `deploy/upgrade.sh` prints before the build does (see [section 4](#4-run-deployupgradesh)).

---

## 2. Prepare `/opt/readypackets-src` at the reviewed commit

Run every Git operation as `root` with `umask 022` so `/opt/readypackets-src` stays root-owned (`0:0`) with no group or world write bits (`deploy/upgrade.sh` verifies source custody and refuses to run if `HEAD` does not match the target commit):

```bash
# 1. Fetch and check out the reviewed release commit or branch head as root:
sudo sh -c '
  umask 022
  cd /opt/readypackets-src
  git fetch --prune origin
  git checkout --detach origin/main
'

# 2. Inspect the exact commit you are about to deploy (as root too; see below):
sudo git -C /opt/readypackets-src log -n 1
```

Run every `git` command for `/opt/readypackets-src` with `sudo`, including read-only ones. The clone belongs to root, so
`git` run as your own user refuses it with `detected dubious ownership` and prints no commit.

If `/opt/readypackets-src` had remote credentials stripped after installation (for a private repository), configure temporary read-only deploy access first and remove it again after step 2.

---

## 3. Switch on Maintenance mode in the portal (if MFA is enrolled)

Before running `upgrade.sh` (see [section 1](#1-prerequisites-before-starting), step 4). Starting it only while the release builds leaves the build and the background jobs competing for memory and the database.

1. Sign in to the portal as an administrator and open **Administration → Maintenance** (`/admin/maintenance`).
2. Click **Start maintenance** and confirm with fresh MFA.
3. Wait until **Drain status** reads **Queue drained** (`Running jobs: 0`, `Unresolved outcomes: 0`).
   - If **Unresolved outcomes** is greater than `0`, open **Administration → Jobs** (`/admin/jobs`) and reconcile those items before upgrading (`deploy/upgrade.sh` refuses to proceed while unresolved `unknown` jobs exist).
   - If no administrator has enrolled MFA yet on a brand-new server, confirm no external writers are active; `deploy/upgrade.sh` still verifies `running = 0` and `unresolved = 0` in MySQL directly.

**Why there can be unresolved outcomes.** A background job that is not safe to run twice (for example an e-mail, a
copy to SharePoint or OneDrive, or a webhook) is marked **Unknown outcome** when the worker stops while it runs: a
restart, a reboot or a service stop. This is by design. The portal cannot tell whether the effect happened, so it does
not repeat it, and `deploy/upgrade.sh` refuses to start until an administrator has recorded a reconciliation for each
one. Check before you upgrade: on **Jobs** (`/admin/jobs`), set **Job status** to **Unknown outcome**. If any job shows
no **Reconciliation recorded** on its **Details** page, follow the first row of the
[troubleshooting table](#did-the-upgrade-apply) first.

**From increment 20, interrupted housekeeping settles by itself.** Ten scheduled housekeeping jobs work only inside the
portal database (`audit.chain.seal`, `audit.chain.sweep`, `audit.checkpoint.create`, `audit.retention.run`,
`security.correlation.run`, `http.rate_limit.cleanup`, `protection.cleanup`, `protection.signin_bans.cleanup`,
`orders.increment07.startup` and `backup.remote_copy.sweep`). When one of their scheduled runs is interrupted by a
worker stop, a lost or expired lease, an interrupted settlement or a short database fault (a deadlock, a lock wait
timeout, a lost connection or a query timeout), it is marked **Failed** with the line "Interrupted; the next scheduled
run does this work" instead of **Unknown outcome**. Nothing runs twice: the next scheduled run does the work. Any other
error of these jobs still gives **Unknown outcome**, and every other job type (e-mail, copies, webhooks, backups,
`files.retention`) is unchanged. Attempts that were already **Unknown outcome** before the upgrade stay that way and
are reconciled one by one, as below.

---

## 4. Run `deploy/upgrade.sh`

From `/opt/readypackets-src`, pass the full 40-character commit SHA checked out at `HEAD`:

```bash
cd /opt/readypackets-src
TARGET_SHA=$(sudo git -C /opt/readypackets-src rev-parse HEAD)
printf '%s\n' "$TARGET_SHA"
sudo bash deploy/upgrade.sh "$TARGET_SHA"
```

The `printf` line must print 40 characters (the commit from step 2). If it prints an empty line, stop: `git` did not
run as root (see [section 2](#2-prepare-optreadypackets-src-at-the-reviewed-commit)). Without a commit,
`deploy/upgrade.sh` only prints its usage text and exits with code 64. Nothing has changed on the server.

`deploy/upgrade.sh --help` documents one option, `--yes` (or `-y`): "Skip interactive confirmation prompts (all
custody, drain, backup and health gates still run)". Use it only for automation, after the pre-checks in this guide;
the upgrades described here are run without `--yes`.

What `deploy/upgrade.sh` does and asks at each gate:

1. **Preflight and isolated build (portal still online)**:
   - Verifies root custody of `/opt/readypackets-src`, `HEAD == $TARGET_SHA`, clean tracked files, Nginx config (`nginx -t`), TLS files, database/key secret files, swap, and free disk space.
   - Prints one swap line, for information only: `ReadyPackets: swap: active N MB`, `ReadyPackets: swap: none`, or `ReadyPackets: swap: /swapfile.readypackets present but could not be switched on`.
   - Installs Ubuntu's `ffmpeg` and `util-linux` packages if needed, before stopping services or starting database work. On minimal hosts the kit enables the `universe` package component if FFmpeg has no candidate. Allow access to your approved Ubuntu mirrors.
   - Checks for unresolved **Unknown outcome** jobs and stops if there are any, before it builds anything (see the [troubleshooting table](#did-the-upgrade-apply)).
   - If the release still has to be built and memory plus swap is under 3 GB, prints a warning (it does not stop): `Low memory and no swap: building now can slow the portal and interrupt background jobs. Start maintenance first, or add swap (see UPGRADE.md).` or, with some swap, `Low memory: building now can slow the portal and interrupt background jobs. Start maintenance first (see UPGRADE.md).`
   - Builds and promotes `/opt/readypackets/releases/$TARGET_SHA` under the unprivileged `readypackets-build` sandbox (`InaccessiblePaths=/etc/readypackets`). A release that is already built is reused without building again.
     - From increment 20 the build runs at a lower priority than the portal, the worker and MySQL: `Nice=10`, `CPUWeight=20` and `OOMScoreAdjust=800`, so that if memory runs out the kernel stops the build rather than the database or the worker. A stopped build removes its staging directory, and the script stops before any service is stopped. With swap active the build also gets a memory ceiling (`MemoryHigh` and `MemoryMax`). The I/O settings (`IOWeight=20`, best-effort class, priority 7) are best effort: the kernel applies them only with the BFQ scheduler or I/O cost control, which most virtual disks do not use.
     - If this server's systemd refuses these settings, the script prints `build priority settings not supported here; building without them` and builds with the usual sandbox only. A failing build step still stops the upgrade.
   - Checks for unresolved **Unknown outcome** jobs again after the build, before it stops anything, so a job interrupted during the build is caught while the portal is still online.
   - Prints live MySQL queue counts (`Current release`, `Target release`, `Portal maintenance`, `Running jobs`, `Unresolved unknown`) and prompts:
     - Each of the three questions accepts only its exact word. A wrong answer asks again; `EXIT` offers to stop (see the box at the top of [section 6](#6-recovery-if-an-upgrade-stops-mid-way)).
     - Type **`DRAINED`** to fence public traffic (`/etc/nginx/readypackets-maintenance` → HTTP `503` externally) and stop `readypackets-portal.service` and `readypackets-worker.service`.
   - Verifies clean zero-exit shutdown of both services (`ExecMainStatus=0`) and re-verifies `running_jobs = 0` and `unknown_jobs = 0` in MySQL (the third unknown-jobs check).

2. **Verified pre-upgrade encrypted backup**:
   - Runs `readypackets-backup@pre_upgrade.service` (`run-backup.js --trigger pre_upgrade --verify`).
   - Verifies the new `backup_archives` row in MySQL (`state = 'completed'`, `verification_status = 'verified'`) and checks the on-disk `.rpbk` file size.
   - Prints the exact **`Backup ID`**, **`Encrypted file`** path (`/var/lib/readypackets/storage/backups/<32hex>`), **`SHA-256`**, and **`Backup key`** path so you can copy the archive off-host from another terminal before migrations run:
     ```bash
     # Example from your workstation:
     scp user@my.readypackets.com:/var/lib/readypackets/storage/backups/<32hex> ./
     ```
     (If the file is `0600 readypackets:readypackets`, copy it as root on the server to a root-only staging path or stream over SSH with `sudo cat /var/lib/readypackets/storage/backups/<32hex>`.)
   - Compare the off-host archive's SHA-256 to the printed digest and confirm the backup and application keys are recoverable from separate off-host custody. Only then type **`BACKUP-VERIFIED`**. `--yes` skips confirmation, not the local verified backup; automation must arrange and verify off-host custody separately.

3. **Forward database migration, atomic release switch, Nginx render, and health verification**:
   - Runs `dist/ops/migrate.js` under the scoped `rp_migrator` MySQL account.
   - Updates `/opt/readypackets/previous` to the prior release and `/opt/readypackets/current` to `$TARGET_SHA` atomically.
   - Installs updated systemd unit files and re-renders `/etc/nginx/snippets/readypackets-edge.conf`, `/etc/nginx/snippets/readypackets-tls.conf`, and `/etc/nginx/sites-available/readypackets-portal.conf` from `/opt/readypackets-src/deploy/nginx/*.template`, runs `nginx -t`, and reloads Nginx while public traffic remains fenced.
   - Starts `readypackets-worker.service` and `readypackets-portal.service` and verifies `/healthz` and `/readyz` on both `127.0.0.1:5000` and the local TLS edge (`https://<domain>/readyz`).
   - Optionally inspect journals in a second terminal (`sudo journalctl -u readypackets-portal.service -u readypackets-worker.service -n 50 --no-pager`), then type **`REOPEN`** to remove `/etc/nginx/readypackets-maintenance`, re-enable the services (and `readypackets-backup.timer` if it was enabled), and clear `/etc/readypackets/upgrade-state`.

---

## 5. Post-upgrade checks

1. If you enabled **Maintenance mode** in step 3, sign back in to **Administration → Maintenance** (`/admin/maintenance`) and click **End maintenance** (requires fresh MFA) so background workers resume claiming jobs.
2. Verify `/readyz` from the server:
   ```bash
   curl --silent --show-error --fail --resolve my.readypackets.com:443:127.0.0.1 https://my.readypackets.com/readyz
   ```
3. All new Increment 03 capabilities (external OIDC sign-in, e-mail template overrides, cloud storage connections, off-site backup copies, SharePoint order sync, and event/scheduled automations) **ship disabled by default** and change nothing until an administrator configures and enables them in the console.
4. If an administrator loses access to their password or second factors on the host, see [Offline Administrator Recovery](ADMIN-RECOVERY.md).

### Did the upgrade apply?

After `REOPEN`, check which release the server runs:

```bash
readlink -f /opt/readypackets/current
sudo cat /opt/readypackets/current/release.env
```

The first command must print `/opt/readypackets/releases/<sha>` and the second `RP_RELEASE_REF=<sha>`, both with the
40-character `$TARGET_SHA` from step 4. If they still show the previous commit, the upgrade did not run to the end; use
the table below.

| What you see | What it means | What to do |
| --- | --- | --- |
| `Usage:` text, then the prompt returns (exit code 64; `echo $?` prints `64`) | No commit was passed to `deploy/upgrade.sh`, usually because `TARGET_SHA` was empty. Nothing was changed. | Set `TARGET_SHA` with `sudo git` as in step 4, check that `printf` prints 40 characters, and run the upgrader again. |
| `there are N unresolved 'unknown' job attempt(s) in job_runs; reconcile them in Administration -> Jobs (/admin/jobs) before upgrading`, followed (from increment 20) by one indented line per job type, for example `audit.chain.seal: 6`, and `(unrecognised type): N` for type names that are not only lower-case letters, digits, `_` and `.` | Background jobs were interrupted (often by a restart or reboot) and their outcome is unknown. The script stopped at this check, before it fenced anything: nothing was stopped, traffic was not fenced, and no backup or migration ran. From increment 20 the check runs before the build and again after it. If it stopped before the build, nothing was built; if it stopped after the build, the new release is built and is reused next time. | Sign in as an administrator; recording a reconciliation needs the maintenance permission (`maintenance.manage`). From increment 22, open **Jobs** and press **Awaiting reconciliation (N)**: it lists only unknown-outcome jobs with no reconciliation recorded, the same jobs this check counts. For a job that reaches another system (see the list below), check that system first. Tick the jobs, or press **Select all N awaiting reconciliation** (at most 100 per request, oldest first; run it again for the rest), then press **Record reconciliation for N selected**. The dialog groups the jobs by type and marks each type **External effect** or **Housekeeping**; when any type has an external effect, tick **I have checked the other systems for the job types listed**. Type `RECONCILED`, press **Record reconciliation**, and confirm in **Confirm it's you** with your **Password** and **6-digit code**. The result lists any job that was not recorded and gives an **Audit reference** for the Audit Centre. If the portal still runs a release before increment 22 (for example while you upgrade to increment 22), it has no bulk action: set **Job status** to **Unknown outcome**, press **Details** on each job whose **Reconciliation recorded** is empty, and use **Record reconciliation** there with the same word and confirmation. Either way this re-runs, retries and resends nothing, and the jobs cannot be retried afterwards; redo a missing effect through its own feature instead. The upgrade check itself is unchanged and cannot be bypassed. Then start Maintenance (section 3), wait for **Queue drained**, and run the same upgrade command again. |
| `queue is not cleanly drained after stopping services (running=N, unknown=M); inspect job_runs before upgrading` | Traffic is fenced and the services are stopped (`phase=draining`). Jobs were still running, or became unknown, when the worker stopped. No backup or migration ran. | Follow **Stopped at `BACKUP-VERIFIED` (the same applies to `phase=draining`)** in [section 6](#6-recovery-if-an-upgrade-stops-mid-way), then reconcile as in the row above. To prevent it, start Maintenance and wait for **Queue drained** before a `--yes` run. With `--yes` and Maintenance off, the script does not wait for running jobs, and stopping the worker during a job can create a new unknown outcome. |
| `a factory reset is open on this installation; finish or abandon it before upgrading. …` (from increment 25), sometimes preceded by `a factory reset was confirmed while the upgrade was preparing. The old release was started again and public traffic is open; no backup was taken and no migration ran.` | A factory reset is open. Without the first line, the check ran before the services stopped and nothing was changed: the portal is still running. With it, the reset was confirmed while the upgrade waited; the script started the old release again, removed the fence and the state file, and took no backup and ran no migration. Either way the portal is running. | Open **Administration → Factory reset** (`/admin/factory-reset`) and cancel a scheduled reset, or let a started one finish or abandon it there. Use `sudo bash deploy/factory-reset-release.sh` only for a started reset the portal cannot continue. Then run the same upgrade command again. There is no bypass. Details and the other factory-reset messages: [Increment 25: factory reset and the upgrade](#increment-25-factory-reset-and-the-upgrade). |
| `fatal: detected dubious ownership in repository at '/opt/readypackets-src'` | `git` ran as your own user in the root-owned clone. | Repeat the command with `sudo`, as in sections 2 and 4. Do not change the clone's owner: `deploy/upgrade.sh` refuses a clone that does not belong to root. |
| `checked-out HEAD (…) does not match target commit (…)` | The clone is at a different commit from the one you passed. Nothing was changed. | Repeat section 2, then step 4. |
| `current` points to the new commit, but the portal looks unchanged | The new release runs; an open browser tab or an installed app may still show the old page. | Reload the page (or reopen the installed app once). Increment 18 notes: see [After upgrading to increment 18](#after-upgrading-to-increment-18). |

Before you record a reconciliation, check by job type (shown in the **Job type** column):

- **Housekeeping in the portal** (`audit.*`, `security.*`, `trash.*`, and `backup.*` except `backup.remote_copy`):
  record the reconciliation. Scheduled work runs again at its next time; an export or backup started by hand can be
  started again. On increment 20 or later, an interruption of the ten housekeeping jobs listed in
  [section 3](#3-switch-on-maintenance-mode-in-the-portal-if-mfa-is-enrolled) no longer gives **Unknown outcome**, so
  a new unknown attempt of one of them means the job stopped on another error. Check **Integrity** in the audit centre
  and the worker log (`sudo journalctl -u readypackets-worker.service`) before you record it.
- **`backup.remote_copy`** (off-site backup copy): check the off-site destination. If the copy is missing, make a new
  backup copy after the upgrade.
- **Copies to SharePoint or OneDrive** (`storage.copy_*`): check the destination folder first. If the file is missing,
  copy it again from the portal after reconciling.
- **E-mail** (`jobs.mail.deliver`): check with the recipient or the mail provider. If the message did not arrive, use
  **Resend** on **Mail** (`/admin/mail`).
- **Webhooks and production stage webhooks** (`integrations.webhooks.deliver`, `integrations.production.deliver`, the
  P101–P401 targets): check the receiving system. If the delivery is missing, use **Redeliver webhook** on the webhook
  deliveries page, or **Redeliver** on the order's production tab.
- **Sign-in code e-mail** (`jobs.mail.deliver_email_code`): record the reconciliation. These are never resent; the
  user asks for a new code.

## Increment 04 and migration `0003`

The native CI job is configured to start from Increment 03 at `89c5cb8`, enroll an administrator in MFA, seed customer and order data, upgrade to Increment 04 including [Part B](../engineering/INCREMENT_04_PART_B.md), and check that `0003_increment_04` and `0004_increment_04_part_b` are each recorded once. This is not acceptance on a live host. Rehearse the reviewed release and migrations on an isolated restore before upgrading production. Migration `0003_increment_04` adds 48 tables and 10 nullable columns; `0004_increment_04_part_b` adds the order workspace schema. MySQL DDL can still be partially applied if the upgrade is interrupted.

1. **Prepare**: In the root-owned `/opt/readypackets-src` checkout, fetch and check out the exact reviewed full Increment 04 commit as in [section 2](#2-prepare-optreadypackets-src-at-the-reviewed-commit). Check that `HEAD` matches and the tracked tree is clean.
2. **Drain**: Sign in with local administrator MFA, start worker maintenance at `/admin/maintenance`, and wait for zero running jobs and zero unresolved outcomes. Reconcile unknown jobs and stop other writers before proceeding. The new customer maintenance setting is separate; it does not drain jobs.
3. **Run the same upgrader**: In `/opt/readypackets-src`, run `sudo bash deploy/upgrade.sh <reviewed-full-commit-sha>` without `--yes`. The script installs missing Ubuntu `ffmpeg` and `util-linux` packages before stopping services. At `DRAINED`, verify the displayed counts and confirm that public traffic can be fenced.
4. **Back up before migration**: Record the verified backup ID; copy its encrypted archive off-host and compare its SHA-256 against the printed digest. Ensure the backup key is in separate off-host custody and that the application keys needed for recovery are available separately. Only then type `BACKUP-VERIFIED`.
5. **Migrate and reopen**: Let the script apply both pending migrations, switch releases, refresh Nginx and check loopback and HTTPS edge health/readiness while traffic remains fenced. Do not run the migration files separately. Confirm `REOPEN` only after those checks pass. Sign in with MFA, use **End maintenance** to resume worker claims, and confirm edge readiness, a representative customer order, and normal queue processing.

If migration starts and anything fails, keep writers stopped and ingress fenced. Reconcile the Drizzle journal and actual schema with the reviewed migration; either complete the forward fix under DBA review or restore the verified pre-upgrade backup into clean isolated targets and validate the prior release there. Do not delete the journal entry, drop new columns to undo the upgrade, or just swap the `current` symlink back. If traffic has already reopened, account for writes made after the backup before using any restored database as production.

### What to switch on first

- **Baseline**: Verify local administrator MFA, the recovery procedure, the audit trail, and `/admin/storage/copies`. The read-only Copy log needs no switch. New optional features are off by default; Increment 03 settings already in use are not reset.
- **Protection**: Review events in Detect mode before enforcing rules. There are no country blocks by default and no MMDB is bundled. If needed, configure a local read-only MMDB and confirm address/country behavior and administrator recovery before enabling restrictions. See [Media and country database setup](MEDIA_AND_GEOIP.md).
- **Customer features**: Enable and exercise one feature at a time with synthetic data in staging. Start with Knowledge or workflow configuration. FFmpeg being installed does not enable recording or conversion; test a conversion and confirm that the original is retained before enabling this for customers.
- **Order file sync**: Review existing order-file assignments. For new copies, a slot folder overrides the workflow folder, and the default is `customers/{customer_ref}/orders/{order_ref}/{phase}`. Test a synthetic file end to end and compare the path in the order’s File sync tab and the Copy log. An optional path in a workflow does not turn on a storage destination or move a previously copied file.
- **External services**: Confirm consent behavior before enabling analytics, and use a test receiver for API/webhooks. Leave `payments.config.provider` at `none` until you have verified the hosted redirect, signed callback, provider read-back and invoice result in the provider's test environment.

## Increment 05 and migration `0005`

Migration `0005_increment_05` is additive. It adds eight tables: one workflow import ledger, three for cart upsell offers and activity, and four for promotion batches, codes, redemptions, and check attempts. It adds nine columns and their supporting indexes: six promotion fields on `carts`, two on `orders`, and nullable source context on `policy_acceptances`. The order promotion discount defaults to zero; the other new columns on existing tables are nullable. Imported workflows are drafts stored in the existing workflow tables. The upgrade does not rewrite previous acceptance evidence.

- **Native upgrade**: Use the reviewed Increment 05 commit and follow sections 2–5. Rehearse on an isolated restore first. Keep writers stopped and public traffic fenced while the verified `pre_upgrade` backup is copied and checked off-host, then let the upgrader apply all pending journal entries in order. If upgrading from Increment 04 Part B, only `0005` should be pending. Never run its SQL separately or mark it applied by hand.
- **Docker Compose**: The image ships the same SQL and journal, but its wrapper has no automatic backup or rollback. Before updating an existing stack, stop writes, take a consistent database and storage backup, and confirm that the required secret volumes can be restored from separate custody. Follow the [Compose upgrade and backup notes](../../deploy/docker/README.md) rather than running the native upgrader.
- **Refresh the proxy**: Workflow import needs the reviewed proxy config for its two exact POST endpoints, `/api/trpc/orders.admin.workflows.transfer.preview` and `/api/trpc/orders.admin.workflows.transfer.applyImport`. Their body limit is 4,456,448 bytes (4 MiB plus 256 KiB for JSON overhead). Do not raise the general 256 KiB limit. The native upgrader renders the new Nginx templates, runs `nginx -t` and reloads Nginx before reopening traffic; the native upgrade smoke job checks those routes after promotion. The Compose wrapper stops and restarts Caddy with the checked-out `Caddyfile`. If you manage a proxy separately, install the equivalent rules, validate the configuration, and reload or recreate the proxy while ingress is still fenced, before enabling workflow import.
- **After upgrade**: Confirm readiness, local administrator MFA, and a pre-existing customer and order. Check that the policy acceptance log still shows representative existing evidence. Cart upsell and promotions remain off until enabled; verify optional changes with synthetic data before exposing them to customers.
- **If migration fails**: MySQL may have applied only some statements. Keep writers stopped and ingress fenced. Follow [section 6](#6-recovery-if-an-upgrade-stops-mid-way): reconcile the journal and schema, then complete a reviewed forward fix or restore the verified backup to isolated clean targets. Do not drop new columns, delete journal entries, or switch binaries as a substitute for database recovery.

## Increment 06 and migration `0006`

`0006_increment_06` adds 17 tables for receipts, order tasks, policy notices and enforcement, protection, reporting and security incidents. It adds 13 columns and widens `promo_batches.discount_type` to allow `set_total`, with no drops. Older binaries might not understand new promotion values after the updated portal starts writing them. The native installer, upgrader and container image require the SQL and journal entry and apply pending migrations in order. If coming directly from Increment 05, only `0006` should be pending. Rehearse against an isolated restore of the reviewed release first.

- **Native upgrade**: Follow sections 2–5 without `--yes`. Keep writers stopped and ingress fenced. Before migration, copy the verified encrypted `pre_upgrade` archive off-host, verify its printed SHA-256 digest, and confirm that backup and application keys are recoverable from separate custody. Only then type `BACKUP-VERIFIED`. If migration is interrupted, follow [section 6](#6-recovery-if-an-upgrade-stops-mid-way); do not manually mark SQL applied or use a symlink rollback in place of database recovery.
- **Docker Compose**: Follow the [Compose backup and upgrade instructions](../../deploy/docker/README.md). Stop writers, back up consistent database and storage data, and verify separate secret custody before changing the image. The wrapper does not take the native verified backup. Initial install and restart CI check the new migration hash exactly once; neither substitutes for a cross-version restore rehearsal.
- **PWA edge and verification**: Reload the reviewed proxy configuration while still fenced. `/sw.js` and `/manifest.webmanifest` must keep upstream `no-cache` or `no-store`, never immutable or a long `max-age`. Check that `/sw.js` returns `Service-Worker-Allowed: /`, and that `/offline.html` loads without signing in. On a staging browser, verify install, offline navigation, sign-out cache clearing and the prompted reload. The service worker must not substitute cached data for requests to protected APIs or downloads.
- **Recordings**: The multipart POST `/api/files/upload/<order-ULID>` allows a 256 MiB request across the bundled proxies without raising the 256 KiB general limit. The browser mic targets 48 kbps; the administrator must configure an adequate file limit for long recordings. Original Apple-compatible uploads are still subject to the effective upload cap (at most 100 MiB per original); large uncompressed audio may need splitting or compression. The 256 kbps setting governs the converted output, not the uploaded original. Two hours at that rate is about 220 MiB before container overhead; the conversion uses a separate internal ceiling.
- **Document editor**: POST `/api/files/orders/<order-ULID>/<file-ULID>/document` has a 10 MiB + 16 KiB body envelope in the bundled proxies. The app still enforces the configured policy, authentication and DOCX validation. Do not turn this into a blanket allowance for other API routes.
- **PDF previews**: `pdfjs-dist` runs in the browser and requires Node.js 22.13.0 or later to install. `@napi-rs/canvas` is a development-only dependency for test rendering. `pnpm-workspace.yaml` ignores PDF.js's optional native canvas dependency, and native and Docker release packaging prune development dependencies, so the production runtime does not ship the native canvas binary.
- **Emergency access**: Keep the [break-glass runbook](BREAK_GLASS.md) available off-host and verify operator access before enabling ban or policy enforcement. These are narrow overrides for different controls, not alternatives to local administrator MFA.

## Increment 07 and migration `0007`

<!-- platform maintainer with HTTP security maintainer. Counts from the lead at f4fa798; lead QA 2026-11-25. A reverse proxy with TLS on a VPS and the Docker image build were not verifiable in the QA environment. -->

`0007_increment_07` is additive: new tables, nullable columns or columns with defaults, new indexes and enum widening. It drops and renames nothing. Seeding and backfill run in code at start-up and are idempotent; the migration contains no data SQL. It has 16 new tables, 40 new columns on 11 existing tables and one widened enum (`payment_webhook_events.status`) in 96 statements, with no `DROP`. Reported by the lead at `f4fa798`: it applied cleanly on a copy of an increment 06 database (189 → 205 tables, 8 migrations), and existing orders got `payment_state = not_required` and `attention = none`. The schema is frozen for increment 07; any further change would need `0008`.

- **New tables:** `order_stage_progress`, `order_status_catalog`, `order_questions`, `order_question_answers`, `order_admin_tasks`, `order_stage_runs`, `order_completion_jobs`, `operational_alerts`, `file_playback_grants`, `file_archives`, `file_archive_tickets`, `storage_managed_order_roots`, `storage_managed_file_copies`, `payment_webhook_rejections`, `sso_saml_certificates` and `sso_role_mappings`.
- **New columns:** `orders` (7: progress, completion, attention and payment state), `sso_configuration` (8, SAML), `integration_webhook_deliveries` (7), `integration_production_dispatches` (6), `sso_auth_requests` (3), `file_access_log` (2), `storage_connections` (2), `payment_webhook_events` (2), and one each on `order_files` (`stage_key`), `integration_webhook_subscriptions` (`signing_enabled`) and `automations` (`sort_order`).

Existing orders keep their pinned workflow version. The start-up job `orders.increment07.startup` runs once at every boot and then every 10 minutes. When no published version or draft has phases, it gives the default workflow one draft with phases derived from its statuses, for you to review and publish. It publishes nothing and re-pins no order. It also recalculates the stored progress of orders on phases (format 3) versions. In the lead's QA, the boot run finished about 200 ms after the server started listening.

- **Native upgrade.** Follow sections 2–5 without `--yes`, with the same backup, fence and `BACKUP-VERIFIED` steps as for increment 06.
  - Release validation requires the SQL file and journal entry `0007_increment_07`.
  - Install and upgrade compare its SHA-256 with exactly one migration journal row. Never run the SQL by hand or mark it applied.
  - The seeded native baseline used in CI (`f251a10`) checks that an existing order keeps its workflow pin after the upgrade.
  - If the migration is interrupted, follow [section 6](#6-recovery-if-an-upgrade-stops-mid-way).
- **Docker Compose.** The image build requires the same SQL and journal entry, and the Compose smoke test checks the hash against exactly one journal row. Follow the [Compose backup and upgrade instructions](../../deploy/docker/README.md); the wrapper does not take the native verified backup.
- **Refresh the proxy while ingress is still fenced.** The bundled Nginx and Caddy configurations contain the rules below. If you manage your own proxy, install the equivalent rules, validate them and reload before reopening.
  - **SAML** (only the canonical host over HTTPS; requests over HTTP or on alias hosts are rejected, not redirected):
    - `GET /api/identity/saml/metadata`
    - `GET /api/identity/saml/start`
    - `POST /api/identity/saml/acs`. The match is exact and POST only. The body is a flat URL-encoded form of at most 256 KiB, with no decompression and no caching.
    - Sensitive request data never goes into proxy or application request logs. This covers the assertion and form body, request headers including cookies, and callback query material such as the start ticket or completion attempt. Application logs record only a fixed route label, the method, the status and the correlation id.
  - **Audio playback** (`GET` / `HEAD /api/files/playback/:grantPublicId`):
    - `Range` and `If-Range` are forwarded to the portal unchanged;
    - the proxy must not buffer or build its own 206 answer.
    - The POST that creates playback grants keeps the existing Origin and CSRF checks.
    - **ZIP download** (`POST /api/files/archives/download`) is a native form POST. Because the portal sends `Referrer-Policy: no-referrer`, browsers send `Origin: null` on it. The portal accepts that value only for this exact form, and only with `Sec-Fetch-Site: same-origin`, `Sec-Fetch-Mode: navigate` and `Sec-Fetch-Dest` of `document` or `empty`. The session, the form CSRF token and a single-use, account-bound ticket are still required. Do not strip or rewrite the `Origin` or `Sec-Fetch-*` headers.
  - **Stripe webhook** (`POST /api/payments/webhooks/stripe`, canonical host):
    - it skips only the built-in country allow-list;
    - the IP deny list, rate limits, the 256 KiB cap and signature (HMAC) verification all stay.
- **After the upgrade:**
  - confirm readiness, local administrator MFA, and that a pre-existing order still shows its status and now shows a progress bar;
  - **Stripe:** check `/admin/payments/setup` (webhook URL, events, egress switch, self-test) before relying on Stripe completion;
  - **SAML:** keep at least one local administrator with MFA before switching it on. An upgraded existing SSO configuration starts in `portal` MFA mode; `claim` is recommended for new setups, and `entra` needs the typed words `ENTRA MANAGES MFA`. Switching protocol disables SSO until you enable it again;
  - **Off until configured:** SAML, file sync targets, receipts to Microsoft 365, the P101 / P201 auto-queue (per workflow), production pipeline payload signing (generate a secret first) and attention reminders. Phase actions are empty until you configure them. New webhook subscriptions are signed by default and start paused. Test each with synthetic data before using it with customers.
  - **Not tested against real services** in the lead's QA: a real Stripe account, an Entra tenant, a SharePoint site, the production P101 / P201 receiver, SMTP, the Docker image build, and a reverse proxy with TLS on a VPS.

---

## Fix packs 07.1 and 07.2 (no migration)

07.1 and 07.2 add no migration, and sections 2–5 are unchanged. After upgrading to 07.2:

- **Reload open tabs.** Browser tabs that were open show "ReadyPackets was updated on the server". Choose **Reload**.
- **Stripe.**
  - Open `/admin/payments/setup` and read the banner. If it says **NOT ACTIVE**, finish the missing step it names.
  - Run **Verify Checkout session creation** once for the current key. If Stripe was already active, checkout stays active without it, and the page shows it as a recommended check. New activations and mode changes require it to pass.
  - Step-by-step: [Getting card checkout active](../guides/ADMIN_GUIDE.md#getting-card-checkout-active-increment-072).
  - If a signing secret was ever exposed (for example in a screenshot), roll it in Stripe and paste the new `whsec_…` into **Primary**. Then run **Send self-test webhook**.
- **Branding.**
  - **Legal name.** If you never set a legal company name, invoices and receipts now say "Ready Packets Consulting LLC". Invoices that carried the old default "ReadyPackets" show the new name.
  - **Logo.** If you never chose a logo, the PDFs use the ReadyPackets header mark.
  - **Your own values.** Check **Invoices → Company profile**. Values you set yourself are kept.
  - **Receipts issued before the upgrade** keep their original PDF.
- **Default workflow.** Nothing changes by itself. To use another published workflow for new orders, choose **Set as default** in **Workflows**.

## Increment 28.7: workflow archiving and permanent delete

Increment 28.7 adds one additive migration, `0026_increment_28_7_workflow_archive`: a nullable `archived_at` column and index `order_workflows_archived_idx` on `order_workflows`. All existing workflows start with `archived_at = NULL` (active). Existing orders, workflow versions, and workflow export/import formats are unchanged.

## Increment 25: factory reset and the upgrade

Increment 25 adds one additive migration, `0023_increment_25_factory_reset`: a new table `factory_reset_runs` and its
index. It changes no existing table. After the upgrade, 24 migrations are applied (`0000` to `0023`).

<!-- Facts from deploy/upgrade.sh (factory_reset_gate, restore_old_release_after_refusal), deploy/factory-reset-release.sh, deploy/docker/rp-docker.sh, scripts/ops/lib/factoryResetRelease.ts, server/modules/factoryReset/{manifest,runner}.ts and server/modules/backup/index.ts (deleteLocalArchives) on feat/increment-25-factory-reset at fec7549f. Contract: docs/engineering/INCREMENT_25_CONTRACT.md (L-25x, N-25w). -->

From increment 25, `deploy/upgrade.sh` refuses to upgrade while a factory reset is open. There is no bypass:
`--yes` does not skip it, and no flag, setting or file turns it off. Finish, cancel or abandon the reset first.

Do not start an upgrade while a factory reset is scheduled: cancel it, or let it finish, first. The upgrade refuses in
that case anyway (see below).

### What the check looks at

The check reads the `factory_reset_runs` table. A reset is open when it holds the active slot and has started, or is
scheduled with a start deadline that has not passed. A scheduled reset whose deadline has passed does not hold the
upgrade. Before increment 25 the table does not exist, and the check passes.

The check runs three times:

1. before the new release is built, while the portal is running;
2. after the build, while the portal is still running;
3. after the portal and the worker are stopped and the queue is drained, and before the pre-upgrade backup. A reset
   can still be confirmed in the portal while the `DRAINED` question waits.

### Refusal messages and the state they leave

Every message starts with `ReadyPackets:`, and the script exits 1.

| Message | Where | State of the server afterwards | Steps back |
| --- | --- | --- | --- |
| `a factory reset is open on this installation; finish or abandon it before upgrading. See it in Administration -> Factory reset (/admin/factory-reset). A started reset that cannot be continued from the portal can be released on this server only, from an interactive root terminal: sudo bash deploy/factory-reset-release.sh (see docs/operations/UPGRADE.md)` | check 1 or 2 | The portal, the worker and the backup timer keep running. Traffic is not fenced and there is no state file. After check 2 the new release stays built on disk and is reused next time. | Deal with the reset (below), then run the same `sudo bash deploy/upgrade.sh "$TARGET_SHA"` again. |
| The line `a factory reset was confirmed while the upgrade was preparing. The old release was started again and public traffic is open; no backup was taken and no migration ran.`, then the message above | check 3 | The script has started the old release again: worker and portal started, local health and readiness checked, both units enabled, the backup timer enabled again if it was enabled before, and `/etc/nginx/readypackets-maintenance` and `/etc/readypackets/upgrade-state` removed. No backup was taken and no migration ran. Maintenance in the portal stays as you set it. | Deal with the reset (below), then run the same upgrade command again. |
| `could not check for the factory_reset_runs table; the upgrade stops because an open factory reset cannot be ruled out` | any check | At check 1 or 2: everything keeps running, as in the first row. At check 3: traffic stays fenced and the services and the timer stay stopped and disabled (`phase=draining`); the script also prints `Upgrade interrupted (draining)`. | Check that the database is up and reachable (`sudo journalctl -u mysql -n 50 --no-pager`). At check 1 or 2, run the upgrade again. At check 3, first follow **Stopped at `BACKUP-VERIFIED` (the same applies to `phase=draining`)** in [section 6](#6-recovery-if-an-upgrade-stops-mid-way). |
| `unexpected answer while checking for the factory_reset_runs table` | any check | As the row above. | As the row above. |
| `could not read factory_reset_runs; the upgrade stops because an open factory reset cannot be ruled out` | any check | As the row above. | As the row above. |
| `unexpected answer while reading factory_reset_runs` | any check | As the row above. | As the row above. |

If starting the old release again fails at check 3 (for example `local health/readiness or worker active check
failed`), the run stays fenced at `phase=draining` and prints `Upgrade interrupted (draining)`. Some services may be
running but are not enabled. Follow **Stopped at `BACKUP-VERIFIED` (the same applies to `phase=draining`)** in
[section 6](#6-recovery-if-an-upgrade-stops-mid-way): its steps are the same ones the script tried.

### Docker installs: no check, check by hand

The check above is in the native `deploy/upgrade.sh` only. The Docker update command (`rp-docker.sh up`) does not
check for an open factory reset, and it does not check for attempts left 'unknown', drain the queue or take a backup
either. Before updating a Docker install, check by hand:

1. Administration -> Factory reset (/admin/factory-reset): no reset is scheduled or started. If one is, deal with it
   first (below).
2. /admin/jobs: no attempt is left 'unknown'; reconcile any that are.
3. Maintenance is on and the queue shows 'Queue drained', and a backup is taken (see the
   [Docker README](../../deploy/docker/README.md#upgrading-an-existing-stack)).

### Dealing with the open reset

- **Scheduled, not started:** cancel it in **Administration → Factory reset** (`/admin/factory-reset`), or let its
  start deadline pass. If an upgrade changed the factory-reset manifest while a reset was scheduled and **Start**
  refuses with `MANIFEST_CHANGED`, cancel that scheduled reset from **Administration → Factory reset** (allowed even
  after the 10-minute cancel window has ended) and then start again with a new preview.
- **Started:** let it finish, or abandon it from the same page.
- **Started, and the portal cannot continue it:** release it from an interactive root terminal on this server only:
  - native: `sudo bash deploy/factory-reset-release.sh`
  - Docker: `sudo bash deploy/docker/rp-docker.sh factory-reset-release` (the database container must be running)

  The tool shows the open reset and asks you to retype the portal host and the word `ABANDON`. The reset is marked
  abandoned, its partial report is kept, and administrators are told by e-mail. The tool does not turn maintenance
  off, and it deletes, restores and starts nothing. A scheduled reset cannot be released this way; cancel it in the
  portal. The tool refuses piped input or redirected output. The Docker command takes no deploy lock: run it from one
  terminal only, and do not run another `rp-docker.sh` command at the same time.

### What "delete local backup archives" removes

The reset option **Delete local backup archives** deletes the archive files of every backup the portal lists on this
server, for every trigger, including pre-upgrade backups. Their rows stay in the backup list, marked purged, with no
file. The option is refused while any backup legal hold is in force.

Kept: the backup list rows, backup history, legal holds, restore-drill and verification records, and the records of
off-server copies. Never touched: off-server copies and copies you made outside the portal; they may still hold the
erased customers and orders, and you deal with them separately. Restore-drill scratch databases are dropped when each
drill ends, not by the reset. The upgrade refusal itself takes no backup and deletes none.

## Increment 26: migration `0022`

<!-- Facts from migrations/0022_increment_26.sql, shared/workflowStages.ts, shared/orderStageFileSync.ts, server/modules/orders/questions.ts and workflowTransfer.ts, and docs/engineering/INCREMENT_26_CONTRACT.md (r2.5) on feat/increment-26-workflow-cleanup at ea765c73. Final head and verification: see STATUS.md (increment 26). -->

Increment 26 adds one additive migration, `0022_increment_26`, to the `order_questions` table:

- a new column `template_key` (up to 48 characters, empty for questions a team member asks);
- `asked_by_user_id` may now be empty (questions added by a workflow have no team member as their author);
- a new unique index `order_questions_template_uq` on order, workflow version, phase and `template_key`, so a
  workflow question is added to an order only once.

After the upgrade, 23 migrations are applied (`0000` to `0022`).

- **Downgrade:** an older release ignores `template_key` and already reads questions with no author. Questions that
  a workflow added stay on their orders and show without a "Workflow" label.

What changes for administrators after the upgrade:

- **Existing workflows and orders.** Nothing changes by itself. Stored workflows parse and save unchanged, and their
  exports keep the same format version. Orders keep the workflow version they started on.
- **Phase questions** reach only orders that started on a workflow version published with them, and only when a
  phase becomes current (or is reopened). Orders started before the upgrade never receive them.
- **Workflow files.** A workflow that uses phase questions or turns a phase folder switch off exports as format
  version 6. An installation from before this release refuses that file (`PACKAGE_FORMAT_UNSUPPORTED`); upgrade it
  first or remove those settings before exporting.

## Increment 24: migration `0021`

<!-- Facts from migrations/0021_increment_24.sql and docs/engineering/INCREMENT_24_CONTRACT.md (r3.1 with "Deviations and clarifications") on feat/increment-24-portable-selection-config. Final head and verification: see STATUS.md (increment 24). -->

Increment 24 adds one additive migration, `0021_increment_24`. It appends the value `records` to
`portable_exports.selection` and changes nothing else. After the upgrade, 22 migrations are applied (`0000` to
`0021`).

- **Downgrade:** an older release cannot read an export row with selection `records`, and narrowing the value list
  fails while such a row exists. Before a downgrade, delete those exports or let them expire (exports expire after
  24 hours).

What changes for administrators after the upgrade:

- **Configuration files made before this release.** A version 1 file signed with its passphrase and holding no
  secrets still imports. A version 1 file with only a checksum, or with secrets, is refused: export again from an
  upgraded portal. New exports are always encrypted (version 2) and never carry secrets.
- **Settings with their own page** (the SMTP, Microsoft Graph and Stripe connections with their secrets and
  switches, the off-site backup policy, the two Files settings and the two attention-alert settings) can no longer be
  changed through the generic settings editor, the **Features** page or the API; use their own pages.
- **Workflow export** now asks for a fresh identity check and is refused while jobs drain for maintenance.
- **Portable exports** need `customers.read_all` and `orders.read_all` besides `portable.export`. The built-in
  administrator role has them.
- `/admin/settings/transfer` now opens the **Configuration** tab of **Portable transfer**.

## Increment 23: migration `0020`

<!-- Facts from feat/increment-23-mfa-self-choice (migrations/0020_increment_23.sql, server/modules/identity/mfaMethod.ts, settings.ts, server/modules/assurance/factors.ts, methodChange.ts, server/modules/siem/catalogue.ts, client/src/features/platform/pages/SignInVerificationPage.tsx) and docs/engineering/INCREMENT_23_CONTRACT.md. Final head and verification: see STATUS.md (increment 23). -->

**Nothing changes for anyone until an administrator opts in** on **Settings** → **Sign-in verification**. After the
upgrade every account signs in exactly as before.

**Unknown jobs at this upgrade are still reconciled one by one.** The unknown-jobs check runs on the release being
replaced, which on an installation still on increment 21 or earlier has no bulk action. If it refuses, record the
reconciliations on **Job details** one at a time on the old release, then run the upgrade again. The bulk action of increment 22 is usable from the upgrade after this one.

Increment 23 lets customers choose their sign-in verification method at first sign-in and change it later on their
**Security** page. After this upgrade, 21 migrations are applied (`0000` to `0020`).

- **Migration `0020_increment_23` is additive.** It adds nullable columns with no default to `users`, `user_sessions`
  and `assurance_accounts`, a check that the two new session columns are set together, and the value
  `method_change` to the e-mail code purpose. It changes no existing row and writes no settings, so every account and
  session behaves as before. `deploy/upgrade.sh` applies it as usual; never run the SQL by hand.
- **No manual step.** Upgrade with sections 2–5 as usual, including the backup, fence and `BACKUP-VERIFIED` gates.
- **What stays the same after the upgrade:** **Default for new customers** keeps its saved value (or the
  authenticator app if never saved), **Customers can change their own method** is off, and every account keeps its
  method, app, passkeys and recovery codes.
- **To turn the new options on** (after the upgrade, as an administrator with an authenticator app or passkey):
  1. Open **Settings** → **Sign-in verification** (`/admin/settings/sign-in-verification`).
  2. Under **Methods customers may choose**, tick the methods to offer. **Authenticator app (QR code)** is always on.
  3. For new customers to choose, set **Default for new customers** to **Let the customer choose at first sign-in**.
     Only accounts created afterwards are asked; existing accounts never are.
  4. For customers to change their own method, turn on **Customers can change their own method**.
  5. Press **Save settings** and confirm it's you. Read any warning the page shows, for example that outgoing mail is
     not ready.
  6. If e-mail codes are offered, send yourself a synthetic test message first; see
     [Sign-in verification](../guides/ADMIN_GUIDE.md#default-for-new-customers-and-customer-self-service).
- **After upgrading, click these on your own server** if you offer e-mail codes (they were not tested with real mail
  delivery):
  1. Create a synthetic test customer, choose **E-mail code** at first sign-in, and check that the code and the
     "Two-step verification is set up" e-mail arrive.
  2. With **Customers can change their own method** on, switch that customer once to the authenticator app and once
     back to an e-mail method, and check that "You changed how you verify your ReadyPackets sign-in" arrives each
     time.
  3. If you forward audit events to a SIEM, check that the new `auth.mfa_method.*` events arrive there.
- **Security mail.** Two new built-in messages are sent whatever the notification preferences: "Two-step verification
  is set up for your ReadyPackets account" (first choice) and "You changed how you verify your ReadyPackets sign-in"
  (self-service change). Neither carries a code or a sign-in link.
- **SIEM.** New audit events: `auth.mfa_method.choice_started`, `auth.mfa_method.choice_reset`,
  `auth.mfa_method.chosen`, `auth.mfa_method.choice_denied`, `auth.mfa_method.self_change_started`,
  `auth.mfa_method.self_changed`, `auth.mfa_method.self_change_denied`, `auth.mfa_method.self_change_cancelled`,
  `admin.settings.mfa_customer_methods_changed` and `admin.settings.mfa_self_change_changed`. If a SIEM rule lists
  event names, add them.
- **Don't run old and new server processes side by side.** An earlier server ignores the new columns.
- **Rollback** (not tested). Before rolling back, set **Default for new customers** back to a fixed method and turn
  **Customers can change their own method** off, then save: the earlier version does not know the
  **Let the customer choose at first sign-in** value. Customers still waiting to choose are stored with the
  authenticator app, so the earlier version asks them to set one up. Methods already chosen or changed stay as they
  are. Don't drop the new columns by hand.

### Known limits (increment 23)

- E-mail codes stay weaker than an authenticator app; self-service lets a customer choose the weaker option, and the
  pages say so.
- A customer account that has ever been set to an e-mail method can never be made an administrator.
- An account whose method is **E-mail code** cannot sign in while outgoing mail is down. A customer who is still
  choosing sees e-mail as not available and can pick the app.
- **Last changed** on the Credentials tab starts empty for every account; earlier changes are only in the audit log.
- The 24-hour waiting period and the three-changes limit slow down someone who has taken over a mailbox; they do not
  stop someone who also holds a signed-in session past the waiting period.
- There is no customer e-mail address change today, so an address change does not start the waiting period yet.

## Increment 22: no migration

<!-- Facts from feat/increment-22-bulk-reconcile at 29f203dc (server/modules/jobs/admin.ts, router.ts, queue.ts, API.md, server/modules/siem/catalogue.ts, client/src/features/jobs/**, package.json) and docs/engineering/INCREMENT_22_CONTRACT.md. -->

**Upgrading TO increment 22: the first upgrade still uses the one-by-one path.** The unknown-jobs check runs while the
old release is still live, and the old release has no bulk action. If the refusal appears, record the reconciliations
one by one on **Job details**, as before; the bulk action is available from the first upgrade after this one.

Increment 22 adds a bulk action for jobs whose outcome is unknown, so a blocked upgrade can be cleared without opening
each job. It has **no database migration and no schema change**: 20 migrations stay applied (`0000` to `0019`).

- **The upgrade check is unchanged.** `deploy/upgrade.sh` still refuses while any job is **Unknown outcome** with no
  reconciliation recorded, with the same message and per-type lines ([troubleshooting table](#did-the-upgrade-apply)).
  There is no bypass, and `--yes` does not skip it.
- **Bulk action on Jobs** (`/admin/jobs`), for administrators with the maintenance permission (`maintenance.manage`):
  1. Press **Awaiting reconciliation (N)**. The list shows only unknown-outcome jobs with no reconciliation recorded,
     the same jobs the upgrade check counts. The **Status** cell shows **Awaiting reconciliation** for these jobs and
     **Recorded** with the time for jobs already reconciled. On **Maintenance**, **Review N jobs awaiting
     reconciliation** opens the same list.
  2. Tick jobs, or press **Select all N awaiting reconciliation**. One request takes at most **100** jobs, oldest
     first; run the action again for the rest.
  3. Press **Record reconciliation for N selected**. The dialog groups the jobs by type and marks each type
     **External effect** or **Housekeeping** (the ten database-only housekeeping types of increment 20). For an
     external-effect type, check the other system first, then tick **I have checked the other systems for the job
     types listed**; the server refuses the request without it.
  4. Type `RECONCILED`, press **Record reconciliation** and confirm in **Confirm it's you** (step-up, valid for
     10 minutes).
  5. The result shows how many jobs were recorded, lists any job that was skipped or not confirmed, and gives an
     **Audit reference** with **Copy audit reference** and **View audit entries for this batch**.
- **What it does and does not do.** Each job goes through the same rule as the single **Record reconciliation** on
  **Job details**, in its own transaction, and gets the same audit event. Nothing is re-run, retried, re-queued or
  resent, and a reconciled job cannot be retried afterwards. A job that is no longer unknown, or is already
  reconciled, is skipped and left as it is. Do not set `reconciled_at` in SQL: that skips the audit trail.
- **Audit and SIEM.** Each reconciled job writes `job.unknown.acknowledged` (as before, now with `batch_id` and
  `job_type` when written by a batch), and each request writes one `job.unknown.batch_reconciled` summary with
  outcome counts. Both are INFO in category `job`. `batch_id` stays in the Audit Centre and is not forwarded. Find a
  batch in the Audit Centre with **Find by ID** and the audit reference (its `request_id`); a CEF destination carries
  no `request_id`, so find it there by its trace id (`cs2`).
- **Database driver.** The `mysql2` driver is held at exactly `3.25.0` (fix for advisory GHSA-f763-mv98-7rv9).
  Nothing to do on upgrade.

### Known limits (increment 22)

- At most 100 jobs per request; larger backlogs need several runs of the action.
- If the summary entry cannot be written, the jobs already processed stay recorded with their own audit events and the
  page says so; run the action again for any job still marked **Awaiting reconciliation**.
- Whether the effect of an external-effect job reached the other system is not checked by the portal; the tick box
  records that you checked it.

## Increment 21: migrations `0017`, `0018` and `0019`

<!-- Facts from feat/increment-21-policies-order-flow (migrations/0017-0019, server/modules/orders/*, files/*, compliance/*, opsAlerts/schema.ts, platform/settings.ts, shared/customerNav.ts) and docs/engineering/INCREMENT_21_CONTRACT.md. -->

**Orders already in progress: read this first.** From increment 21 a customer can no longer move an order out of a phase
that your team reviews until the team has accepted the submission. Before, a customer could sometimes move such an order
on with a status action. This also applies to orders that started on older workflow versions. The customer can still
cancel where the workflow allows it, and staff and administrators are not affected. Before you tell customers about the
upgrade, look in the order queue for orders waiting on your review.

Increment 21 adds three migrations, so 20 migrations are applied after the upgrade (`0000` to `0019`). All three are
additive or widen an existing rule:

- `0017`: two new tables (`order_file_customer_versions` for the version of a file the customer sees, and
  `policy_accepted_copies` for stamped copies of accepted policies) and three new columns (`orders.customer_started_at`,
  `order_workflow_drafts.restored_from_version_id`, both empty to start with, and
  `policy_documents.stamp_accepted_copy`, off by default).
- `0018`: adds `compliance` to the list of operational alert sources. Existing alerts are unchanged.
- `0019`: adds a copy number and the acceptance method to stamped copies, so a later typed signature keeps the earlier
  copy as history. The table is new in this increment and still empty at upgrade.

Sections 2–5 are unchanged. After the upgrade:

- **Order buttons.** Each customer order now has one main button: **Start order**, **Continue order**, **Open order** or
  **View order**. "Finish order" is no longer shown to customers. Older orders that the customer had already worked on
  show **Continue order**.
- **Button text for a single way forward.** When a customer has only one way to move forward out of a phase, the portal
  now uses its own wording ("Continue to the next phase" or "Submit phase N"), also on orders that use older workflow
  versions. The labels you typed are not changed and staff still see them. If you have a status change labelled like
  "Finish order" or "Start phase", the workflow editor now warns you (it does not block publishing).
- **New workflow options.** In the phase editor, **Phase completes** can be "When the customer submits", with
  **Acceptance** "A team member accepts it" or "Accepted automatically when submitted", and **After the customer
  submits** "Don't lock the phase" or "Lock the phase". **Request changes** reopens an unlocked phase for the customer;
  a locked phase waits for an administrator to reopen it, and the order shows **Administrator reopen needed**. Older
  workflow versions keep their behaviour; only orders that start on a version you publish with the new option use it. See [When a phase
  completes](../guides/ADMIN_GUIDE.md#when-a-phase-completes).
- **Restore a workflow version.** On a workflow's **Versions** page, **Restore this version** makes a draft from an
  older version. The dialog says: "This creates a new draft copied from version N. Nothing changes until you publish.
  Publishing creates a new version used by new orders only; orders already started keep the version they started on."
  Publishing asks you to confirm your identity again.
- **File versions.** When staff upload a new version of a customer-visible file, they can choose which version the
  customer sees. A staff-only upload keeps the version the customer had, and an edit keeps the visibility of the
  version it was edited from; replacing a staff-only file offers no choice. An upload never takes away the version a
  customer currently sees.
- **Policies.**
  - **Business time zone.** Before customers accept stamped policies, set it in **Platform → Settings** (`/admin/settings`), section **General**, row **Business time zone** → **Edit**, pick the zone in **Edit Business time zone** and **Save** (you are asked to confirm your identity again) (for
    example America/New_York). Until you do, stamps show UTC. Copies keep the zone they were stamped with.
  - **Company legal name.** Stamped copies use **Platform → Settings**, section **Compliance**, row **Company legal
    name** (**Edit**, then **Save**). Check that it reads "Ready Packets Consulting LLC".
  - **Stamped copies.** Turn on "Save a stamped accepted copy for each customer" on a policy to give each new acceptance
    a copy with the signature block. The policy selected for the order agreement gate always gets copies. Only
    acceptances made after the upgrade have copies.
  - **Add policies from files.** The Policy Centre takes up to 50 `.docx`, `.md`, `.pdf` or `.txt` files at once and
    adds each as a draft. Nothing is published by itself. Unpack an archive first; zip files are not accepted.
  - **Terms of Use.** `/terms` shows the published Policy Centre document with the slug `terms-of-use`. Until you
    publish one, it shows the built-in text.
  - **Publishing** a policy version asks you to confirm your identity again.
- **Customer menu.** **Platform → Settings**, tab **Sign-in page** (`/admin/settings/presentation`), section **Customer
  menu**: turn items off, then **Save customer menu**. It is also reached from **Settings**, section **Sign-in
  presentation**, row **Customer menu**, **Open Sign-in page**. Hiding is only cosmetic: the pages still work by link.
  **My orders**, **Settings** and **Security** show "Always shown" and cannot be hidden.
- **SIEM.** New audit events include `order.customer_started`, `file.customer_version.changed`,
  `policy.accepted_copy.viewed`, `policy.accepted_copy.integrity_failed` and `policy.bulk_created`; workflow events gain
  `restored_from_version_number`. If a SIEM rule lists event names, add them, and alert on
  `policy.accepted_copy.integrity_failed`. Operational alerts can now have the source `compliance`.
- **Rollback** (not tested). The migrations only add tables, columns and one alert source, so increment 20 code is
  expected to start on the increment 21 database, but nobody has tried it. Increment 20 code does not use the new
  tables: customers would again see the newest version of every file, and an operational alert with the source
  `compliance` may not display. Stamped copies, customer file versions and start times written after the upgrade
  stay in the database.

### Known limits (increment 21)

- **Policy text is not included.** The owner's policies (including the MNDA and the Terms of Use) are loaded through the
  Policy Centre on your own server. They are never part of the release.
- **Labels on your installation** such as "Finish order" or "Start phase 1" stay as typed until an administrator renames
  them; customers no longer see them as a single way forward.
- **Last phase.** The last phase never moves on by itself. After the customer submits it, the order waits for your team
  to close it, unless the customer may complete it themselves. Progress shows at most 99 % until the order is closed.
- **Older acceptances** and per-order acknowledgements have no stamped copy. Imported acceptances have no copy, and
  portable exports do not include copies (they contain personal data).
- **Hidden files** already copied to SharePoint or OneDrive stay there (staff-only storage).
- **Slot and task files** cannot keep the original version visible.
- **Locked phase waiting for review.** A customer acknowledgement on the review status is shown to the customer
  (**Read and accept**); a customer upload or document requirement there is not. To move such an order on, open it in
  the console, **Phases** tab, select the current phase and choose **Accept submission**; the customer is then shown
  the item. **Waive** exists only on orders whose workflow has no phases.
- **Print or save as PDF** needs a current browser (Chrome or Edge 105+, Safari 15.4+, Firefox 121+).
- **Add policies from files** takes at most 50 files at a time (a 51st is refused) and 3 MB of text in total.
- **Messages hidden by default.** Hiding only takes **Messages** out of the customer menu and the phone bar; the page
  still opens by link and the dashboard keeps its **Messages & support** card (**Open messages**). What an upgrade does:
  - The customer menu was never saved: **Messages** is hidden after the upgrade.
  - The customer menu was saved with every item shown: nothing changes, **Messages** stays shown.
  - The customer menu was saved with some items hidden: that choice is kept as saved.

  To show it again: **Platform → Settings**, tab **Sign-in page**, section **Customer menu**, switch on **Messages**
  and choose **Save customer menu**.
- **Older-format orders (fixed).** Orders on a workflow without phases (the shipped default workflow, versions pinned
  before increment 07, or an imported format 1 or 2 export) that waited for the customer's decision showed the customer
  no choices. This was present before increment 21 and is fixed: the customer sees the choices again after the upgrade.
  No action needed.

## Increment 20: no migration

<!-- Facts from feat/increment-20-job-interruptions at 0e3a6e5a (deploy/upgrade.sh, deploy/lib.sh, server/modules/jobs/housekeeping.ts, queue.ts, admin.ts, server/modules/siem/catalogue.ts, server/modules/audit/envelope.ts, client/src/features/jobs/**) and docs/engineering/INCREMENT_20_CONTRACT.md. -->

Increment 20 stops interrupted scheduled housekeeping jobs from blocking the next upgrade, and makes the upgrade
safer on small servers. It has **no database migration and no schema change**: 17 migrations stay applied (`0000` to
`0016`).

- **Before you upgrade TO increment 20, clear today's unknown jobs one by one.** The new `deploy/upgrade.sh` runs its
  unknown-jobs check while the old release is still live, and attempts that are already **Unknown outcome** stay that
  way. So:
  1. Start maintenance and wait for **Queue drained** ([section 3](#3-switch-on-maintenance-mode-in-the-portal-if-mfa-is-enrolled)).
     From then on nothing new is claimed, so no new unknown can appear.
  2. On **Jobs** (`/admin/jobs`), record a reconciliation for each unknown job, as in the
     [troubleshooting table](#did-the-upgrade-apply). Check first that it is a housekeeping type; if it is
     `backup.create`, `backup.verify`, `backup.retention.prune`, `files.retention` or a job that reaches another
     system, check that effect first. That release has no bulk action; the bulk action on **Jobs** arrives with
     increment 22 ([Increment 22](#increment-22-no-migration)). Do not set `reconciled_at` in SQL: that skips the audit
     trail.
  3. Run the upgrade (sections 2–5). If the refusal appears, it now lists the job types with counts.
- **What changes for administrators.**
  - An interrupted scheduled run of one of the ten housekeeping jobs listed in
    [section 3](#3-switch-on-maintenance-mode-in-the-portal-if-mfa-is-enrolled) shows as **Failed** with the line
    "Interrupted; the next scheduled run does this work", under Status in the list and in the **Reason** row of the
    job details. It does not block **End maintenance** or the upgrade, and it is not run again.
  - **A scheduled job is not completing.** When one of those ten schedules has 3 runs in a row that did not complete
    (failed, interrupted or unknown), a callout appears at the top of **Jobs** and on **Maintenance**. It names the
    schedule, the number of runs and since when. It has no button: it clears by itself when a run of that schedule
    completes. See [Jobs, schedules, mail and maintenance](../guides/ADMIN_GUIDE.md#jobs-schedules-mail-and-maintenance).
- **Upgrade script.** Three unknown-jobs checks (before the build, after the build, after the services stop) with the
  job types and counts; one swap line before the build; a low-memory warning; a lower build priority with a
  fallback notice. See [section 4](#4-run-deployupgradesh) and [Add swap on a small server](#add-swap-on-a-small-server).
  `--yes` keeps its meaning, no check is relaxed, and the script never switches maintenance on or off itself.
- **SIEM.** Four new audit events in category `job`: `job.interrupted.superseded` (WARN, the first interrupted run of
  a streak), `job.interrupted.superseded.ongoing` (WARN, at most one summary per schedule per 60 minutes, with
  `superseded_count`), `job.schedule.not_completing` (ERROR, 3 runs in a row not completed, with `streak_length`) and
  `job.schedule.recovered` (INFO, the first completed run after that). They carry only closed vocabularies
  (`job_type`, `schedule_key`, `original_reason`) and numbers (`slot_epoch_s`, `attempt`, `superseded_count`,
  `streak_length`). If a SIEM rule lists event names, add them; alert on `job.schedule.not_completing`. See
  [SIEM / syslog forwarding](LOGGING_AND_AUDIT.md#6-siem--syslog-forwarding).
- **Rollback** (not tested). No schema change, so increment 19 code runs on the increment 20 database. Rows already
  marked **Failed** with the new reason stay failed; audit records already written stay.

### Known limits (increment 20)

- **Existing unknown rows stay.** Attempts that were **Unknown outcome** before the upgrade, or that come back with a
  restored older backup, are reconciled one by one in `/admin/jobs`.
- **Docker.** The Docker update path (`rp-docker.sh up`) has no unknown-jobs gate, no drain check and no pre-upgrade
  backup. Before updating a Docker install, start maintenance and wait for 'Queue drained', take a backup, then run
  `rp-docker.sh up`. Attempts left 'unknown' after a restore or a Docker update are reconciled one by one in
  /admin/jobs. The backup steps are in [Where the data lives](../../deploy/docker/README.md#where-the-data-lives).
- **Only the engine's own stop signal counts.** A handler error after the engine has stopped a run settles as
  interrupted only when the handler passes on the engine's own lease-lost error unchanged. A handler that wraps or
  rebuilds that error leaves the run **Unknown outcome**, which is the safe side.
- **Audit retention history.** An interrupted `audit.retention.run` can leave its entry in the retention history
  showing "running". Nothing reads it as a lock, and the next daily run removes whatever is still due.
- **I/O priority is best effort** (see [section 4](#4-run-deployupgradesh)). The protections that always apply are the
  lower CPU priority, the out-of-memory preference and, with swap, the memory ceiling.
- **Audit export of the new numbers.** The audit centre's external export (`projectForExternal` in
  `server/modules/audit/envelope.ts`) lets the new numeric keys through by name without checking that the value is a
  number. The portal writes only numbers there, and SIEM delivery checks the type separately
  (`server/modules/siem/projection.ts`).
- **Attention event after a crash.** If the worker process dies between settling a run and the attention check, the
  `job.schedule.not_completing` event for that streak can be skipped. The callout in the portal still shows.

## Increment 19: no migration

<!-- Facts from feat/increment-19-sharepoint-folder-link at c640293d (server/modules/storage/orderFolderLinks.ts, shared/workflowStages.ts, server/modules/orders/stages.ts, stageRuntime.ts; client/src/features/storage/OrderSharePointFolderLink.tsx). -->

Increment 19 adds an **Open SharePoint folder** link for staff and administrators on the order page and fixes the step
order of older-format workflows. It has **no database migration**: 17 migrations stay applied (`0000` to `0016`).

- **No manual step.** Upgrade as for increment 18: sections 2–5, with the backup, fence and `BACKUP-VERIFIED` gates.
- **No new setting, capability or permission in Microsoft 365.** The link uses the existing storage connections. It
  appears for administrators and staff with both `orders.read_all` and `files.manage`; customers never see it. The
  portal reads the folder's own address from Microsoft 365 and never creates sharing links or changes permissions.
  See [Open SharePoint folder](../guides/ADMIN_GUIDE.md#open-sharepoint-folder-increment-19).
- **SIEM.** A new audit event, `storage.order_folder.link_issued` (category `integration`, attributes `route` and
  `library_kind`, reason code on failure; never the address or path), is in the SIEM catalogue. If a SIEM rule lists
  event names, add it there.
- **Older-format workflows (formats 1 and 2).**
  - Workflows in the old format with phases now show their steps in flow order: a status outside every phase appears
    at its own position (for example, Submitted first) instead of after all phases. Phases are also shown in the
    order their first status appears in the flow.
  - For workflows in the old formats, the next-phase name no longer points at a closing status (Completed,
    Canceled): at the last working phase and once completed, the customer sees **Finish order**.
  - Existing orders on older-format workflows whose stored progress was over-counted keep that percentage until the
    order moves far enough for its real progress to pass it (the percentage never goes down). The steps and the
    next-phase wording are correct straight away. Moving one step further does not reset it: the stored value is
    the higher of the old and the new.
  - Phase-based workflows converted from the old format before this release keep the order they were saved with
    until an administrator reorders their phases.
  - Edge cases: a workflow whose status without a phase has the same key as a phase keeps the earlier order; a
    workflow that would show more than 20 steps may show a different set of the first 20.
- **Rollback** (not tested). No schema change, so increment 18 code runs on the increment 19 database. Going back
  removes the link and brings back the earlier step order; audit records already written stay.

## Increment 18 and migration `0016`

<!-- Migration read from migrations/0016_increment_18.sql (d83907e0) at 438cd069. -->

Increment 18 changes the order flow for customers, lets customers remove their own files before they submit a phase,
and changes the SharePoint and OneDrive folder names for new orders. It has **one database migration**,
`0016_increment_18`. After the upgrade, 17 migrations are applied (`0000` to `0016`).

- **What the migration does.** Additive only, no data is changed:
  - `storage_managed_order_roots` gains `layout` (`legacy_name` or `customer_id`, `NOT NULL DEFAULT 'legacy_name'`, no
    backfill), `previous_root_enc` (nullable, encrypted; the earlier folder after a switch) and `layout_switched_at`
    (nullable). Existing rows become `legacy_name` and keep their folder, so files of orders in progress are not split
    between two folders. New orders get `customer_id`.
  - New table `order_file_customer_removals` (one row per customer removal), with indexes by order and by file.
- **No manual step.** Upgrade as for increment 17: sections 2–5, with the backup, fence and `BACKUP-VERIFIED` gates.
  `deploy/upgrade.sh` applies the migration as usual. Never run the SQL by hand.
- **What changes on upgrade.**
  - Customers see the new step order in every format 3 phase, the **Remove** button on their own files before they
    submit (format 3 workflows only), and the new button wording. Nothing to configure.
  - New orders synced to SharePoint or OneDrive get one folder tree, `customers/<customer ID>/orders/<order reference>`.
  - **No mass re-provisioning.** Existing orders keep their current folder. Nothing is queued for all orders at
    upgrade; an order's changed folder plan is applied the next time the order changes, and only missing folders are
    ever created. Nothing in Microsoft 365 is moved, renamed or deleted.
  - The last step of a phase now lists what is still needed before the customer can continue, and an alert names the
    missing items when the portal refuses to move on.
  - Disabled upload boxes keep readable hint text.
  - The custom decision message appears only for orders on a workflow version published after you set it.
  - Workflow transfer packages with a decision message are written as format 5; an installation still on
    increment 17 refuses them. Upgrade the receiving installation first.
- **Existing orders and the old folder names (optional).** To send later copies of existing orders to the customer-ID
  folder, an administrator with `storage.manage` uses **Integrations → Order folders → Customer-ID order folders →
  Use customer-ID folders for existing orders**, with a fresh verification, then **Switch existing orders**. The background worker must be running: the job
  `storage.switch_root_layout` switches 100 orders per batch, each batch queuing the next, up to 3 attempts per batch.
  It is finished when the card shows 0 remaining on earlier folders (skipped orders stay counted as remaining), the
  **Jobs** page shows the chain done, and the audit log shows `storage.file_sync.root_layout_switched` attempted, then
  completed with the switched and skipped counts. A second run touches only orders still on earlier folders. Read the
  rollback note below first. Files already copied stay in the old folder. **View earlier folder paths**
  lists the earlier folders, 50 at a time, so you can tidy them by hand. See
  [Customer-ID folders](../guides/ADMIN_GUIDE.md#customer-id-folders-increment-18).
- **Don't run old and new server processes side by side. No rolling upgrade.** Stop every increment 17 process (web
  and worker) before you start increment 18. Increment 18 stores the order folder of new and switched orders in a new
  format that an increment 17 process cannot read: on such an order, an increment 17 process fails with a server
  error when it stages a scanned upload or a receipt for phase file sync. Order files (route A) and orders still on
  their earlier folder are not affected.
- **After the upgrade:** run the `OFL` rows of [GO_LIVE_CHECKLIST.md](GO_LIVE_CHECKLIST.md#order-flow-and-phase-files).

- **Rollback** (not tested). The supported install is single-node; there is no rolling or mixed-version mode. Don't
  drop the new columns or table by hand; increment 17 ignores them.
  <!-- Wording agreed with identity maintainer (2026-12-10, 8:14 PM EST); order checked against deploy/upgrade.sh lines 237-242 and the exit trap (lines 172-182) at 8b922a92. -->
  - **What the script does on failure.** `deploy/upgrade.sh` never rolls back by itself.
    - If it stops at or before `BACKUP-VERIFIED`, no migration has run and the old release is still current. Follow
      the [section 6](#6-recovery-if-an-upgrade-stops-mid-way) row for the question or message where it stopped.
    - If it stops after migrations started, it keeps public traffic fenced and stops and disables the web and worker
      services and the backup timer. With `phase=migration_started` in `/etc/readypackets/upgrade-state`,
      `/opt/readypackets/current` still points to the old release, but the database may be partly migrated. With
      `phase=verifying`, `current` already points to increment 18 and `/opt/readypackets/previous` to the old
      release. In both cases follow [section 6](#6-recovery-if-an-upgrade-stops-mid-way).
  - **Code-only rollback is not supported** once increment 18 has created a customer-ID order folder for phase file
    sync (a new order with phase file sync, or a switched order). Pointing `current` back to `previous` then runs
    increment 17 code on an increment 18 database. Symptom: a scanned upload or a receipt for phase file sync fails
    with a generic error for the customer and an internal error in the server log; other orders and order files
    (route A) keep working. To go back, restore the pre-upgrade database backup with the old code
    ([section 6](#6-recovery-if-an-upgrade-stops-mid-way)); files uploaded since then are lost from the portal.
    Otherwise fix forward.
  - **Run Use customer-ID folders for existing orders only once you are sure you won't roll back.**
  - Nothing is deleted in Microsoft 365. Folders created by increment 18 stay; increment 17 would create its own folder
    plan again on the next order change, including the empty second-tree phase folders.

### After upgrading to increment 18

<!-- Labels read from client/src/features/orders/pages/AdminWorkflowsPage.tsx and workflows/PublishDraftDialog.tsx, rules from server/modules/orders/stageStartup.ts, workflows.ts, files/index.ts and storage/index.ts at 8f1464c6. -->

If the upgrade applied ([Did the upgrade apply?](#did-the-upgrade-apply)) but customers see no change, check which
workflow their orders use. **Remove**, the new step order in a phase and the customer-ID-only order folders for phase
file sync apply only to orders on a **phases workflow** (format 3).

- Every order keeps the workflow version it was created on. The upgrade does not move an order to another version.
- An upgraded server gets no new default workflow. Only a new installation (no workflow and no order yet) starts with
  the ReadyPackets phases workflow.
- To use phases for new orders:
  1. Open **Workflows** (`/admin/workflows`). While the default workflow has no phases, the notice **Your default
     workflow does not use phases yet** offers **Add the ReadyPackets phases workflow** (a new draft) and
     **Convert … to phases** with your default workflow's name (a draft of your default, for example **Convert
     Standard to phases**). Both only start a draft. If you dismissed the notice, use
     **New workflow**, choose **ReadyPackets phases (recommended)** and press **Create draft**.
  2. Check each phase in the draft, then publish it. In the **Publish “…”?** dialog (with the draft's
     name), tick **Use for new orders (default workflow)** and press **Publish**. You can also do this later with **Set as default** on the
     Workflows list.
  3. Orders created after that use the phases workflow. Orders created before keep their version.

## Increment 17 and migration `0015`

<!-- Migration read from migrations/0015_increment_17.sql on feat/increment-17-email-mfa. -->

Increment 17 lets an administrator set an account to sign in with an e-mail code as its second step. It has **one
database migration**, `0015_increment_17`. After the upgrade, 16 migrations are applied (`0000` to `0015`).

- **What the migration does.** Additive only: new columns on `users` (`mfa_method`, default `authenticator`, and
  `mfa_email_capable_since`), on `user_sessions` (`mfa_proof`, `step_up_proof`) and on `assurance_accounts` (e-mail code
  counters and limits), and one new table, `assurance_email_codes`, which stores only a keyed hash of each code, never
  the code. Then a **one-time marking**: sessions and step-ups that were already verified before the upgrade are marked
  as verified with a strong factor, so nobody is signed out by the upgrade. **No account's method changes.**
- **No manual step.** Upgrade as for increment 16: sections 2–5, with the backup, fence and `BACKUP-VERIFIED` gates.
  `deploy/upgrade.sh` applies the migration as usual. Never run the SQL by hand.
- **Nothing changes for existing accounts** until an administrator changes a method or the **Default for new
  customers** ([Sign-in verification](../guides/ADMIN_GUIDE.md#sign-in-verification)). Everyone keeps the
  authenticator app, passkeys and recovery codes they have.
- **Before anyone is set to e-mail codes,** make sure a real outgoing mail route is ready: a sender, a primary or
  secondary route that works, and mail **not** in capture mode. The console refuses e-mail methods until it is.
  Send yourself a synthetic test message first. If mail later stops, users set to **E-mail code** cannot sign in
  until it is fixed or their method is changed.
- **Don't run old and new server processes side by side.** An earlier server ignores the new method columns.
- **After the upgrade:** run the `MFA` rows of [GO_LIVE_CHECKLIST.md](GO_LIVE_CHECKLIST.md#sign-in-verification-e-mail-codes).
- **Rollback** (not tested). Before rolling back, move every account back to **Authenticator app (QR code)**: the
  earlier version does not know e-mail codes, and an account whose app was removed would have to set one up again.
  Don't drop the new columns or table by hand.

## Increment 16 and migration `0014`

<!-- Migration from d3c587f (orders); anchor helpers a790b7e and 31a7a28 (identity). The first draft said "no migration"; corrected after d3c587f. -->

Increment 16 builds new customer IDs from the customer's name. It has **one database migration**, `0014_increment_16` (at `d3c587f`), with one additive statement: `ALTER TABLE orders ADD owner_ref_history_id bigint unsigned`. The column is nullable, with no backfill, no index and no foreign key. It records which customer ID applies to each order and holds no ID text. The customer ID columns already hold 32 characters, so the new 22-character IDs need no change there. After the upgrade, 15 migrations are recorded as applied (`0000` to `0014`).

- **No manual step.** Upgrade as for increment 15: sections 2–5, with the backup, fence and `BACKUP-VERIFIED` gates. `deploy/upgrade.sh` applies the migration as usual. Never run the SQL by hand. There is nothing to configure.
- **Existing orders are not rewritten.** Their new column stays empty, which means "use the date rule": the customer ID the customer had when the order was created. Orders created after the upgrade record the customer ID in use at that moment.
- **What changes on upgrade.** Customers created after the upgrade get IDs such as `RPCUS-JOHSMIT-F8DU0JR2`. Existing customers keep their IDs; nothing is renumbered. Their order numbers and their SharePoint or OneDrive folders stay as they are.
- **Nothing is converted at upgrade.** Existing customers are converted only when an administrator chooses to, either one customer at a time or all at once from the console; see [Customers](../guides/ADMIN_GUIDE.md#customers). Order numbers already issued keep their old customer part.
- **Don't run old and new server processes side by side.** Increment 16 changes how a permanent-deletion retry is checked (`ef2f85e`). A retry started before the upgrade is still accepted after it, but only against the run already in progress, and its record is upgraded to the new form. The drain step of `deploy/upgrade.sh` already covers this: typing `DRAINED` stops `readypackets-portal.service` and `readypackets-worker.service` before the new release starts. Don't start an old process again after the upgrade.
- **After the upgrade:** run the `CID` rows of [GO_LIVE_CHECKLIST.md](GO_LIVE_CHECKLIST.md#customer-ids).
- **Rollback** (not tested). Don't drop the new column by hand. The earlier version does not use it, and orders it creates leave it empty, so they follow the date rule after you upgrade again. IDs already given in the new format are kept; the earlier version's check for customer IDs (3 to 32 characters) accepts them, and it again gives new customers `RPCUS-` plus nine random characters.

## Increment 15: no migration

Increment 15 makes order files visible through the whole order flow. It has **no database migration**: SharePoint routing uses the phase and status already stored with each file at upload, and the existing copy tables. After the upgrade, 14 migrations are still recorded as applied (`0000` to `0013`).

- **No manual step.** Upgrade as for increment 14: sections 2–5, with the backup, fence and `BACKUP-VERIFIED` gates. There is nothing to configure.
- **What changes on upgrade.**
  - Word files over about 32 KB upload again.
  - Customer files upload as soon as they are chosen; there is no second click. A refused file shows **Refused** with a reason and no longer blocks the step.
  - Customers see their files in each step, in **Review and submit** and under **Your files** after the order moves on.
  - Staff uploads appear in the console **File library** and, when customer-visible, in the customer's order files with **Download**.
  - SharePoint copies follow the order's folder plan into the phase folder. Files that were skipped before are backfilled into it.
- **After the upgrade:** run the `FIL` rows of [GO_LIVE_CHECKLIST.md](GO_LIVE_CHECKLIST.md#files-and-audio), including `FIL-07` to `FIL-14`. If SharePoint is on, check the order's **SharePoint sync** tab for files not yet copied.
- **Second pull request (SharePoint sync tab).** Adds no migration either; it uses the phase and status stored with each file and the existing copy tables.
- **Rollback.** There is no migration to undo. The earlier version again refuses larger Word files and hides earlier uploads from the customer's later steps.

## Increment 14: no migration

<!-- From INCREMENT_14_CONTRACT.md with A1–A7; code frozen at 51aa767. -->

Increment 14 brands every outgoing e-mail with the ReadyPackets logo, colours and font. It has **no database migration**: the setting lives in the settings registry. After the upgrade, 14 migrations are still recorded as applied (`0000` to `0013`).

- **No manual step.** Upgrade as for increment 13: sections 2–5, with the backup, fence and `BACKUP-VERIFIED` gates. There is nothing to configure.
- **What changes on upgrade.** Branding is on by default, so every outgoing message is branded as soon as the upgrade finishes, with the brand defaults: dark navy header, logo linked from the portal, accent `#137568`, Inter font, tagline and portal link shown. Subjects and templates do not change.
- **The linked logo needs HTTPS.** With the default **Link from portal**, mail apps load the logo from the portal's public HTTPS address, so the portal must be reachable over HTTPS from the internet for the logo to show. If it is not, choose **Attach inline (CID)** or **Wordmark text only**. On an installation reached over plain `http://`, the layout shows the wordmark text instead of a linked logo, loads no web font and has no portal link.
- **After the upgrade:**
  1. Open **Integrations → E-mail branding** and check the preview.
  2. Choose **Send a test to me**.
  3. Run the `EML` rows of [GO_LIVE_CHECKLIST.md](GO_LIVE_CHECKLIST.md#company-branded-e-mail).

  See [E-mail branding](../guides/ADMIN_GUIDE.md#e-mail-branding).
- **To switch it off.** On **Integrations → E-mail branding**, turn off **Brand outgoing e-mails** and choose **Save changes** (step-up). Messages are then sent in the plain layout used before increment 14.
- **More than one web process.** Only if you run several web processes behind a proxy: see [Mail previews behind a proxy](../../deploy/README.md#mail-previews-behind-a-proxy).
- **Rollback.** There is no migration to undo. The earlier version sends mail in its plain layout.

## Increment 13 and migration `0013`

<!-- From INCREMENT_13_CONTRACT.md with A1–A3. Migration details confirmed by portable ops maintainer (d7c9de9). -->

`0013_increment_13` (at `d7c9de9`) is additive only: three statements, two `CREATE TABLE` and one `CREATE INDEX` on the existing folder ledger `storage_order_folder_sets` (used to check how much folder work is waiting). There is no backfill. It adds two tables: `storage_order_folder_templates` (the saved versions of the default folder list) and `storage_order_folder_runs` (the runs of **Create folders for existing orders**; the database allows only one run in progress at a time). No default folder list is created. Nothing is dropped or renamed. After the upgrade, 14 migrations are recorded as applied (`0000` to `0013`).

- **No manual step.** Upgrade as for increment 12: sections 2–5, with the backup, fence and `BACKUP-VERIFIED` gates. Never run the SQL by hand.
- **Nothing changes on upgrade.** The default folder list starts empty and no extra connection is ticked, so every order's folder plan stays exactly the same. No folder job is queued because of the upgrade.
- **After the upgrade, when you are ready:**
  1. Open **Integrations → Order folders** and add your folders.
  2. Check **Where folders are created**.
  3. Save, then use **Create folders for existing orders** if you want existing orders to get them now.
  4. Run the `FTP` rows of [GO_LIVE_CHECKLIST.md](GO_LIVE_CHECKLIST.md).

  See [Default order folders](../guides/ADMIN_GUIDE.md#default-order-folders).
- **One background worker.** The pace of **Create folders for existing orders** assumes the standard single worker (`readypackets-worker.service`, or one worker container). Do not run extra worker processes.
- **Rollback.** If a **Create folders for existing orders** run is in progress, choose **Cancel** first. Folders already created in Microsoft 365 stay where they are after a rollback.

## Increment 12 and migration `0012`

<!-- platform maintainer, increment 12. Migration details from integrations maintainer (7f5eb3f). -->

`0012_increment_12` (at `7f5eb3f`, 18 SQL statements) is additive only. It adds the welcome wizard tables (`onboarding_wizard`, `onboarding_wizard_draft`, `onboarding_wizard_versions`, `onboarding_progress`) and the decline record `policy_declines`. It also adds `policy_documents.kind`, with the default `standard`, and widens `policy_acceptances.context` to include `onboarding`. Nothing is dropped or renamed. After the upgrade, 13 migrations are recorded as applied (`0000` to `0012`).

- **No manual step.** Upgrade as for increment 11: sections 2–5, with the backup, fence and `BACKUP-VERIFIED` gates. Never run the SQL by hand.
- **Nothing is enabled by the upgrade.**
  - **The wizard.** It is off and blank, so customers sign in exactly as before.
  - **Policies.** Existing policies become kind `standard`, and their acceptances are unchanged.
- **A new sign-in step.** The step `complete_onboarding` exists from now on, but it is only ever pending once you publish and switch on a wizard.
- **After the upgrade, when you are ready:**
  1. Build the wizard under **Operations → Welcome wizard**.
  2. Check it with **Preview** and a synthetic customer account.
  3. Publish it and switch it on.
  4. If it has automation steps, turn on **Enable automations engine**.
  5. Run the `WEL` rows of [GO_LIVE_CHECKLIST.md](GO_LIVE_CHECKLIST.md).

  See [Welcome wizard](../guides/ADMIN_GUIDE.md#welcome-wizard).
- **Rollback.** Switch the wizard off first, so that no customer is held at `complete_onboarding`. Then follow the usual rollback. Staff and administrators are never held by the wizard.

## Increment 11 and migration `0011`

`0011_increment_11` (at `744eb1c`) is additive only: one `CREATE TABLE` statement. It adds the table `storage_order_folder_sets`, with a unique key on order and connection: one row per order and Microsoft 365 destination, recording whether the order's folders were created. It stores no paths or names. Nothing is dropped or renamed, and there is no backfill.

- **No manual step.** Upgrade as for increment 10: sections 2–5, with the backup, fence and `BACKUP-VERIFIED` gates. Never run the SQL by hand.
- **After the upgrade.**
  - **Folders appear gradually.** For orders with a SharePoint or OneDrive destination, folders start to appear as each order changes: when it is created, edited, moved to another status, reassigned, locked or restored from the trash.
  - **Existing orders.** They are not processed all at once. Use **Create folders now** on an order to create its folders sooner. See [Order folders in Microsoft 365](../guides/ADMIN_GUIDE.md#order-folders-in-microsoft-365).
  - **Phase folders.** New copies of order files go to their phase folder instead of `unphased` when the status belongs to a phase. Files already copied stay where they are. Nothing in Microsoft 365 is moved, renamed or deleted.
  - **Workflow designer.** A workflow whose storage folder plus phase folder is deeper than 8 levels now shows a problem at **Storage folder**. Orders already bound to such a version still sync, and folders over the limit are skipped and counted.
- **Check your storage folders.** If a workflow's **Default storage folder** or a slot's **Storage folder** has no `{order_ref}` segment, its orders share folders. The designer now warns about this (`WORKFLOW_FOLDER_SHARED`). Keep `{order_ref}` as its own folder level, for example `customers/{customer_ref}/orders/{order_ref}/{phase}`, and publish a new version.
- **Root folder.** Each SharePoint or OneDrive connection's root folder must exist. It is never created for you. If it is missing, folder creation shows `PROVIDER_FAILED`, while ordinary file copies are not affected.
- **Go-live checklist.** If you use SharePoint or OneDrive, run the `FLD` rows in [GO_LIVE_CHECKLIST.md](GO_LIVE_CHECKLIST.md).

Tested against a local fake Microsoft Graph only; not verified against a real Microsoft 365 tenant.

## Increment 10 and migration `0010`

`0010_increment_10` (final at `c638093`) is additive only: 3 `ALTER TABLE` statements adding 5 nullable columns. It adds no tables or indexes, drops and renames nothing, and does no backfill.

- **Schema:**
  - `order_status_catalog.color` (`varchar(16)`, NULL). NULL means **Automatic**, the colour taken from the tone.
  - `order_policy_acceptances.stage_key` (`varchar(48)`, NULL), for acceptances recorded on a phase. Their `gate_key` is `phase:<stage key>`.
  - `order_stage_progress`: `ack_source` (`varchar(16)`), `ack_policy_acceptance_public_id` (`char(26)`) and `ack_policy_version` (`int`), all NULL.
  - **Not a column.** A workflow status's own colour, and a phase's policy acknowledgement, are optional fields inside the workflow definition JSON.
- **Native upgrade and Docker Compose.** These are the same as for increment 09: sections 2–5, with the backup, fence and `BACKUP-VERIFIED` gates. Never run the SQL by hand. A mistyped confirmation asks again; if you stop the run at a question, see the box at the top of [section 6](#6-recovery-if-an-upgrade-stops-mid-way).
- **What stays the same:**
  - every status keeps its tone and shows the same colour as before, until you choose a **Badge colour**;
  - published workflow versions, phases and acknowledgements behave as before;
  - API v1 order status data gains `status.tone` and `status.color` (`null` for **Automatic**);
  - older workflow export and portable files import as before.
- **Upgrade the receiving side first.** A workflow export that uses a status colour or a phase policy is written in format 4, and installations older than increment 10 refuse it. Exports without either keep the earlier format.
- **After the upgrade:**
  - **Colours.** Open **Workflows → Statuses and colours** and choose colours if you want them. They show at once on orders of every workflow that has not set its own colour for that status.
  - **Policy acknowledgement.** To ask for a policy acknowledgement on a phase, publish the policy in the policy centre first. Then edit the phase and publish a new workflow version. Orders keep the version they are bound to.
  - **Go-live checklist.** Run the `STC` and `PAK` rows of [GO_LIVE_CHECKLIST.md](GO_LIVE_CHECKLIST.md).

## Increment 09 and migration `0009`

`0009_increment_09` is additive only: new tables, new nullable columns or columns with defaults, new indexes, and enum widening. It drops and renames nothing, and does no backfill in SQL.

- **Schema.** `migrations/0009_increment_09.sql` (commit d358237, which replaces the earlier 8b76e87 and 2a76f92) has 56 statements: 6 new tables, 1 enum widening, 23 new nullable columns, 25 new indexes and 1 foreign key.
  - **New tables:** `trash_purge_runs` (one row per permanent deletion, with per-module counts and a safe error code), `trash_purge_run_targets` (the fixed list of items each deletion works on), `trash_cleanup_sweeps` (retention job runs), `trash_retention_deferrals` (items the clean-up job has put off and will try again, for example an order on legal hold), `trash_idempotency_keys` and `trash_retention_state`.
  - **Foreign key:** `trash_purge_target_run_fk` links `trash_purge_run_targets.run_id` to `trash_purge_runs`.
  - **`users` and `orders`:** `trashed_at`, `trashed_by_user_id`, `trash_batch_id`, `trash_reason`, `purge_started_at` and `purged_at`, with indexes `users_trashed_idx` and `orders_trashed_idx` on `(trashed_at, id)`, and `orders_trash_batch_idx`.
  - **Other new columns:**
    - `engagement_notifications.order_id` and `ticket_id`;
    - `compliance_invoices`: `issuer_contact_snapshot`, `order_reference_snapshot`, `customer_ref_snapshot` and `buyer_snapshot_enc` (the frozen copies that are kept);
    - `mail_outbox.order_id` and `recipient_account_id`;
    - `automation_runs.subject_user_id`;
    - `payment_attempts.trash_cancelled_at` and `provider_cancelled_at`.
  - **Widened:** `operational_alerts.source` gains `trash`.
  - **Indexes** for the trash tables and for the new lookups on notifications, support tickets, the mail outbox, automation runs, API keys, community reports and topics, and payment attempts.
  - Nothing is dropped or renamed. Existing rows keep `NULL` in the new columns, so nothing is in the trash.
- **Native upgrade and Docker Compose.** These are the same as for increment 08: sections 2–5, with the backup, fence and `BACKUP-VERIFIED` gates. Release validation and the image build require the SQL file and the journal entry `0009_increment_09`. Never run the SQL by hand. If you mistype a confirmation, see the box at the top of [section 6](#6-recovery-if-an-upgrade-stops-mid-way).
- **What stays the same:**
  - nothing is in the trash after the upgrade, and every order and customer stays visible as before;
  - order numbers and customer IDs are unchanged;
  - API v1 responses stay backward compatible.
- **What behaves differently:**
  - **Password reset.** Password-reset requests still queued from before the upgrade are refused. Users request a new reset.
  - **Queued mail after a deletion.** Older queued mail that is not tied to an order or account can be suppressed after a customer is deleted permanently. When the portal cannot tell whether a message concerns the deleted customer, it does not send it.
  - **Retention clean-up job.** A manual retry of `trash.retention_cleanup` is refused. The job runs only on its hourly schedule.
- **After the upgrade:**
  - **Retention.** Open **Administration → Trash** and check the retention settings. **Automatic trash clean-up** is **on**, with 30 days for both **Order retention in trash (days)** and **Customer account retention in trash (days)**. Change these before moving anything to the trash if your policy differs.
  - **E-mail links.** Send a test from the template editor and check that links are clickable. Stored templates are fixed when the message is produced; you do not need to edit them.
  - **Logo.** Reload the portal. The new square logo replaces the old one. If an installed app still shows the old icon, reopen it once, so that it picks up the updated service worker.
  - **Go-live checklist.** Run the increment 09 rows of [GO_LIVE_CHECKLIST.md](GO_LIVE_CHECKLIST.md).

## Increment 08 and migration `0008`

`0008_increment_08` is additive: new tables, nullable columns or columns with defaults, and new indexes. It drops and renames nothing. Backfill runs in code, at start-up or lazily, never in SQL.

- **Schema.** `migrations/0008_increment_08.sql` (commit 0485d81) has 15 statements: 1 new table, 1 widened column, 10 new nullable columns, 1 foreign key and 2 indexes.
  - **New table** `customer_billing_profiles`: `id`, `public_id` (unique), `user_id` (unique, foreign key to `users` with `ON DELETE CASCADE`), `details_enc` (encrypted), `country`, `region`, `version`, `created_at`, `updated_at`.
  - **Widened column:** `order_reference_counters.scope` becomes `varchar(32) NOT NULL`, so that it can hold the per-stem counters.
  - **`users`:** `first_name_enc`, `last_name_enc`, `preferred_name_enc` (text, encrypted).
  - **`orders`:** `group_root_order_id` (bigint unsigned) and `reference_stem` (varchar(32)).
  - **`carts`:** `add_to_order_public_id` (char(26)).
  - **`payment_attempts`:** `booking_source` (enum `webhook`, `provider_lookup`), `last_customer_lookup_at` and `missing_webhook_alerted_at` (datetime(3)).
  - **Indexes:** `orders_group_root_idx` on `orders (group_root_order_id, id)`, and `pmt_att_bk_wh_idx` on `payment_attempts (provider, environment, booking_source, paid_at)`.
  - Nothing is dropped or renamed. Existing rows keep `NULL` in the new columns.
- **Native upgrade.** Follow sections 2–5 without `--yes`, with the same backup, fence and `BACKUP-VERIFIED` steps as for increment 07.
  - Release validation requires the SQL file and journal entry `0008_increment_08`.
  - Never run the SQL by hand or mark it applied.
  - If the migration is interrupted, follow [section 6](#6-recovery-if-an-upgrade-stops-mid-way).
- **Docker Compose.** The image build requires the same SQL and journal entry.
- **What stays the same after the upgrade:**
  - existing orders keep their `RP-YYYY-NNNNNN` reference;
  - existing users keep signing in, and their name parts are filled in the next time the profile is saved;
  - active Stripe configurations stay active;
  - API v1 responses stay backward compatible.
- **What behaves differently:**
  - **Password reset.** Password-reset requests still queued from before the upgrade are refused. Users request a new reset.
  - **Queued mail after a deletion.** Older queued mail that is not tied to an order or account can be suppressed after a customer is deleted permanently. When the portal cannot tell whether a message concerns the deleted customer, it does not send it.
  - **Retention clean-up job.** A manual retry of `trash.retention_cleanup` is refused. The job runs only on its hourly schedule.
- **After the upgrade:**
  - **Stripe.** Open `/admin/payments/setup` and check the webhook section. Payments are now booked from a signed webhook or from the server's own lookup at Stripe, which replaces increment 07 decision 12. If webhooks are not arriving, the page shows the alert "Stripe is not delivering webhooks to this server" and the usual causes.
  - **Repairing older payments.** For an invoice that was paid on Stripe before the upgrade but still shows "Issued", open `/admin/invoices/<invoice>` (or the attempt in `/admin/payments`) and press **Check with Stripe now**. This needs `payments.manage` and a fresh two-step check. If Stripe confirms the payment, it is booked once and the check is audited.
  - **Square** stays webhook-first: it is booked only from a verified webhook, and there is no lookup button for it.
  - **Names and billing.** Existing users can add a preferred name and saved billing information under **Account**. Names longer than 50 characters per part must be shortened the next time the profile is saved.
  - **Go-live checklist.** Run [GO_LIVE_CHECKLIST.md](GO_LIVE_CHECKLIST.md) before taking live payments.

## 6. Recovery if an upgrade stops mid-way

Never delete `/etc/readypackets/upgrade-state` or `/etc/nginx/readypackets-maintenance` blindly. Inspect `/etc/readypackets/upgrade-state` (`sudo cat /etc/readypackets/upgrade-state` — read as data, never `source` it):

> **Typed confirmations: a mistake asks again, `EXIT` stops**
>
> `deploy/upgrade.sh` continues only when you type the word it asks for, exactly and in capital letters. Spaces before or after the word are ignored.
>
> - **A wrong answer does not stop the upgrade.** The script says the answer did not match and asks the same question again, as often as needed. Nothing is done until the word matches.
> - **To stop on purpose, type `EXIT`** (any case). The script first says what stopping at that point leaves behind, then asks `Stop now?`. Type `EXIT` again to stop, or press Enter to go back to the question.
> - **The run also ends** if the terminal closes, the SSH session drops, or you press Ctrl-C or Ctrl-D at the question. The script cannot ask again without a terminal.
> - `install.sh` and `uninstall.sh` ask in the same way.
>
> If the run did end at a question, read `sudo cat /etc/readypackets/upgrade-state` (as data) and follow the row for the question it ended at.
>
> Releases before this change did not ask again: they stopped with `confirmation did not match` after any wrong answer. The table and steps below apply to that case too.
>
> | Stopped at | State file | What already happened | Recover |
> | --- | --- | --- | --- |
> | `DRAINED` | none | The portal is still running: traffic was not fenced and no service was stopped. The new release is already built under `/opt/readypackets/releases` and is reused, and any packages the preflight installed stay installed. Maintenance in the portal stays as you set it. | Run the same `sudo bash deploy/upgrade.sh "$TARGET_SHA"` again. If you are not upgrading now, end Maintenance in **Administration → Maintenance**. |
> | `BACKUP-VERIFIED` | `phase=backup` | Traffic is fenced. The services and the backup timer are stopped and disabled, and a verified `pre_upgrade` backup was taken. **No migration has run**, and `current` still points to the old release. | The five steps below. |
> | `REOPEN` | `phase=verifying` | The migrations ran, the new release is `current`, and its local and edge health checks passed. On exit the script tries to stop and disable the services and the timer; check with `systemctl is-active readypackets-portal.service readypackets-worker.service`. Traffic is still fenced. | Do not roll back. Finish by hand (see below). |
>
> **Stopped at `BACKUP-VERIFIED`** (the same applies to `phase=draining`). If the state file shows `phase=migration_started`, stop: that is not this case, so use the general guidance below.
>
> 1. Start the old release while traffic is still fenced: `sudo systemctl start readypackets-worker.service readypackets-portal.service`.
> 2. Check that it is ready: `curl -fsS http://127.0.0.1:5000/readyz`, and check that `systemctl is-active readypackets-portal.service readypackets-worker.service` shows `active` twice.
> 3. Re-enable the services: `sudo systemctl enable readypackets-worker.service readypackets-portal.service`. If the state file says `backup_timer_enabled=yes`, also run `sudo systemctl enable --now readypackets-backup.timer`. If it says `no`, leave the timer as it was.
> 4. Remove the two state files, and only these two: `sudo rm -f /etc/nginx/readypackets-maintenance /etc/readypackets/upgrade-state`. The script refuses to start while either one exists.
> 5. Run the same `sudo bash deploy/upgrade.sh "$TARGET_SHA"` again. It takes a new pre-upgrade backup.
>
> **Stopped at `REOPEN`.** Only use this if the last prompt you saw was the `REOPEN` question, which appears only after the health checks passed. These are the steps the script would have run next:
>
> 1. `sudo systemctl enable --now readypackets-worker.service readypackets-portal.service`
> 2. `curl -fsS http://127.0.0.1:5000/readyz`
> 3. If `backup_timer_enabled=yes`: `sudo systemctl enable --now readypackets-backup.timer`
> 4. `sudo rm -f /etc/nginx/readypackets-maintenance /etc/readypackets/upgrade-state`
> 5. End maintenance in **Administration → Maintenance** with fresh MFA, if it is on.
>
> If you are unsure which question the run ended at, treat `phase=verifying` with the general guidance below.

- **`phase=draining` or `phase=backup` (before `migration_started`)**:
  - Database migrations have **not** started and `/opt/readypackets/current` still points to the old release.
  - Inspect `sudo journalctl -u readypackets-portal.service -u readypackets-worker.service -u readypackets-backup@pre_upgrade.service -n 80 --no-pager` and resolve the cause.
  - **Pre-upgrade backup failed with `MISSING_STORAGE_OBJECT` for `knowledge_article_attachments`** (the journal line names the table and count): knowledge attachment rows whose file is absent block every backup. Restart the existing release as in the next step, then follow [`BACKUP_AND_RESTORE.md` section 2a](BACKUP_AND_RESTORE.md#2a-files-missing-on-disk-block-backups-missing_storage_object): `sudo bash deploy/knowledge-orphans.sh` (dry run), then `--apply`, then a new backup. The command runs with the installed release; no upgrade is needed, and the portal may be running or stopped. Then run the upgrade again. For any other table, or for `CORRUPTED_STORAGE_OBJECT`, the command does not apply: see the same section.
  - Restart the existing release while still fenced (`sudo systemctl start readypackets-worker.service readypackets-portal.service`), verify `/readyz`, re-enable the units (`sudo systemctl enable readypackets-worker.service readypackets-portal.service`), and remove `/etc/nginx/readypackets-maintenance` and `/etc/readypackets/upgrade-state` once healthy (or re-run `upgrade.sh` after clearing those two files once the prior release is confirmed active and clean).
- **`phase=migration_started` or `phase=verifying`**:
  - Keep public traffic fenced (`/etc/nginx/readypackets-maintenance` present) and services stopped.
  - Do **not** repoint `/opt/readypackets/current` back to `/opt/readypackets/previous` without verifying database compatibility: MySQL DDL is not transactional across statements.
  - Inspect `sudo journalctl -n 100 --no-pager` and `SELECT * FROM readypackets.__drizzle_migrations;`. Either complete the forward fix with DBA review, or restore the verified `pre_upgrade` archive recorded in step 4 onto isolated clean targets using [`BACKUP_AND_RESTORE.md`](BACKUP_AND_RESTORE.md).
