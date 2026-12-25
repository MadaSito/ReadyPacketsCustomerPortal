/**
 * Increment 24 (contract C10.2; review M1, M4): configuration-import hook for the off-site backup policy.
 * Owner: backup maintainer. Registered by `createBackupModule`.
 *
 * The policy names storage connections by public id. Storage connections and their `backups` assignment are not
 * carried by a configuration file (C9), so the hook only accepts a policy whose destination ids exist on this
 * server (else `INVALID_VALUE`), never changes the assignment, keeps this server's `lastPolicyUnmetSignaled`, and
 * recomputes the off-host flag exactly as the owner page does. Capability: `backup.retention.manage` and
 * `storage.manage`, each checked live in the transaction (M4).
 */
import { inArray } from "drizzle-orm";
import { roleHasCapability } from "../../../shared/capabilities.js";
import type { ModuleDeps } from "../../container.js";
import { validation } from "../../core/errors.js";
import type { Tx } from "../../core/types.js";
import type { ConfigHookIncoming, ConfigImportHook } from "../platform/configImportHooks.js";
import { readSetting, writeSetting } from "../platform/index.js";
import { storageAssignments, storageConnections } from "../storage/schema.js";
import { assertBackupActorInTx } from "./actorGuard.js";
import { BACKUP_OFFHOST_ENABLED, BACKUP_OFFSITE_POLICY, type StoredBackupOffsitePolicy } from "./settings.js";

export function createBackupConfigImportHook(deps: ModuleDeps): ConfigImportHook {
  async function plan(tx: Tx, incoming: ConfigHookIncoming) {
    const file = incoming.get(BACKUP_OFFSITE_POLICY.key) as StoredBackupOffsitePolicy | undefined;
    const existing = await readSetting(deps.settings, BACKUP_OFFSITE_POLICY, tx);
    const next: StoredBackupOffsitePolicy = { ...(file ?? existing), lastPolicyUnmetSignaled: existing.lastPolicyUnmetSignaled ?? false };
    const ids = Object.keys(next.destinations);
    const found = ids.length === 0
      ? new Set<string>()
      : new Set((await tx.select({ id: storageConnections.publicId }).from(storageConnections).where(inArray(storageConnections.publicId, ids))).map((r) => r.id));
    const valid = ids.every((id) => found.has(id));
    const [assignment] = await tx.select({ ids: storageAssignments.connectionPublicIds }).from(storageAssignments).where(inArray(storageAssignments.purpose, ["backups"]));
    const assigned = assignment?.ids ?? [];
    const enabledCount = assigned.filter((id) => next.destinations[id]?.enabled !== false).length;
    return { next, valid, assignedCount: assigned.length, enabledCount };
  }

  return {
    id: "backup_offsite",
    keys: [BACKUP_OFFSITE_POLICY.key],
    watch: [BACKUP_OFFSITE_POLICY.key, BACKUP_OFFHOST_ENABLED.key],
    capability: "backup.retention.manage and storage.manage",
    hasCapability: (role) => roleHasCapability(role, "backup.retention.manage") && roleHasCapability(role, "storage.manage"),
    async preview(tx, _actor, incoming) {
      const p = await plan(tx, incoming);
      return {
        rejected: p.valid ? [] : [{ key: BACKUP_OFFSITE_POLICY.key, reason: "INVALID_VALUE" as const }],
        consequences: {
          [BACKUP_OFFSITE_POLICY.key]: "Changes off-site backup copies. Which storage connections receive backups stays as set on this server.",
        },
        reenter: [],
      };
    },
    async apply(tx, actor, incoming) {
      await assertBackupActorInTx(deps.services, deps.clock, actor, "backup.retention.manage", tx);
      await assertBackupActorInTx(deps.services, deps.clock, actor, "storage.manage", tx);
      const p = await plan(tx, incoming);
      if (!p.valid) throw validation("IMPORT_HAS_REJECTIONS", "The off-site backup policy names storage connections that do not exist here. Nothing was changed.");
      await writeSetting(deps.settings, BACKUP_OFFSITE_POLICY, p.next, tx);
      await deps.settings.set(BACKUP_OFFHOST_ENABLED.key, p.next.autoCopyAfterVerify && p.enabledCount > 0, tx);
      await deps.audit.record(
        {
          category: "backup",
          eventName: "backup.offsite_policy.updated",
          action: "configure",
          outcome: "completed",
          severity: "INFO",
          actor: { userId: actor.userId, role: actor.role },
          resource: { type: "backup_policy" },
          safeCounts: { assigned_destinations: p.assignedCount, enabled_destinations: p.enabledCount, window_days: p.next.windowDays },
          attributes: { auto_copy_after_verify: p.next.autoCopyAfterVerify },
        },
        tx,
      );
    },
  };
}
