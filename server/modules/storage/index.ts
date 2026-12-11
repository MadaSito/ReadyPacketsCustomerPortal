import { and, asc, count, eq, gt, inArray, isNotNull, or } from "drizzle-orm";
import type { z } from "zod";
import { isResolvedOrderFileFolder, resolveOrderFileFolder } from "../../../shared/orderFileFolder.js";
import { managedPhaseKeysOf, ORDER_FOLDER_PLAN_MAX, orderFolderBaseOf, resolveOrderFolderPlan, routeAOrderAnchorOk, type OrderFolderPlan } from "../../../shared/orderFolderPlan.js";
import { flattenOrderFolderTemplate, orderFolderNameKey } from "../../../shared/orderFolderTemplate.js";
import type { ModuleDeps } from "../../container.js";
import { conflict, DomainError, notFound, validation } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import type { AuditEventInput, DbOrTx, SessionPrincipal, Tx } from "../../core/types.js";
import { azureBlobAdapter } from "./adapters/azureBlob.js";
import { splitRootFolderPath } from "./adapters/graphDriveUrls.js";
import { s3Adapter } from "./adapters/s3.js";
import { assertCurrentStorageAdmin, assertStorageAdmin } from "./authz.js";
import "./automation.js";
import type {
  StorageAdapter, StorageAdapterDefinition, StorageConfig, StorageConnectionView, StorageCredentials,
  StorageModule, StorageProviderKind, StoragePurpose, StorageTestResult,
} from "./contracts.js";
import { StorageAdapterError } from "./contracts.js";
import { copyLogHealth, createCopyLogService } from "./copyLog.js";
import {
  classifyInactiveConnectionReason,
  isStorageConnectionAuthenticated,
  registerFileCopies,
} from "./fileCopies.js";
import { createManagedFileSync, isManagedFileSyncTargetEnabled } from "./managedFileSync.js";
import { createRootLayoutSwitch } from "./rootLayout.js";
import { createOrderCopies } from "./orderCopies.js";
import { resolveOrderStorageCustomerRef } from "./orderCustomerRef.js";
import { createOrderFolderTemplate, currentOrderFolderTemplate, isMicrosoft, orderFilesAssignmentJoin, receiptDriveConflict } from "./orderFolderTemplate.js";
import { createOrderFolderLinks } from "./orderFolderLinks.js";
import { createOrderFolders, type OrderFolderDestination, type OrderFolderResolver } from "./orderFolders.js";
import { createBulkOrderFolders } from "./orderFoldersBulk.js";
import { storageAssignments, storageConnections } from "./schema.js";
import { createTrashCopies } from "./trashCopies.js";
import { copyMetadata, storageAssignment, storageCreate, storageGet, storageList, storagePublicId, storageTest, storageUpdate } from "./validation.js";

export type { StorageModule } from "./contracts.js";

type Row = typeof storageConnections.$inferSelect;
type Definition = Pick<StorageAdapterDefinition, "purposes"> & {
  parseConfig(value: unknown): StorageConfig;
  parseCredentials(value: unknown): StorageCredentials;
  instantiate(row: Row, credentials: StorageCredentials): StorageAdapter;
};
const knownTestCodes = new Set(["OK", "NOT_CONFIGURED", "AUTH_FAILED", "DESTINATION_NOT_FOUND",
  "DESTINATION_DENIED", "EGRESS_DENIED", "RATE_LIMITED", "PROVIDER_UNAVAILABLE"]);
const aad = (publicId: string) => `storage_connections.credentials_enc:${publicId}`;
const assignmentView = (purpose: StoragePurpose, ids: string[]) =>
  ids.map((connectionPublicId) => ({ purpose, connectionPublicId }));
const view = (row: Row): StorageConnectionView => ({
  publicId: row.publicId, kind: row.kind, name: row.name, config: row.config, enabled: row.enabled,
  credentialsConfigured: !!row.credentialsEnc, oauthConnected: row.oauthConnected, version: row.version,
  lastTest: row.lastTestAt && row.lastTestCode ? {
    ok: row.lastTestCode === "OK", code: row.lastTestCode, checkedAt: row.lastTestAt,
  } : null,
  createdAt: row.createdAt, updatedAt: row.updatedAt,
});
const equalConfig = (a: StorageConfig, b: StorageConfig) =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([key, value]) => b[key] === value);
const oauthKind = (kind: StorageProviderKind) => kind === "dropbox" || kind === "google_drive";

function checked<T>(schema: z.ZodType<T>, value: unknown, code = "STORAGE_INVALID_INPUT"): T {
  const result = schema.safeParse(value);
  if (!result.success) throw validation(code, "Check the storage connection fields and try again.");
  return result.data;
}

function safeTest(result: StorageTestResult): StorageTestResult {
  return knownTestCodes.has(result.code) && result.ok === (result.code === "OK") ? result :
    { ok: false, code: "PROVIDER_UNAVAILABLE" };
}

export function createStorageModule(deps: ModuleDeps): StorageModule {
  const { db, crypto, audit, clock } = deps;
  const providers = new Map<StorageProviderKind, Definition>();

  function provider(kind: StorageProviderKind): Definition {
    const def = providers.get(kind);
    if (!def) throw new DomainError("NOT_CONFIGURED", "STORAGE_ADAPTER_UNAVAILABLE", "This storage provider is not available.");
    return def;
  }

  async function find(publicId: string, handle: DbOrTx, lock = false): Promise<Row> {
    const query = handle.select().from(storageConnections).where(eq(storageConnections.publicId, publicId)).limit(1);
    const [row] = await (lock ? query.for("update") : query);
    if (!row) throw notFound("STORAGE_CONNECTION_NOT_FOUND");
    return row;
  }

  function checkVersion(row: Row, version: number) {
    if (row.version !== version) throw conflict("STORAGE_CONNECTION_CHANGED", "The connection changed. Reload before trying again.");
  }

  function secret(row: Row, def = provider(row.kind)): StorageCredentials | null {
    return row.credentialsEnc ? def.parseCredentials(JSON.parse(crypto.decrypt(row.credentialsEnc, aad(row.publicId)))) : null;
  }

  async function admin<T>(principal: SessionPrincipal, fn: (tx: Tx) => Promise<T>, tx?: Tx): Promise<T> {
    try {
      const execute = async (handle: Tx) => {
        await assertCurrentStorageAdmin(deps, principal, handle);
        return fn(handle);
      };
      return await (tx ? execute(tx) : db.transaction(execute));
    } catch (error) {
      if (!tx && error instanceof DomainError &&
          ["FORBIDDEN", "UNAUTHENTICATED", "REMEDIATION_REQUIRED", "STEP_UP_REQUIRED"].includes(error.code)) {
        await audit.record({
          category: "security", eventName: "storage.admin.denied", action: "access", outcome: "denied",
          actor: { userId: principal.userId, role: principal.role }, reasonCode: error.reasonCode,
        });
      }
      throw error;
    }
  }

  function adminEvent(principal: SessionPrincipal, eventName: string, action: string, publicId?: string): AuditEventInput {
    return { category: "integration", eventName, action, outcome: "completed",
      actor: { userId: principal.userId, role: principal.role },
      resource: publicId ? { type: "storage_connection", publicId } : { type: "storage_assignment" } };
  }

  async function activeRows(purpose: StoragePurpose, handle: DbOrTx): Promise<Row[]> {
    const [assignment] = await handle.select().from(storageAssignments).where(eq(storageAssignments.purpose, purpose));
    if (!assignment?.connectionPublicIds.length) return [];
    const rows = await handle.select().from(storageConnections).where(and(eq(storageConnections.enabled, true),
      inArray(storageConnections.publicId, assignment.connectionPublicIds))).orderBy(asc(storageConnections.publicId));
    return rows.filter((row) => activeForPurpose(row, purpose));
  }

  const canAssignPurpose = (row: Row, purpose: StoragePurpose, receiptConflict = false) =>
    row.fileSyncMode !== "receipts" && !receiptConflict && providers.get(row.kind)?.purposes.includes(purpose) === true;
  const activeForPurpose = (row: Row, purpose: StoragePurpose, receiptConflict = false) =>
    row.enabled && canAssignPurpose(row, purpose, receiptConflict);

  async function assigned(purpose: StoragePurpose, publicId: string, tx: Tx, generation?: number): Promise<Row> {
    // Lock assignment before connection; assignment updates use the same order.
    const [assignment] = await tx.select().from(storageAssignments).where(eq(storageAssignments.purpose, purpose)).for("update");
    if (!assignment?.connectionPublicIds.includes(publicId)) throw notFound("STORAGE_ASSIGNMENT_INACTIVE");
    const row = await find(publicId, tx, true);
    if (!activeForPurpose(row, purpose) ||
        (generation !== undefined && row.destinationVersion !== generation)) {
      throw notFound("STORAGE_ASSIGNMENT_INACTIVE");
    }
    return row;
  }

  async function update(principal: SessionPrincipal, raw: Parameters<StorageModule["connections"]["update"]>[1], tx?: Tx) {
    const input = checked(storageUpdate, raw);
    return admin(principal, async (handle) => {
      const row = await find(input.publicId, handle, true);
      checkVersion(row, input.expectedVersion);
      const def = provider(row.kind);
      const config = input.config === undefined ? row.config : def.parseConfig(input.config);
      const configChanged = !equalConfig(config, row.config);
      if (configChanged && (row.oauthConnected || (row.credentialsEnc && input.credentials === undefined))) {
        throw conflict("STORAGE_CREDENTIAL_REPLACEMENT_REQUIRED", "Disconnect OAuth or explicitly replace or clear credentials before changing the destination.");
      }
      if (input.credentials !== undefined && row.oauthConnected && !tx) {
        throw conflict("STORAGE_OAUTH_DISCONNECT_REQUIRED", "Disconnect OAuth before editing its credentials.");
      }
      const replacement = input.credentials ? def.parseCredentials(input.credentials) : input.credentials;
      if (replacement?.refreshToken && (!tx || !oauthKind(row.kind))) {
        throw validation("STORAGE_OAUTH_REQUIRED", "Connect this provider through its consent flow.");
      }
      const changedAuth = configChanged || replacement !== undefined;
      if (input.enabled && (changedAuth || row.lastTestCode !== "OK" || !row.credentialsEnc)) {
        throw conflict("STORAGE_TEST_REQUIRED", "Test this configuration successfully before enabling it.");
      }
      const now = clock.now();
      await handle.update(storageConnections).set({
        name: input.name ?? row.name, config, enabled: changedAuth ? false : input.enabled ?? row.enabled,
        credentialsEnc: replacement === undefined ? row.credentialsEnc :
          replacement === null ? null : crypto.encrypt(JSON.stringify(replacement), aad(row.publicId)),
        oauthConnected: replacement === undefined ? row.oauthConnected : Boolean(replacement?.refreshToken),
        version: row.version + 1,
        destinationVersion: changedAuth ? row.destinationVersion + 1 : row.destinationVersion,
        lastTestAt: changedAuth ? null : row.lastTestAt,
        lastTestCode: changedAuth ? null : row.lastTestCode,
        fileSyncMode: changedAuth ? null : row.fileSyncMode,
        fileSyncWriteTestVersion: changedAuth ? null : row.fileSyncWriteTestVersion,
        updatedAt: now,
      }).where(eq(storageConnections.id, row.id));
      await audit.record(adminEvent(principal, changedAuth ? "storage.connection.configuration_changed" : "storage.connection.updated",
        "update", row.publicId), handle);
      return view(await find(row.publicId, handle));
    }, tx);
  }

  const configuredAdapter = (row: Row) => {
    const credentials = secret(row);
    if (!credentials) throw notFound("STORAGE_FILE_SYNC_TARGET_INACTIVE");
    return provider(row.kind).instantiate(row, credentials);
  };
  const fileSync = createManagedFileSync(deps, configuredAdapter);
  const rootLayout = createRootLayoutSwitch(deps, fileSync.liveRoot);
  const orderFolderTemplate = createOrderFolderTemplate(deps, (row, receiptConflict) => activeForPurpose(row, "order_files", receiptConflict), view);
  const resolveOrderFolders: OrderFolderResolver = async (orderPublicId, tx, freeze, pinnedTemplate, probe) => {
    const orders = deps.services.orders;
    const order = await orders.getOrderRefByPublicId(orderPublicId, tx);
    if (!order) return null;
    const source = await orders.getOrderFolderPlanSource({ orderPublicId }, tx);
    if (!source) return null;
    const template = pinnedTemplate === undefined ? await currentOrderFolderTemplate(tx) : pinnedTemplate;
    const templatePaths = template ? flattenOrderFolderTemplate(template.template) : [];
    const approvals = new Map(template?.extraDestinations.map((x) => [x.connectionPublicId, x.destinationVersion]));
    const managedIds = source.format === 3 ? [...new Set(source.phases.flatMap((phase) => phase.fileSync))] : [];
    const additionalIds = [...new Set([...managedIds, ...approvals.keys()])];
    // Take one current snapshot of assignment membership, enabled state, and destination version.
    // Separate READ COMMITTED statements can otherwise combine a removed assignment with a newly enabled connection.
    const candidates = await tx.select({ connection: storageConnections, assignment: storageAssignments.purpose, receiptConflict: receiptDriveConflict() })
      .from(storageConnections)
      .leftJoin(storageAssignments, orderFilesAssignmentJoin())
      .where(and(eq(storageConnections.enabled, true), inArray(storageConnections.kind, ["sharepoint", "onedrive"]),
        or(isNotNull(storageAssignments.purpose), additionalIds.length ? inArray(storageConnections.publicId, additionalIds) : undefined)));
    const routeA = candidates.filter(({ assignment }) => assignment === "order_files")
      .map(({ connection }) => connection).filter(isMicrosoft).filter((row) => providers.get(row.kind)?.purposes.includes("order_files"));
    const extra = candidates.filter(({ assignment, connection, receiptConflict }) => !assignment &&
      approvals.get(connection.publicId) === connection.destinationVersion && activeForPurpose(connection, "order_files", receiptConflict))
      .map(({ connection }) => connection).filter(isMicrosoft);
    const selected = new Set(managedIds);
    const routeB = candidates.map(({ connection }) => connection).filter(isMicrosoft)
      .filter((row) => selected.has(row.publicId) && providers.has(row.kind) && isManagedFileSyncTargetEnabled(row, "phase_files"));
    if (!routeA.length && !routeB.length && !extra.length) return [];
    // Increment 19 (R10): which destinations apply although no order path can be built.
    const noPath = () => {
      if (probe) probe.noPath = [...routeA.map((connection) => ({ connection, route: "order_files" as const })),
        ...routeB.map((connection) => ({ connection, route: "phase_files" as const })),
        ...extra.map((connection) => ({ connection, route: "order_folders" as const }))];
    };
    const owner = await deps.services.identity.getUser(order.ownerUserId, { tx });
    if (!owner || owner.status !== "active") {
      noPath();
      return null;
    }
    const customerRef = await resolveOrderStorageCustomerRef(
      deps.services.identity,
      owner,
      { orderPublicId, refHistoryId: order.ownerRefHistoryId, createdAt: order.createdAt },
      { tx, logger: deps.logger },
    );
    if (!customerRef) {
      noPath();
      return [];
    }
    const rootInput = { orderPublicId, orderReference: order.reference, customerReference: customerRef, ownerUserId: owner.id };
    // Increment 18 (R17/R18): one layout for plan, copies and retries. Frozen roots keep their layout; a missing
    // root uses the customer ID layout. Null (R26: the customer ID is not a usable folder name) ⇒ no folders.
    const frozen = source.format === 3 ? await fileSync.getRoot(rootInput, tx, freeze && routeB.length > 0, freeze) : null;
    const hasRow = frozen !== null;
    const live = frozen ?? await fileSync.liveRoot(rootInput, tx);
    if (!live) {
      noPath();
      return [];
    }
    const root = live;
    const values = { customer_ref: customerRef, order_ref: order.reference,
      order_name: order.name, customer_folder: root.customer, order_number: root.order, managed_root: root.segments };
    // R19: route A creates no phase folders for phases whose files go to route B.
    const phaseFilesIds = new Set(routeB.map((row) => row.publicId));
    const managedPhaseKeys = managedPhaseKeysOf(source, (id) => phaseFilesIds.has(id));
    let extraRoot: string[] | null = null;
    if (routeAOrderAnchorOk(source, values)) {
      try {
        extraRoot = resolveOrderFileFolder(orderFolderBaseOf(source.template).segments.join("/"),
          { ...values, phase: "", slot: "", yyyy: "", mm: "" });
      } catch {
        // An invalid workflow base never authorizes a path on an extra library.
      }
    }
    // Increment 19 (R6): the order anchor, the same for route A and folder-only libraries.
    const orderAnchor = extraRoot && extraRoot.length > 0 && isResolvedOrderFileFolder(extraRoot) ? extraRoot : null;
    const keyOf = (path: readonly string[]) => path.map(orderFolderNameKey).join("/");
    const legacyKeyOf = (path: readonly string[]) => path.join("/").toLowerCase();
    const shallowFirst = (a: string[], b: string[]) => a.length - b.length || a.join("/").localeCompare(b.join("/"));
    const configRootOf = (connection: OrderFolderDestination["connection"]) => {
      const path = connection.config.rootFolderPath;
      return typeof path === "string" ? splitRootFolderPath(path) ?? [] : [];
    };
    // `plan` is filtered for route A (R19); `full` keeps every phase for folder-only libraries ("Where folders are
    // created"): the administrator chose them to hold the complete order skeleton, and no files go there.
    function collect(plan: OrderFolderPlan, full: OrderFolderPlan, withTemplate: boolean) {
      const destinations = new Map<string, OrderFolderDestination>();
      const add = (connection: OrderFolderDestination["connection"], route: OrderFolderDestination["route"],
        templateBase: OrderFolderDestination["templateBase"], paths: string[][], skipped: number) => {
        const current = destinations.get(connection.publicId) ?? { connection, route, templateBase, paths: [], skippedInvalid: 0 };
        const pathKey = current.route === "order_folders" ? keyOf : legacyKeyOf;
        const known = new Set(current.paths.map(pathKey));
        const configRoot = route === "order_folders" ? configRootOf(connection) : [];
        current.skippedInvalid += skipped;
        for (const path of paths) {
          if (!isResolvedOrderFileFolder(path) || (route === "order_folders" &&
            (!extraRoot || extraRoot.length > path.length || orderFolderNameKey(path[0]!) === "forms" ||
              [...configRoot, ...path].join("/").length > 320 ||
              extraRoot.some((segment, i) => segment !== path[i])))) {
            current.skippedInvalid += 1;
            continue;
          }
          const key = pathKey(path);
          if (known.has(key)) continue;
          known.add(key);
          current.paths.push(path);
        }
        destinations.set(connection.publicId, current);
      };
      for (const connection of routeA) add(connection, "order_files", plan.templateBase, plan.orderFiles, plan.orderFilesSkippedInvalid);
      for (const connection of extra) add(connection, "order_folders", extraRoot ? full.templateBase : "missing",
        full.orderFiles, full.orderFilesSkippedInvalid);
      for (const connection of routeB) {
        const managed = plan.managed.find((entry) => entry.connectionPublicId === connection.publicId);
        if (managed) add(connection, "phase_files", withTemplate ? "ok" : "not_applicable",
          hasRow ? managed.paths.map((path) => [...root.segments, ...path]) : [],
          managed.skippedInvalid + (hasRow ? 0 : managed.paths.length));
      }
      return destinations;
    }
    // Keep legacy folders and their priority in the existing budget. Add new template paths afterward in tree order.
    const planOf = (paths: typeof templatePaths | undefined) => {
      const filtered = resolveOrderFolderPlan(source, values, paths, { managedPhaseKeys });
      return { filtered, full: extra.length && managedPhaseKeys.size ? resolveOrderFolderPlan(source, values, paths) : filtered };
    };
    const legacyPlans = planOf(undefined);
    const legacy = collect(legacyPlans.filtered, legacyPlans.full, false);
    const templatePlans = templatePaths.length ? planOf(templatePaths) : null;
    const destinations = templatePlans ? collect(templatePlans.filtered, templatePlans.full, true) : legacy;
    return [...destinations.values()].sort((a, b) => a.connection.publicId.localeCompare(b.connection.publicId)).map((item) => {
      // Graph creates every missing ancestor. Bound the total number of unique possible creates below
      // the provider's configured root, not merely the number of leaf paths in either route.
      const oldPrefixKey = item.route === "order_folders" ? keyOf : legacyKeyOf;
      const oldPrefixes = new Set<string>();
      const modernPrefixes = new Set<string>();
      const lookupPrefixes = new Set<string>();
      const old = [...(legacy.get(item.connection.publicId)?.paths ?? [])].sort(shallowFirst);
      const seen = new Set(old.map(keyOf));
      const configRoot = configRootOf(item.connection);
      const prefixesOf = (path: string[], key: (parts: string[]) => string) => path.map((_, i) => key(path.slice(0, i + 1)));
      const paths = old.filter((path) => {
        const fresh = prefixesOf(path, oldPrefixKey).filter((prefix) => !oldPrefixes.has(prefix));
        const lookups = prefixesOf(path, legacyKeyOf).filter((prefix) => !lookupPrefixes.has(prefix));
        if (oldPrefixes.size + fresh.length > ORDER_FOLDER_PLAN_MAX || lookupPrefixes.size + lookups.length > ORDER_FOLDER_PLAN_MAX) {
          item.skippedInvalid += 1;
          return false;
        }
        for (const prefix of fresh) oldPrefixes.add(prefix);
        for (const prefix of lookups) lookupPrefixes.add(prefix);
        for (const prefix of prefixesOf(path, keyOf)) modernPrefixes.add(prefix);
        return true;
      });
      let levels = oldPrefixes.size;
      for (const path of item.paths) {
        const key = keyOf(path);
        if (seen.has(key)) continue;
        const fresh = prefixesOf(path, keyOf).filter((prefix) => !modernPrefixes.has(prefix));
        // Providers can distinguish spellings our broader caseless key folds together (e.g. ß/SS).
        // Keep the hard cap on actual lookup/create requests as well as caseless plan entries.
        const lookups = prefixesOf(path, legacyKeyOf).filter((prefix) => !lookupPrefixes.has(prefix));
        if (levels + fresh.length > ORDER_FOLDER_PLAN_MAX || lookupPrefixes.size + lookups.length > ORDER_FOLDER_PLAN_MAX ||
            orderFolderNameKey(path[0]!) === "forms" || [...configRoot, ...path].join("/").length > 320) {
          item.skippedInvalid += 1;
          continue;
        }
        levels += fresh.length;
        for (const prefix of fresh) modernPrefixes.add(prefix);
        for (const prefix of lookups) lookupPrefixes.add(prefix);
        seen.add(key);
        paths.push(path);
      }
      // Increment 19 (R6): one anchor per route on this connection; a shared anchor is listed once.
      const anchors: NonNullable<OrderFolderDestination["anchors"]> = [];
      const id = item.connection.publicId;
      if (routeA.some((row) => row.publicId === id)) anchors.push({ route: "order_files", segments: orderAnchor });
      if (extra.some((row) => row.publicId === id)) anchors.push({ route: "order_folders", segments: orderAnchor });
      if (routeB.some((row) => row.publicId === id)) {
        const segments = hasRow && root.segments.length ? [...root.segments] : null;
        const same = anchors.some((anchor) => anchor.segments && segments && legacyKeyOf(anchor.segments) === legacyKeyOf(segments));
        if (!same) anchors.push({ route: "phase_files", segments });
      }
      return { ...item, paths, anchors };
    });
  };
  const orderFolders = createOrderFolders(deps, configuredAdapter, resolveOrderFolders);
  const service: StorageModule = {
    init() { orderFolders.init(); rootLayout.init(); },
    ...createTrashCopies(deps, configuredAdapter),
    copies: createCopyLogService(deps),
    orderCopies: createOrderCopies(deps, (publicId, tx, version) => assigned("order_files", publicId, tx, version), {
      async readFoldersOnlyDestinations(tx) {
        let template: Awaited<ReturnType<typeof currentOrderFolderTemplate>>;
        try {
          template = await currentOrderFolderTemplate(tx);
        } catch {
          return [];
        }
        if (!template?.extraDestinations.length) return [];
        const approvals = new Map(template.extraDestinations.map((x) => [x.connectionPublicId, x.destinationVersion]));
        const rows = await tx.select({ connection: storageConnections, receiptConflict: receiptDriveConflict() })
          .from(storageConnections)
          .where(and(
            eq(storageConnections.enabled, true),
            inArray(storageConnections.kind, ["sharepoint", "onedrive"]),
            inArray(storageConnections.publicId, [...approvals.keys()]),
          ))
          .orderBy(asc(storageConnections.publicId));
        return rows
          .filter(({ connection, receiptConflict }) =>
            isMicrosoft(connection) &&
            approvals.get(connection.publicId) === connection.destinationVersion &&
            activeForPurpose(connection, "order_files", receiptConflict))
          .map(({ connection }) => ({ publicId: connection.publicId, name: connection.name, provider: connection.kind }));
      },
      isOrderFilesDestinationReady: (row) =>
        row.enabled &&
        row.fileSyncMode !== "receipts" &&
        providers.get(row.kind)?.purposes.includes("order_files") === true &&
        isStorageConnectionAuthenticated(row),
      isPhaseManaged: (filePublicId, orderPublicId, tx) => fileSync.isPhaseManaged(filePublicId, orderPublicId, tx),
      async isRouteATargetPathValid(filePublicId, tx) {
        const src = await deps.services.files.getOrderFileCopySource(filePublicId, tx).catch(() => null);
        if (!src) return false;
        return (await copies.resolveRouteATarget(src, tx)) !== null;
      },
      readRouteACopyTargetMeta: (copy) => copies.readCopyTargetMeta(copy),
      verifyRouteATarget: (copy, source, tx) => copies.verifyTargetForRetry(copy, source, tx),
      readManagedCopyTargetMeta: (copy) => fileSync.readCopyTargetMeta(copy),
      inspectOrderFiles: (liveFiles, orderPublicId, existingManagedKeys, tx) =>
        fileSync.inspectOrderFiles(liveFiles, orderPublicId, existingManagedKeys, tx),
      async stageTargetNow(target, tx, correlationId) {
        if (target.route === "phase_files") {
          if (!target.role) return { ok: false, cause: "destination_changed" };
          return fileSync.stageFileTargetNow(
            target.source.filePublicId,
            target.orderPublicId,
            { connectionPublicId: target.connectionPublicId, role: target.role },
            { hasFilesManage: target.hasFilesManage, hasFilesReadAll: target.hasFilesReadAll },
            tx,
            correlationId,
          );
        }
        if (target.role !== null) return { ok: false, cause: "destination_changed" };
        const managedOwnsPhase = await fileSync.isPhaseManaged(target.source.filePublicId, target.orderPublicId, tx);
        if (managedOwnsPhase) return { ok: false, cause: "destination_changed" };
        const [assignment] = await tx.select().from(storageAssignments)
          .where(eq(storageAssignments.purpose, "order_files")).for("update");
        const targetAssigned = Boolean(assignment?.connectionPublicIds.includes(target.connectionPublicId));
        const row = await find(target.connectionPublicId, tx, true).catch(() => null);
        if (!targetAssigned || !row) return { ok: false, cause: "destination_changed" };
        const inactive = classifyInactiveConnectionReason({
          connection: row,
          assigned: true,
          route: "order_files",
        });
        if (inactive === "STORAGE_CONNECTION_NOT_CONNECTED") {
          return { ok: false, cause: isMicrosoft(row) ? "not_connected_m365" : "not_connected" };
        }
        if (inactive === "STORAGE_CONNECTION_DISABLED") {
          return { ok: false, cause: "disabled" };
        }
        const connReady = activeForPurpose(row, "order_files") && isStorageConnectionAuthenticated(row);
        return copies.stageTargetNow(
          target.source,
          row,
          {
            hasFilesManage: target.hasFilesManage,
            hasFilesReadAll: target.hasFilesReadAll,
            managedOwnsPhase,
            targetAssigned,
            connectionReady: connReady,
          },
          tx,
          target.orderPublicId,
          correlationId,
        );
      },
    }),
    fileSync: { ...fileSync, rootLayoutStatus: rootLayout.rootLayoutStatus, switchRootLayout: rootLayout.switchRootLayout,
      earlierRoots: rootLayout.earlierRoots },
    externalCopyState: rootLayout.externalCopyState,
    orderFolders: { ...orderFolders, ...createBulkOrderFolders(deps, orderFolders.stageForBulk),
      ...createOrderFolderLinks(deps, configuredAdapter, resolveOrderFolders) },
    orderFolderTemplate,
    stageReceiptPdf: fileSync.stageReceiptPdf,
    validateStageFileSyncTargets: fileSync.validateStageFileSyncTargets,
    registerAdapter<C extends StorageConfig, S extends StorageCredentials>(
      kind: StorageProviderKind, def: StorageAdapterDefinition<C, S>,
    ) {
      if (providers.has(kind)) throw new Error("Duplicate storage adapter kind");
      providers.set(kind, {
        purposes: [...def.purposes],
        parseConfig: (value) => checked(def.configSchema, value, "STORAGE_CONFIG_INVALID"),
        parseCredentials: (value) => checked(def.credentialsSchema, value, "STORAGE_CREDENTIALS_INVALID"),
        instantiate: (row, credentials) => def.create({
          publicId: row.publicId, config: checked(def.configSchema, row.config, "STORAGE_CONFIG_INVALID"),
          credentials: checked(def.credentialsSchema, credentials, "STORAGE_CREDENTIALS_INVALID"),
        }),
      });
    },
    async health() {
      const [row] = await db.select({ enabled: count() }).from(storageConnections).where(eq(storageConnections.enabled, true));
      const enabled = row?.enabled ?? 0;
      return [{ component: "storage.connections", state: enabled ? "ok" : "disabled", metrics: { enabled },
        summary: enabled ? "Cloud copy destinations are enabled." : "Cloud copy destinations are disabled.", checkedAt: clock.now() },
      await copyLogHealth(deps)];
    },
    connections: {
      async list(principal, raw) {
        const input = checked(storageList, raw);
        return admin(principal, async (tx) => {
          const limit = input.limit ?? 50;
          const rows = await tx.select().from(storageConnections)
            .where(input.cursor ? gt(storageConnections.publicId, input.cursor) : undefined)
            .orderBy(asc(storageConnections.publicId)).limit(limit + 1);
          return { items: rows.slice(0, limit).map(view), nextCursor: rows.length > limit ? rows[limit - 1]!.publicId : null };
        });
      },
      async get(principal, raw) {
        const { publicId } = checked(storageGet, raw);
        return admin(principal, async (tx) => view(await find(publicId, tx)));
      },
      async create(principal, raw) {
        const input = checked(storageCreate, raw);
        return admin(principal, async (tx) => {
          const def = provider(input.kind);
          const publicId = ulid(clock.now().getTime());
          const config = def.parseConfig(input.config);
          const credentials = input.credentials ? def.parseCredentials(input.credentials) : null;
          if (credentials?.refreshToken) throw validation("STORAGE_OAUTH_REQUIRED", "Connect this provider through its consent flow.");
          const now = clock.now();
          await tx.insert(storageConnections).values({ publicId, kind: input.kind, name: input.name, config,
            credentialsEnc: credentials ? crypto.encrypt(JSON.stringify(credentials), aad(publicId)) : null, createdAt: now, updatedAt: now });
          await audit.record(adminEvent(principal, "storage.connection.created", "create", publicId), tx);
          return view(await find(publicId, tx));
        });
      },
      update,
      async test(principal, raw) {
        const input = checked(storageTest, raw);
        assertStorageAdmin(principal, clock.now());
        const limited = await deps.rateLimiter.consume("expensive", `storage-test:${principal.userId}`);
        if (!limited.allowed) throw new DomainError("RATE_LIMITED", "STORAGE_TEST_RATE_LIMITED", "Wait before testing the connection again.");
        const row = await admin(principal, async (tx) => {
          const current = await find(input.publicId, tx, true);
          checkVersion(current, input.expectedVersion);
          await audit.record({ ...adminEvent(principal, "storage.connection.tested", "test", current.publicId), outcome: "attempted" }, tx);
          return current;
        });
        let result: StorageTestResult = { ok: false, code: "NOT_CONFIGURED" };
        try {
          const def = provider(row.kind);
          const credentials = secret(row, def);
          if (credentials) result = safeTest(await def.instantiate(row, credentials).test(AbortSignal.timeout(20_000)));
        } catch {
          result = { ok: false, code: "PROVIDER_UNAVAILABLE" };
        }
        return admin(principal, async (tx) => {
          const current = await find(input.publicId, tx, true);
          checkVersion(current, input.expectedVersion);
          const now = clock.now();
          await tx.update(storageConnections).set({ lastTestAt: now, lastTestCode: result.code,
            updatedAt: now, version: current.version + 1 }).where(eq(storageConnections.id, current.id));
          await audit.record({ ...adminEvent(principal, "storage.connection.tested", "test", current.publicId),
            outcome: result.ok ? "completed" : "failed", reasonCode: result.code }, tx);
          return view(await find(input.publicId, tx));
        });
      },
    },
    assignments: {
      list: (principal) => admin(principal, async (tx) => (await tx.select().from(storageAssignments))
        .flatMap((row) => assignmentView(row.purpose, row.connectionPublicIds))),
      async set(principal, raw) {
        const { purpose, connectionPublicIds } = checked(storageAssignment, raw);
        return admin(principal, async (tx) => {
          const updatedAt = clock.now();
          await tx.insert(storageAssignments).values({ purpose, connectionPublicIds: [], updatedAt })
            .onDuplicateKeyUpdate({ set: { purpose } });
          const receipts = connectionPublicIds.length ? await tx.select({ config: storageConnections.config })
            .from(storageConnections).where(eq(storageConnections.fileSyncMode, "receipts")) : [];
          for (const publicId of [...connectionPublicIds].sort()) {
            const row = await find(publicId, tx, true);
            if (!canAssignPurpose(row, purpose, receipts.some((receipt) => receipt.config.driveId === row.config.driveId))) {
              throw validation("STORAGE_PURPOSE_UNSUPPORTED", "This provider does not support the selected purpose.");
            }
          }
          await tx.update(storageAssignments).set({ connectionPublicIds, updatedAt }).where(eq(storageAssignments.purpose, purpose));
          await audit.record({ ...adminEvent(principal, "storage.assignments.changed", "update"),
            safeCounts: { destinations: connectionPublicIds.length } }, tx);
          return assignmentView(purpose, connectionPublicIds);
        });
      },
    },
    async listAssigned(purpose, tx = db) {
      return (await activeRows(purpose, tx)).map(({ publicId, destinationVersion, kind, name }) => ({
        purpose, connectionPublicId: publicId, destinationVersion, kind, name,
      }));
    },
    readProviderSetup: (principal, input, tx) => admin(principal, async (handle) => {
      const row = await find(input.publicId, handle, true);
      if (row.kind !== input.kind) throw notFound("STORAGE_CONNECTION_NOT_FOUND");
      checkVersion(row, input.expectedVersion);
      return { config: row.config, credentials: secret(row) };
    }, tx),
    async readAssignedProvider(input) {
      return db.transaction(async (tx) => {
        await input.assertStillOwned(tx);
        const row = await assigned(input.purpose, input.connectionPublicId, tx);
        if (row.kind !== input.kind) throw notFound("STORAGE_CONNECTION_NOT_FOUND");
        const credentials = secret(row);
        if (!credentials) throw notFound("STORAGE_ASSIGNMENT_INACTIVE");
        return { config: row.config, credentials };
      });
    },
    async copy(input) {
      checked(copyMetadata, input);
      if (input.purpose === "order_data") throw validation("STORAGE_PURPOSE_UNSUPPORTED", "Order data uses the dedicated synchronisation service.");
      const event: AuditEventInput = { category: "integration", eventName: "storage.copy", action: "copy",
        outcome: "attempted", actor: { role: "system" }, resource: { type: "storage_connection", publicId: input.connectionPublicId },
        ...(input.correlationId ? { correlationId: input.correlationId } : {}) };
      const row = await db.transaction(async (tx) => {
        await input.assertStillOwned(tx);
        await input.assertSourceCurrent?.(tx);
        const active = await assigned(input.purpose, input.connectionPublicId, tx, input.expectedDestinationVersion);
        await audit.record(event, tx);
        return active;
      });
      const credentials = secret(row);
      if (!credentials) throw notFound("STORAGE_ASSIGNMENT_INACTIVE");
      const adapter = provider(row.kind).instantiate(row, credentials);
      const check = () => db.transaction(async (tx) => {
        await input.assertStillOwned(tx);
        await input.assertSourceCurrent?.(tx);
        const current = await assigned(input.purpose, input.connectionPublicId, tx, row.destinationVersion);
        if (current.credentialsEnc !== row.credentialsEnc) throw notFound("STORAGE_ASSIGNMENT_INACTIVE");
      });
      let result;
      try {
        const beforeWrite = async () => {
          input.signal?.throwIfAborted();
          await check();
        };
        await beforeWrite();
        if (!adapter.putCreatesFolders) {
          await adapter.ensureFolder(input.path, input.signal, beforeWrite);
          await beforeWrite();
        }
        result = await adapter.put({ ...input, beforeWrite, ...(input.purpose === "order_files" ? { protectExisting: true } : {}) });
      } catch (error) {
        if (!(error instanceof StorageAdapterError)) throw error;
        const reason = error.code === "OUTCOME_UNKNOWN" ? "STORAGE_COPY_UNCERTAIN" :
          error.code === "INTEGRITY_MISMATCH" ? "STORAGE_INTEGRITY_MISMATCH" :
          error.code === "EGRESS_DENIED" ? "STORAGE_EGRESS_DENIED" :
          error.retryable ? "STORAGE_PROVIDER_RETRY" : error.code === "TOO_LARGE" ? "STORAGE_PROVIDER_LIMIT" : "STORAGE_PROVIDER_DENIED";
        throw new DomainError(reason === "STORAGE_COPY_UNCERTAIN" ? "UNKNOWN_OUTCOME" : "UNAVAILABLE", reason,
          "The storage provider could not complete the copy.");
      }
      if (!result.remoteId || result.remoteId.length > 4096 || /[\p{C}]/u.test(result.remoteId) ||
          result.size !== input.size || (result.sha256 !== undefined && result.sha256 !== input.sha256)) {
        throw new DomainError("UNAVAILABLE", "STORAGE_INTEGRITY_MISMATCH", "The provider did not verify the uploaded object.");
      }
      await db.transaction(async (tx) => {
        await input.assertStillOwned(tx);
        await audit.record({ ...event, outcome: "completed" }, tx);
      });
      return result;
    },
    async stageOrderFile(filePublicId, tx, metadata) {
      if (metadata?.orderPublicId && await fileSync.stageFile(filePublicId, metadata.orderPublicId, tx)) return;
      if (metadata?.managedOnly) return;
      await copies.stage(filePublicId, await activeRows("order_files", tx), tx, {
        uploadOrigin: true,
        orderPublicId: metadata?.orderPublicId,
      });
    },
    async stageOrderFilesForAutomation(input) {
      const orderPublicId = checked(storagePublicId, input.orderPublicId);
      const filePublicId = input.filePublicId === undefined ? undefined : checked(storagePublicId, input.filePublicId);
      const connectionPublicId = input.connectionPublicId === undefined ? undefined : checked(storagePublicId, input.connectionPublicId);
      if (!/^automation:[A-Za-z0-9_-]{10,40}$/u.test(input.correlationId)) {
        throw validation("STORAGE_AUTOMATION_ORIGIN_INVALID", "This copy must be staged by an automation run.");
      }
      return db.transaction(async (tx) => {
        input.signal.throwIfAborted();
        await input.assertStillOwned(tx);
        const files = await deps.services.files.listOrderFileCopyCandidates(orderPublicId, tx, filePublicId);
        if (files === null) return { queued: 0, cause: "STORAGE_COPY_SOURCE_INACTIVE" };
        if (files.length > 50) return { queued: 0, cause: "STORAGE_COPY_BATCH_LIMIT" };
        const destinations = (await activeRows("order_files", tx)).filter((row) => !connectionPublicId || row.publicId === connectionPublicId);
        let queued = 0;
        let handledByManaged = false;
        let needsRouteA = false;
        for (const fileId of files) {
          input.signal.throwIfAborted();
          const managed = await fileSync.stageFileForAutomation(fileId, orderPublicId, tx, {
            connectionPublicId, correlationId: input.correlationId,
          });
          if (managed.handled) {
            handledByManaged = true;
            queued += managed.queued;
            continue;
          }
          needsRouteA = true;
          if (destinations.length) {
            queued += await copies.stage(fileId, destinations, tx, {
              uploadOrigin: false,
              orderPublicId,
              correlationId: input.correlationId,
            });
          }
        }
        if (!destinations.length && (!handledByManaged || (files.length === 0 && !handledByManaged)) && (needsRouteA || files.length === 0)) {
          return { queued: 0, cause: "STORAGE_ASSIGNMENT_INACTIVE" };
        }
        return { queued };
      }, { isolationLevel: "read committed" });
    },
  };
  const copies = registerFileCopies(
    deps,
    service,
    // Route A only takes {customer_folder}/{order_number} from the root; a frozen root bound to an earlier owner
    // (reassignment) falls back to the live customer ID layout, as before increment 18.
    async (file, tx, frozen) => (frozen ? await fileSync.getRoot(file, tx, false, true) : null) ?? fileSync.liveRoot(file, tx),
    (file, tx) => fileSync.isPhaseManaged(file.filePublicId, file.orderPublicId, tx),
    fileSync.rootSwitchedAt,
  );
  const egress = () => deps.services.integrations.egress;
  service.registerAdapter("s3", s3Adapter(egress, clock));
  service.registerAdapter("azure_blob", azureBlobAdapter(egress, clock));
  return service;
}
