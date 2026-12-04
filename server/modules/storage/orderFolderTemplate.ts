import { and, asc, desc, eq, inArray, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { roleHasCapability } from "../../../shared/capabilities.js";
import {
  flattenOrderFolderTemplate, ORDER_FOLDER_NAME_MAX, ORDER_FOLDER_TEMPLATE_ISSUES, ORDER_FOLDER_TEMPLATE_MAX_DEPTH,
  ORDER_FOLDER_TEMPLATE_MAX_FOLDERS, orderFolderTemplateSchema,
} from "../../../shared/orderFolderTemplate.js";
import type { ModuleDeps } from "../../container.js";
import { conflict, DomainError, forbidden, validation } from "../../core/errors.js";
import type { DbOrTx, SessionPrincipal } from "../../core/types.js";
import { encodeDrivePath, parseSiteUrl } from "./adapters/graphDriveUrls.js";
import { assertCurrentStorageAdmin, assertLiveStorageCapability } from "./authz.js";
import type { StorageConnectionView } from "./contracts.js";
import { isManagedFileSyncTargetEnabled } from "./managedFileSync.js";
import { storageAssignments, storageConnections, storageOrderFolderTemplates as templates } from "./schema.js";
import { storagePublicId } from "./validation.js";

type Connection = typeof storageConnections.$inferSelect;
const MAX_EXTRAS = 5;
const MAX_VERSIONS = 50;
const limits = {
  maxDepth: ORDER_FOLDER_TEMPLATE_MAX_DEPTH,
  maxFolders: ORDER_FOLDER_TEMPLATE_MAX_FOLDERS,
  maxNameLength: ORDER_FOLDER_NAME_MAX,
  maxExtraDestinations: MAX_EXTRAS,
} as const;
export const isMicrosoft = (row: Connection): row is Connection & { kind: "sharepoint" | "onedrive" } =>
  row.kind === "sharepoint" || row.kind === "onedrive";
// Parse the bounded tree inside the authenticated service, so every invalid tree has a stable domain code.
export const saveOrderFolderTemplateInput = z.strictObject({
  expectedVersion: z.number().int().min(0).max(0xffffffff),
  folders: z.unknown(),
  extraConnectionPublicIds: z.array(storagePublicId).max(MAX_EXTRAS),
  expectedExtraDestinationVersions: z.array(z.strictObject({
    connectionPublicId: storagePublicId,
    destinationVersion: z.number().int().min(1).max(0xffffffff),
  })).max(MAX_EXTRAS).default([]),
});

export async function currentOrderFolderTemplate(tx: DbOrTx) {
  const [row] = await tx.select().from(templates).orderBy(desc(templates.version)).limit(1);
  return row;
}

export function orderFilesAssignmentJoin() {
  return and(eq(storageAssignments.purpose, "order_files"),
    sql`JSON_CONTAINS(${storageAssignments.connectionPublicIds}, JSON_QUOTE(${storageConnections.publicId}))`);
}
/** Receipts and other workspace copies cannot share a Graph drive. Project this in the connection snapshot. */
export function receiptDriveConflict() {
  return sql<boolean>`EXISTS(SELECT 1 FROM storage_connections receipt
    WHERE receipt.file_sync_mode = 'receipts'
    AND JSON_EXTRACT(receipt.config, '$.driveId') = JSON_EXTRACT(${storageConnections.config}, '$.driveId'))`.mapWith(Boolean);
}

export function isFolderDuplicateKey(error: unknown) {
  for (let cause = error, depth = 0; depth < 3 && cause && typeof cause === "object"; depth += 1) {
    const record = cause as { code?: string; errno?: number; cause?: unknown };
    if (record.code === "ER_DUP_ENTRY" || record.errno === 1062) return true;
    cause = record.cause;
  }
  return false;
}

const changed = () => conflict("ORDER_FOLDER_TEMPLATE_CHANGED", "The default folders changed. Reload them and try again.");
const invalidDestination = () => validation("ORDER_FOLDER_TEMPLATE_DESTINATION_INVALID", "Select an enabled Microsoft 365 connection for order folders.");
const destinationChanged = () => conflict("ORDER_FOLDER_TEMPLATE_DESTINATION_CHANGED", "An order folder destination changed. Reload and review it before approving.");
const issueCodes = new Set<string>(ORDER_FOLDER_TEMPLATE_ISSUES);
function checkedTemplate(folders: unknown) {
  const template = orderFolderTemplateSchema.safeParse({ folders });
  if (!template.success) {
    const issues = template.error.issues.slice(0, ORDER_FOLDER_TEMPLATE_MAX_FOLDERS).map((issue) => {
      const path = issue.path.filter((segment): segment is number => typeof segment === "number").join(".");
      const code = issueCodes.has(issue.message) ? issue.message
        : issue.code === "too_big" ? (issue.path.at(-1) === "name" ? "NAME_TOO_LONG" : "TOO_MANY")
          : "NAME_INVALID_CHARACTER";
      return `${path}:${code}`;
    });
    throw validation("ORDER_FOLDER_TEMPLATE_INVALID", "One or more default folders are invalid.", { issues });
  }
  return template.data;
}

/** Allowlisted display fields from the existing admin connection view, never provider IDs or credentials. */
function destinationSummary({ kind, config }: StorageConnectionView) {
  const display = (value: unknown, fallback = "Not recorded") => typeof value === "string" && value.trim() ? value : fallback;
  const drive = display(config.driveName);
  const root = { label: "Root folder", value: display(config.rootFolderPath, "Drive root") };
  if (kind === "sharepoint") {
    // Drop page paths, query strings and fragments; a pasted URL could contain a signed sharing parameter.
    const site = typeof config.siteUrl === "string" ? parseSiteUrl(config.siteUrl) : null;
    const path = site?.serverRelativePath ? `/${encodeDrivePath(site.serverRelativePath.split("/"))}` : "";
    return { lines: [
      { label: "Site", value: site ? `https://${site.hostname}${path}` : "Not recorded" },
      { label: "Library", value: drive }, root,
    ] };
  }
  return { lines: [{ label: "Account", value: display(config.userPrincipalName) }, { label: "Drive", value: drive }, root] };
}

export function createOrderFolderTemplate(
  deps: ModuleDeps,
  eligibleOrderFiles: (row: Connection, receiptConflict: boolean) => boolean,
  viewConnection: (row: Connection) => StorageConnectionView,
) {
  const { audit, clock, db, services } = deps;
  return {
    get(principal: SessionPrincipal) {
      return db.transaction(async (tx) => {
        await assertLiveStorageCapability(deps, principal, tx);
        const row = await currentOrderFolderTemplate(tx);
        const creator = row ? await services.identity.getUser(row.createdByUserId, { tx }) : null;
        const approved = new Map(row?.extraDestinations.map((x) => [x.connectionPublicId, x.destinationVersion]));
        const candidates = await tx.select({ connection: storageConnections, assignment: storageAssignments.purpose, receiptConflict: receiptDriveConflict() })
          .from(storageConnections).leftJoin(storageAssignments, orderFilesAssignmentJoin())
          .where(inArray(storageConnections.kind, ["sharepoint", "onedrive"]))
          .orderBy(asc(storageConnections.name), asc(storageConnections.publicId));
        const connections = candidates.flatMap(({ connection, assignment, receiptConflict }) => {
          if (!isMicrosoft(connection)) return [];
          const usedFor: ("order_files" | "phase_files")[] = [];
          if (assignment) usedFor.push("order_files");
          if (isManagedFileSyncTargetEnabled(connection, "phase_files")) usedFor.push("phase_files");
          const eligible = eligibleOrderFiles(connection, receiptConflict);
          const approvedVersion = approved.get(connection.publicId);
          const selectable = eligible && !assignment;
          return [{ publicId: connection.publicId, name: connection.name, kind: connection.kind,
            destinationVersion: connection.destinationVersion,
            destinationSummary: selectable || approvedVersion !== undefined ? destinationSummary(viewConnection(connection)) : null,
            enabled: connection.enabled, usedFor, selectable,
            needsReapproval: approvedVersion !== undefined && (!eligible || approvedVersion !== connection.destinationVersion) }];
        });
        return { version: row?.version ?? 0, folders: row?.template.folders ?? [], extraConnectionPublicIds: [...approved.keys()],
          folderCount: row?.folderCount ?? 0, updatedAt: row?.createdAt.toISOString() ?? null, updatedByName: creator?.name ?? null, connections, limits };
      }, { isolationLevel: "read committed" });
    },
    save(principal: SessionPrincipal, input: z.infer<typeof saveOrderFolderTemplateInput>, correlationId: string) {
      return db.transaction(async (tx) => {
        await assertCurrentStorageAdmin(deps, principal, tx);
        const template = checkedTemplate(input.folders);
        const expected = new Map(input.expectedExtraDestinationVersions.map((row) => [row.connectionPublicId, row.destinationVersion]));
        if (new Set(input.extraConnectionPublicIds).size !== input.extraConnectionPublicIds.length ||
            expected.size !== input.expectedExtraDestinationVersions.length || expected.size !== input.extraConnectionPublicIds.length ||
            input.extraConnectionPublicIds.some((id) => !expected.has(id))) {
          throw invalidDestination();
        }
        const current = await currentOrderFolderTemplate(tx);
        if ((current?.version ?? 0) !== input.expectedVersion) throw changed();
        const rows = input.extraConnectionPublicIds.length
          ? await tx.select({ connection: storageConnections, receiptConflict: receiptDriveConflict() })
            .from(storageConnections).where(inArray(storageConnections.publicId, input.extraConnectionPublicIds))
            .orderBy(asc(storageConnections.publicId)).for("share")
          : [];
        if (rows.length !== input.extraConnectionPublicIds.length) throw invalidDestination();
        if (rows.some(({ connection }) => expected.get(connection.publicId) !== connection.destinationVersion)) throw destinationChanged();
        if (rows.some(({ connection, receiptConflict }) => !isMicrosoft(connection) || !eligibleOrderFiles(connection, receiptConflict))) {
          throw invalidDestination();
        }
        const extraDestinations = rows.map(({ connection }) =>
          ({ connectionPublicId: connection.publicId, destinationVersion: connection.destinationVersion }));
        const currentTemplate = current?.template ?? { folders: [] };
        const currentExtras = current?.extraDestinations ?? [];
        if (JSON.stringify(template) === JSON.stringify(currentTemplate) &&
            extraDestinations.length === currentExtras.length &&
            extraDestinations.every((approval) => currentExtras.some((x) =>
              x.connectionPublicId === approval.connectionPublicId && x.destinationVersion === approval.destinationVersion))) {
          return { version: current?.version ?? 0, changed: false };
        }
        if (input.expectedVersion === 0xffffffff) throw conflict("ORDER_FOLDER_TEMPLATE_VERSION_LIMIT", "The default folder version limit was reached.");
        const version = input.expectedVersion + 1;
        const nextPaths = new Set(flattenOrderFolderTemplate(template).map((path) => JSON.stringify(path)));
        const previousPaths = new Set(current ? flattenOrderFolderTemplate(current.template).map((path) => JSON.stringify(path)) : []);
        try {
          await tx.insert(templates).values({ version, template, extraDestinations,
            folderCount: nextPaths.size, createdByUserId: principal.userId, createdAt: clock.now() });
        } catch (error) {
          if (isFolderDuplicateKey(error)) throw changed();
          // A Drizzle error includes bound parameters, including the folder names.
          throw new DomainError("UNAVAILABLE", "ORDER_FOLDER_TEMPLATE_WRITE_FAILED", "The default folders could not be saved.");
        }
        if (version > MAX_VERSIONS) await tx.delete(templates).where(lte(templates.version, version - MAX_VERSIONS));
        await audit.record({
          eventName: "storage.order_folder_template.updated", category: "integration", action: "update", outcome: "completed", severity: "INFO",
          actor: { role: principal.role, userId: principal.userId }, resource: { type: "storage_order_folder_template", id: version },
          correlationId, safeCounts: { version, folders: nextPaths.size, extra_destinations: input.extraConnectionPublicIds.length,
            added: [...nextPaths].filter((path) => !previousPaths.has(path)).length, removed: [...previousPaths].filter((path) => !nextPaths.has(path)).length },
        }, tx);
        return { version, changed: true };
      }, { isolationLevel: "read committed" });
    },
    workflowFolders(principal: SessionPrincipal) {
      return db.transaction(async (tx) => {
        await assertLiveStorageCapability(deps, principal, tx);
        if (!roleHasCapability(principal.role, "workflows.manage")) throw forbidden("CAPABILITY_NOT_GRANTED");
        return services.orders.listWorkflowFolderSummaries(tx);
      }, { isolationLevel: "read committed" });
    },
  };
}
