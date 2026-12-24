# Backup, Verification & Isolated Disaster-Recovery Runbook

ReadyPackets provides encrypted, tamper-evident backups of the MySQL relational state and the private object storage the database references (`RP_STORAGE_DIR`), paired with cryptographic verification, automated isolated scratch-target continuity checks, legal-hold-aware retention, and an **operator-only CLI restore workflow**.

> **Zero-Trust Boundary**: Web-initiated restore is intentionally omitted from the HTTP/tRPC surface. All restores execute exclusively via the operator CLI (`scripts/ops/restore/restore-isolated.ts`) into a newly created, empty isolated target database (`rp_restore_<YYYYMMDD>`) and empty isolated storage directory using dedicated recovery credentials that hold **zero write privileges** on the live production schema.

---

## 1. Encryption & Archive Envelope (`RPBK1`)

Every backup produces a single self-contained `.rpbk` archive encrypted with an authenticated chunked envelope (`RPBK1`):

1. **Key Hierarchy**:
   - **Master Wrapping Key (`KEK`)**: 32-byte key loaded from `RP_BACKUP_KEY_FILE` (recommended `0400`/`0600` root-owned secret file) or `RP_BACKUP_KEY` (`base64` or 64-char hex), with seamless decryption fallback to `RP_BACKUP_PREVIOUS_KEYS` / `RP_BACKUP_PREVIOUS_KEYS_FILE` during key rotation.
   - **Per-Backup Data Encryption Key (`DEK`)**: Fresh CSPRNG 32-byte key generated per backup, wrapped under the active `KEK` with AES-256-GCM and AAD bound to `backupPublicId` and `keyId`.
2. **Authenticated Framing & Truncation Resistance**:
   - Payload TAR entries (`manifest.json`, `db/dump.sql.gz`, `objects/<storageKey>`) are compressed and encrypted in sequence-numbered AES-256-GCM chunks (`chunkIndex = 0..N-1`) with 96-bit deterministic nonces and AAD binding `(magic, version, backupPublicId, keyId, chunkIndex, isFinalChunk)`.
   - Chunk reordering, splicing, bit-flips, header tampering, or premature EOF (missing authenticated `FINAL` frame) fail closed before cutover.

---

## 2. Snapshot Consistency Boundary

Understanding what is and is not point-in-time consistent in a live online backup:

### What IS Point-in-Time Consistent
- **Relational Database (`db/dump.sql.gz`)**: Captured via `mysqldump --single-transaction --quick --routines --triggers --events --hex-blob --set-gtid-purged=OFF` over InnoDB MVCC. All InnoDB tables in `dump.sql.gz` represent a **single transactional point-in-time snapshot** (`T_db`) without locking live reads or writes.
- **DB-Referenced Object Inventory (`objects/*`)** (N-P24): right after `mysqldump` has started its snapshot, the backup reads the object rows itself in one `START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY` connection (there is no `stored_objects` table: the rows are those of the tables listed in the next bullet, each with `storage_key`, `byte_size` and `sha256`). Before the archive is sealed, every referenced object is opened without following symlinks and its size and SHA-256 are checked against the row. An absent object refuses the backup with `MISSING_STORAGE_OBJECT`; a present object whose size or SHA-256 differs refuses it with `CORRUPTED_STORAGE_OBJECT` (section 2a).

- **Which files are in the archive (M-P16, manifest `rp.backup.manifest/2`)**: the object inventory collects every row whose file must still exist after a restore: `order_files` not yet purged (`purged_at IS NULL`), `platform_presentation_images` not deleted (`deleted_at IS NULL`), and **every** `knowledge_article_attachments` row, soft-deleted ones included (deleting an attachment keeps its file and there is no purge). Shared files are stored once. Policy stamped copies and invoice/receipt PDFs live inside the database (`copy_enc`, `pdf_enc`) and come back with the dump. Short-lived download exports (`audit_exports`, `file_archives` order zips, `portable_exports`), import staging and quarantine objects, and the backups themselves are not in the archive.

### What Is NOT Included / Edge Cases at `T_db`
- **Objects uploaded after `T_db`**: Any upload committed to MySQL after `mysqldump` establishes its repeatable-read transaction is absent from both `dump.sql.gz` and the archived object list, preserving relational-to-blob referential integrity.
- **Concurrent physical purge during backup**: Legal-hold and retention purges are coordinated via two-phase `RETENTION_PURGE_PENDING` states. If an unheld object referenced at `T_db` is physically unlinked from disk before the backup checks it, the backup **fails closed** (`MISSING_STORAGE_OBJECT`) rather than producing a partial archive.
- **Unreferenced staging/orphan files on disk**: Files in the storage directory (`RP_STORAGE_DIR`) that no row above references at `T_db` (for example, in-flight uploads not yet committed) are excluded from the archive; post-scan orphan counts are recorded in backup telemetry.
- **In-memory process state**: Ephemeral rate-limit windows not flushed to MySQL and open SSE/socket connections are not part of backups.

---

## 2a. Files missing on disk block backups (`MISSING_STORAGE_OBJECT`)

### What the operator sees
A backup (scheduled, manual, `run-backup.js`, or the pre-upgrade backup of `deploy/upgrade.sh`) is refused with reason `MISSING_STORAGE_OBJECT` (a file the database references is absent) or `CORRUPTED_STORAGE_OBJECT` (present, but its size or SHA-256 differs). Every object is checked and every finding is reported at once, by **source table and record public id** only, never the storage key or the file name:

- **Administration -> Backups -> the failed backup**: a "Files missing on disk" (or "Files altered on disk") panel with each table and its counts, and a pointer to this section.
- **CLI** (`run-backup.js`, stderr JSON): `reasonCode`, `safeMessage` (for example `... (knowledge_article_attachments: 2 missing). See docs/operations/BACKUP_AND_RESTORE.md, section 2a ...`) and `details` with `missing_count`, `corrupted_count`, `table_counts` (`table:missing:altered`), the first 5 `record_public_ids` (`table/public_id`) and `records_more`.
- **Log**: one warn line `backup refused: referenced private objects are missing or altered` with `reason_code`, `objects_missing`, `objects_altered`, `storage_tables`, `storage_records` and the request/correlation id.
- **Audit**: `backup.archive.failed` with safe counts `objects_missing` / `objects_altered` and attributes `storage_tables` and `storage_records` (first 4).

If the table is anything other than `knowledge_article_attachments`, or any object is **altered**, do not use the script below: restore the files from a known-good backup or escalate (an altered object is never removed by any tool).

### Knowledge attachments without files: `knowledge-orphans`
Knowledge attachment rows whose file is absent (typically left by restoring a backup made before knowledge attachments were included) cannot be removed from the application: removing an attachment only soft-deletes it, and soft-deleted rows are backed up too. The operator command removes them.

It runs with the **installed release** (`current/dist/ops/knowledge-orphans.js`): no upgrade is needed (for releases from this version on; older releases neither have the tool nor refuse backups for knowledge attachments), and the portal may be running or stopped. This is also the way out when `deploy/upgrade.sh` stops at `phase=backup` because the pre-upgrade backup (which the installed release runs) is refused for `knowledge_article_attachments`.

1. **Dry run** (default; changes nothing):
   ```bash
   sudo bash deploy/knowledge-orphans.sh
   ```
   Prints one JSON object: `checked`, `absent` (each row: attachment public id, article public id and slug, `softDeleted`), `absentCreatedAt` (`oldest` and `newest` `created_at` of the absent rows, UTC; `null` when none), `altered` (present but different: reported, never removed), `storage` (how reachability was proved, see below) and `nextStep`. With nothing absent, `--apply` reports `Nothing to remove.` and changes nothing, even when no witness exists.

   **Compare the dry run with what you expect before applying.** Check that the count, the articles and the `absentCreatedAt` range match the rows you expect to be without files (for example, attachments uploaded before the restored backup was taken). The storage proof below shows that `RP_STORAGE_DIR` holds files that are at least as old as these rows. It does not show that the volume is current: a stale volume or one rolled back to an earlier snapshot still passes, and the files uploaded after that point read as absent. If the range or the count is larger than you expect, do not apply; check which volume or snapshot is mounted first.
2. **Apply** (needs a terminal):
   ```bash
   sudo bash deploy/knowledge-orphans.sh --apply
   ```
   The command repeats the scan and the storage proof, then asks you to type `REMOVE <count>` with the count of absent rows. Anything else removes nothing. It checks the rows again and refuses (`KNOWLEDGE_ORPHANS_CHANGED`) if the set changed meanwhile. It then writes the audit event `backup.knowledge_orphans.removed` with outcome `attempted` (if that write fails, nothing is removed: `AUDIT_WRITE_FAILED`), deletes the rows' download tickets and the rows in one transaction, and writes the same event with outcome `completed` (actor `system`, `actor_type=host-operator`; counts `knowledge_attachments_removed`, `knowledge_attachment_tickets_removed`, `knowledge_articles_affected`, `knowledge_attachments_altered_kept`; up to 4 article public ids in `knowledge_article_ids`; `storage_proof=witness` with `storage_witness_table` / `storage_witness_record`, or `storage_proof=operator_assertion`). A refused apply is audited as `backup.knowledge_orphans.refused`. Every step is logged with the request and correlation id.
3. **Run a new backup** straight away and check it completes (Administration -> Backups -> Back up now, or `run-backup.js --verify`), or run the upgrade again.

**How storage reachability is proved.** The command refuses to apply (and the dry run reports `storage.reachable: false`) unless all of these hold:

1. `RP_STORAGE_DIR` exists, is a directory and is not a symbolic link (`STORAGE_ROOT_MISSING`, `STORAGE_ROOT_SYMLINK`, `STORAGE_ROOT_NOT_DIRECTORY`, `STORAGE_ROOT_UNREADABLE`), and so does its `files/` directory, where knowledge attachments are kept (`STORAGE_NAMESPACE_MISSING`, `..._SYMLINK`, `..._NOT_DIRECTORY`, `..._UNREADABLE`). Both are checked with `lstat` before any file is looked at, so the command never creates `files/` on a bare mount point. These refuse the dry run too. The one exception is a new installation with no `files/` directory and no knowledge attachment row at all: that is reported as "nothing to check".
2. A **witness** proves the files are really there. It is a file the database references in the same `files/` area (a knowledge attachment, an order file or a presentation image; backup archives never count, because they live in `backups/`) that is present with its recorded size and SHA-256 **and whose row was created no later than the oldest knowledge attachment row whose file is absent**. "Created" means the `created_at` column, compared in every table, the knowledge table included. The command tries the oldest present knowledge attachment first, then the oldest 20 order files and the oldest 20 presentation images up to that cut-off. `storage.proof` prints the witness table, its record public id, its `witnessCreatedAt`, `oldestAbsentCreatedAt` and `predatesOldestAbsent`. A newer file proves nothing. When the storage volume drops while the portal keeps running, new uploads land on the bare mount point and every older file reads as absent; the command must not then remove those rows.
3. Without such a witness it refuses with `STORAGE_PRESENCE_UNPROVEN` (for example when only newer files are present), or with `STORAGE_OBJECTS_ALL_ABSENT` when no file it probed is present at all (a wrong or unmounted directory). **Do not upload a file to get past this**: a new file is never a witness. Check the mount first (`findmnt -T "$RP_STORAGE_DIR"`, `df -h "$RP_STORAGE_DIR"`): it must be the storage volume, not the directory underneath it.
4. Any error while checking a file other than "not found" (`EACCES`, `EIO`, ...) refuses with `STORAGE_STAT_FAILED` and the error code; it is never counted as absent.

**Last resort: operator assertion.** Only when you have verified the mount and the command still cannot find a witness (for example a knowledge-first installation where every attachment file is gone and nothing older exists):

```bash
sudo bash deploy/knowledge-orphans.sh --apply --assert-storage-mounted
```

Before asserting, check: `RP_STORAGE_DIR` is the mounted storage volume (`findmnt -T`), not an empty directory on the root filesystem, and it holds the earlier files (for example the order files and backups you expect). The assertion replaces points 2 and 3 only; points 1 and 4 still refuse. It needs a terminal. The command prints the mount of `RP_STORAGE_DIR` read from `/proc/self/mountinfo`: the source, filesystem type, device number (`major:minor`), root field, and the device number of `/` for comparison. The command runs inside the ops sandbox, where the storage directory is always its own bind mount point, so the mount point alone proves nothing; the device number does. It prints `WARNING:` lines when the device number equals that of `/` (or the mount point is `/`): the path is on the root filesystem, not on a separate storage volume. It also warns when no `/` entry is found (the comparison cannot be made), when a line of `/proc/self/mountinfo` cannot be parsed, or when the mount cannot be determined at all. A root field other than `/` is shown as information, not as a warning: it is normal inside the ops sandbox and for a subdirectory of a separate volume. After `REMOVE <count>` it asks for a second phrase, `MOUNTED <absolute RP_STORAGE_DIR> REMOVE <count>`. It logs at warn and is audited with `storage_proof=operator_assertion`, `storage_assertion_replaced` (the refusal it replaced), `storage_mount_fs_type`, `storage_mount_device`, `storage_mount_warnings` (the number of warning lines) and severity `ERROR`.

---

## 3. TLS Enforcement & Least-Privilege MySQL Credentials

### Mandatory TLS Parity
Every MySQL TCP connection and every `mysql` / `mysqldump` child process spawned by backup, verification, continuity reconciliation, or isolated restore parses its DSN through `connectionOptionsFromUrl()` (`server/db/connectionOptions.ts`).
- `ssl` / `ssl-mode` (`VERIFY_IDENTITY` in production unless explicitly overridden for loopback dev), `ssl-ca`, `ssl-cert`, and `ssl-key` are written into a private `0600` temporary `--defaults-extra-file` inside a `0700` directory and deleted immediately on exit.
- `local-infile=0` is enforced under `[mysql]` so rogue SQL servers or dumps cannot trigger client-side file reads.

### Provisioning the Dedicated Recovery MySQL Account
Isolated scratch verification (`rp_vfy_*`) and isolated disaster-recovery restores (`rp_restore_*`) **refuse** to use the live application MySQL user and **inspect `SHOW GRANTS FOR CURRENT_USER()`** to reject any credential that holds write privileges (`ALL PRIVILEGES`, `INSERT`, `UPDATE`, `DELETE`, `DROP`, `ALTER`, `CREATE`, `TRIGGER`, etc.) on `*.*` or the live production schema.

Provision a dedicated recovery MySQL user on your MySQL instance:

```sql
CREATE USER 'rp_recovery'@'%' IDENTIFIED BY '<STRONG_RANDOM_SECRET>';
GRANT ALL PRIVILEGES ON `rp_restore\_%`.* TO 'rp_recovery'@'%';
GRANT ALL PRIVILEGES ON `rp_vfy\_%`.* TO 'rp_recovery'@'%';
FLUSH PRIVILEGES;
```

> Note the escaped underscore (`\_`) in `` `rp_restore\_%` `` and `` `rp_vfy\_%` ``. An unescaped `_` in MySQL `GRANT` syntax is a single-character wildcard; escaping it binds privileges strictly to schemas prefixed with `rp_restore_` and `rp_vfy_`.

Store the recovery DSN in `/etc/readypackets/secrets/recovery_database_url` (`chmod 0400`, owned by the service/operator user).

---

## 4. Routine Operations (Web Admin & CLI)

### Web Administration (`Admin -> Backups`)
System administrators with fresh step-up MFA can:
- Inspect backup catalog health, storage usage, encryption key IDs, and historical isolated restore/drill summaries.
- Trigger an immediate on-demand encrypted backup (`Run backup now`).
- Trigger cryptographic + manifest + continuity verification (`Verify`). When `RP_RECOVERY_DATABASE_URL` / `RP_RECOVERY_DATABASE_URL_FILE` is configured, verification additionally imports into a temporary `rp_vfy_<token>` scratch database, runs security-state continuity checks, and drops the scratch schema in `finally`.
- Place/release **Legal Holds** on specific backups and manage retention policies (`minKeepCount`, `retentionDays`, `autoPruneEnabled`).

### CLI: On-Demand Backup
```bash
RP_BACKUP_KEY_FILE=/etc/readypackets/secrets/backup_key \
pnpm tsx scripts/ops/backup/run-backup.ts --label "pre-upgrade-snapshot"
```

### CLI: Cryptographic & Scratch-Target Verification
```bash
RP_BACKUP_KEY_FILE=/etc/readypackets/secrets/backup_key \
RP_RECOVERY_DATABASE_URL_FILE=/etc/readypackets/secrets/recovery_database_url \
pnpm tsx scripts/ops/backup/verify-backup.ts --backup-id <BACKUP_PUBLIC_ID>
```

### CLI: Retention Prune (Respects Legal Holds & Last-Known-Good Verified Backup)
```bash
pnpm tsx scripts/ops/backup/prune-backups.ts --dry-run
pnpm tsx scripts/ops/backup/prune-backups.ts
```

---

## 5. Operator CLI Isolated Restore Procedure

> **Items deleted permanently from the Trash (increment 09).**
> - **Backups keep deleted data.** A backup is a copy taken at one moment. A permanent deletion never rewrites existing backups. Data deleted after a backup was taken stays in that backup until the backup expires under the retention above (local pruning) and the remote lifecycle you set for off-site copies. A legal hold on a backup keeps it longer.
> - **A restore brings deleted items back.** Orders and customers deleted permanently after the backup's moment return in the state they had then. The restored `trash_purge_runs` table and audit tables are just as old.
> - **Delete them again before reopening.** Use the audit copy kept outside the database, in your SIEM or syslog destination, to list the `order.purged` and `customer.purged` events recorded after the backup's timestamp. Delete those items again from **Administration → Trash** before you reopen the portal to users.

> **Archive versions and releases (M-P16).**
> - **Restore onto the same or a newer release, never an older one.** The dump carries the schema migrations of the release that wrote it, and an older portal refuses an archive written by a newer one (`ARCHIVE_MALFORMED`), so nothing partial is restored.
> - **Backups made before knowledge attachments were included** (manifest `rp.backup.manifest/1`) still verify and restore. If their database has knowledge article attachments, the result is **completed with the warning `ARCHIVE_MISSING_KNOWLEDGE_OBJECTS`**. The restored copy cannot have those files, so the restore removes those attachments from their articles (in the restored copy only; the live portal is not touched) and the report says how many and lists the affected articles. Upload them again from the articles after cutover. Take a new backup after upgrading so that the attachments are included.
> - **Which archives are affected is not shown in the archive list.** The archive record does not store the manifest version, so the warning appears only when a verification runs with recovery (scratch-restore) credentials configured, or on restore (N-P22). Archives made before upgrading to this release are `/1` archives.
> - This warning is the only one. Any other missing or altered file, and any missing file in a `/2` archive, fails the restore.

Restores **never** overwrite the live database or live object storage directory in place. Instead, `restore-isolated.ts` decrypts and verifies any local or downloaded `.rpbk` archive (even if the live MySQL instance is completely unreachable during full-loss DR) into a brand-new `--target-db` and empty `--target-storage` directory.

### Exact Operator Restore Command

```bash
RP_RECOVERY_DATABASE_URL_FILE=/etc/readypackets/secrets/recovery_database_url \
RP_BACKUP_KEY_FILE=/etc/readypackets/secrets/backup_key \
RP_AUDIT_CHAIN_KEY_FILE=/etc/readypackets/secrets/audit_chain_key \
pnpm tsx scripts/ops/restore/restore-isolated.ts \
  --archive-file <PATH_TO_DOWNLOADED_OR_STORED_.rpbk> \
  --target-db rp_restore_<YYYYMMDD> \
  --target-storage /var/lib/readypackets-recovery/restore-<YYYYMMDD> \
  --confirm "RESTORE <BACKUP_PUBLIC_ID> TO rp_restore_<YYYYMMDD>"
```

### Optional Modes & Flags
- `--mode preserve_continuity` *(default)*:
  - Revokes **100% of sessions** (`auth_sessions`) in the restored target.
  - Deletes/revokes **all outstanding single-use tokens, password-reset tokens, email verification tokens, magic links, MFA challenge tickets, and download tickets (order files, knowledge attachments and file archives, N-P29)** so historic tokens captured in the backup cannot be replayed.
  - Cancels in-flight background job leases (`job_runs`) so restored workers do not double-execute side effects.
    Attempts that already had an **Unknown outcome** when the backup was taken come back as they were. Reconcile them
    one by one in **Administration → Jobs** (`/admin/jobs`); `deploy/upgrade.sh` refuses to upgrade until then (see
    [Upgrading](UPGRADE.md#did-the-upgrade-apply)).
  - Advances TOTP replay watermarks (`assurance_accounts.last_totp_step`) past wall-clock restore time.
  - If `--live-db-url` / `DATABASE_URL` is reachable during a partial recovery or DR drill:
    - Verifies audit hash-chain ancestry (`audit_events` + `audit_chain_epochs`) against the live ledger and seals a new epoch boundary (`RESTORE_CONTINUITY_SEAL`) with a durable `backup.restore_completed` audit event.
    - Reconciles every user account (`users`, `assurance_accounts`, `assurance_passkeys`, `assurance_recovery_codes`, `http_rate_limit_counters`) against live state: suspended/locked/deleted statuses and role demotions carry forward; **any user whose status, role, password, or TOTP secret changed after the backup has their historic backup credential cleared fail-closed (`password_hash = NULL`, `must_change_password = 1`, `totp_secret_enc = NULL`)**; passkeys and recovery codes revoked after the backup are pruned.
  - If the live database is unreachable (catastrophic full-host loss), pass `--offline` to skip live-DB ledger comparison while still enforcing full session revocation, token invalidation, TOTP watermark advancement, Restored-Epoch Audit Sealing, and full HMAC chain verification of the restored audit log.
- `--mode point_in_time_forensic`:
  - Preserves user/account rows for forensic inspection (only available when `--offline` or non-cutover forensic review is intended; still revokes live session/job tokens so a forensic instance cannot hijack active workflows). Never expose a `point_in_time_forensic` target to end-user traffic.

---

## 6. Mandatory Pre-Cutover Operator Checklist

Before re-pointing `DATABASE_URL` and `STORAGE_LOCAL_DIR` in `/etc/readypackets/readypackets.env` to a restored target (`rp_restore_<YYYYMMDD>` and `/var/lib/readypackets-recovery/restore-<YYYYMMDD>`):

1. **Inspect JSON Verification Summary**:
   Confirm `restore-isolated.ts` exited `0` with `"auditChainVerified": true`, `"sessionsRevoked"`, and zero integrity mismatches.
2. **Review Accounts Changed Since Backup (`T_db -> Now`)**:
   - In `preserve_continuity` mode with live DB reachable, accounts whose role, status, password, or MFA changed since `T_db` were automatically quarantined (`must_change_password = 1`, historic `password_hash` / `totp_secret_enc` cleared).
   - In catastrophic `--offline` mode (where live DB state after `T_db` was lost), **manually audit privileged accounts (`system_admin`, `staff`) and recent HR/offboarding tickets** since `T_db`:
     - Suspend or disable any staff or customer account offboarded after `T_db`.
     - Verify role assignments for all `system_admin` and `staff` users.
     - Force password reset and MFA re-enrollment for any account suspected of credential rotation or compromise after `T_db`.
3. **Verify Audit Chain Continuity**:
   Sign in as `system_admin`, navigate to **Admin -> Audit Center**, and run **Verify Chain Integrity** across the restored epoch boundary.
4. **Cut Over Application Configuration**:
   - Stop `readypackets-portal.service` and `readypackets-worker.service`.
   - Provision/grant the live application MySQL user least-privilege DML access to `rp_restore_<YYYYMMDD>` (and revoke write access to the retired schema).
   - Update `DATABASE_URL` and `STORAGE_LOCAL_DIR`, then start `readypackets-portal.service` and `readypackets-worker.service`.
   - Immediately trigger a fresh baseline backup (`run-backup.ts --label "post-restore-baseline"`).

---

## 7. Configuring a 3-2-1 Off-Site Backup Strategy

A complete **3-2-1 backup strategy** keeps **at least three verified copies** of data across **at least two different storage systems** (for example, local host disk plus S3 or Azure Blob) with **at least one verified copy off-site**:

1. **Create and Test Cloud Storage Connections**:
   - Sign in as an administrator, open **Admin -> Storage**, create up to eight backup-capable connections (for example, S3-compatible object storage with Object Lock and Azure Blob Storage with an immutable policy), run **Test connection**, and enable each connection.
2. **Assign Off-Site Backup Destinations**:
   - Open **Admin -> Backups** and configure the **Off-site copies** form:
     - Select the storage connections assigned to backup replication (up to 8).
     - Toggle individual destinations **Active** or **Paused**, add an optional operator retention note (for example, bucket Object Lock / lifecycle policy details), and optionally enable **Copy after verification automatically**.
     - Save with fresh MFA step-up.
   - You can also trigger **Copy now** on any verified backup or **Retry** an individual destination from the backup detail page.
   - The **3-2-1 backup strategy status** card evaluates real verified local + digest-verified off-site copies within the configured freshness window — configuration alone never marks a condition as met.
3. **Key Separation & Non-Deletion Rules (Critical)**:
   - **Only verified encrypted `.rpbk` archives leave the host.** Every upload verifies both `verificationStatus = verified` and the `RPBK0001` wire header before streaming bytes to the remote adapter.
   - **The backup encryption key (`RP_BACKUP_KEY_FILE`, `/etc/readypackets/secrets/rp_backup_key`) NEVER leaves the host.** Store an independent offline copy of `rp_backup_key` and `rp_audit_chain_key` in a separate password vault, HSM, or sealed offline recovery kit on a different failure domain from both the portal host and the cloud bucket — without `rp_backup_key`, off-site `.rpbk` archives cannot be decrypted after full host loss.
   - **ReadyPackets never deletes remote copies automatically.** Local retention pruning only removes local disk copies; enforce remote lifecycle expiration and ransomware immutability (S3 Object Lock / Azure Immutable Storage) directly in your cloud storage provider.
4. **Restoring from an Off-Site `.rpbk` Copy**:
   - Download the `<BACKUP_PUBLIC_ID>.rpbk` object from your cloud bucket (`backups/<YYYY>/<MM>/<BACKUP_PUBLIC_ID>.rpbk`) onto your recovery host and pass `--archive-file` to `restore-isolated.js` (or `restore-isolated.ts` in source checkouts) together with your separately stored `rp_backup_key` and `rp_audit_chain_key`.

