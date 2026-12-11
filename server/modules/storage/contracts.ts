import type { Readable } from "node:stream";
import type { z } from "zod";
import type { DbOrTx, ModuleLifecycle, SessionPrincipal, Tx } from "../../core/types.js";
import type { TrashPurgeRun } from "../trash/ports.js";
import type { CopyLogService } from "./copyLog.js";
import type { OrderCopiesService } from "./orderCopies.js";
import type { ManagedFileSync } from "./managedFileSync.js";
import type { createRootLayoutSwitch } from "./rootLayout.js";
type RootLayoutSwitch = ReturnType<typeof createRootLayoutSwitch>;
import type { createOrderFolderTemplate } from "./orderFolderTemplate.js";
import type { createBulkOrderFolders } from "./orderFoldersBulk.js";

export const STORAGE_PROVIDER_KINDS = ["s3", "azure_blob", "dropbox", "google_drive", "sharepoint", "onedrive"] as const;
export type StorageProviderKind = (typeof STORAGE_PROVIDER_KINDS)[number];
export const STORAGE_PURPOSES = ["order_files", "backups", "order_data"] as const;
export type StoragePurpose = (typeof STORAGE_PURPOSES)[number];

export interface StoragePutInput {
  path: readonly string[];
  name: string;
  size: number;
  /** Lowercase hex SHA-256 of the source bytes. */
  sha256: string;
  contentType: string;
  body: Readable;
  signal?: AbortSignal;
  /** Call before each externally visible write, including upload session commits. */
  beforeWrite?: () => Promise<void>;
  /** Managed intents never adopt by weak checksum or try a different filename. */
  exactCreate?: true;
  /** Do not overwrite a user-controlled object at the requested path. */
  protectExisting?: true;
}

export interface StoragePutResult {
  remoteId: string;
  /** A matching provider object was reused; the portal did not create it. */
  reusedExisting?: true;
  /** Provider-observed path segments relative to the configured root, including the final file name. */
  targetPath?: readonly string[];
  /** A byte count independently observed by the provider, not echoed from the request. */
  size: number;
  /** Provider-reported SHA-256 only; unset when unavailable. Never return ETAG, MD5 or a request echo here. */
  sha256?: string;
  /** Other provider-generated transport checksums verified by the adapter; not equivalent to SHA-256. */
  verifiedTransportDigest?: "md5" | "quickxor";
}

export type StorageTestCode = "OK" | "NOT_CONFIGURED" | "AUTH_FAILED" | "DESTINATION_NOT_FOUND" |
  "DESTINATION_DENIED" | "EGRESS_DENIED" | "RATE_LIMITED" | "PROVIDER_UNAVAILABLE";
export interface StorageTestResult {
  ok: boolean;
  code: StorageTestCode;
}

export type StorageAdapterErrorCode = Exclude<StorageTestCode, "OK"> | "DESTINATION_CONFLICT" |
  "INTEGRITY_MISMATCH" | "INVALID_INPUT" | "TOO_LARGE" | "OUTCOME_UNKNOWN" | "PATH_TOO_LONG";
/** Use fixed codes only. Retryable means a retry cannot duplicate the prior external effect. */
export class StorageAdapterError extends Error {
  constructor(readonly code: StorageAdapterErrorCode, readonly retryable = false, readonly retryAfterSeconds?: number) {
    super(code);
    this.name = "StorageAdapterError";
  }
}

export interface StorageAdapter {
  /** When set, put validates the full target and creates any folders behind its own write fences. */
  putCreatesFolders?: true;
  test(signal?: AbortSignal): Promise<StorageTestResult>;
  testWrite?(beforeWrite: () => Promise<void>, signal: AbortSignal): Promise<StorageTestResult>;
  inspectExact?(path: readonly string[], name: string, signal: AbortSignal): Promise<"missing" | "present">;
  ensureFolder(path: readonly string[], signal?: AbortSignal, beforeWrite?: () => Promise<void>,
    options?: { requireExistingRoot?: boolean; cacheLookups?: boolean }): Promise<void>;
  put(input: StoragePutInput): Promise<StoragePutResult>;
  /**
   * Increment 19 (R8): Microsoft 365 only, read-only. The provider-reported addresses of the drive and of the ordinary
   * folder at root + path. Unvalidated: callers must validate both (orderFolderLinkUrl.ts) before use. Never logged.
   */
  folderWebUrl?(path: readonly string[], signal: AbortSignal): Promise<{ itemWebUrl: string; driveWebUrl: string }>;
  /**
   * Explicit removal only, including a permanent Trash purge. Availability errors may be raised only
   * before a delete can take effect; use OUTCOME_UNKNOWN if submission or verification is ambiguous.
   */
  remove(remoteId: string, signal?: AbortSignal): Promise<void | { providerRecycleBin: true }>;
}

/** At this point a mutation could have occurred, so no availability error can justify abandoning verification. */
export async function verifyRemoval<T>(verify: () => Promise<T>): Promise<T> {
  try { return await verify(); }
  catch { throw new StorageAdapterError("OUTCOME_UNKNOWN"); }
}

export type StorageConfig = Record<string, string | number | boolean>;
export type StorageCredentials = Record<string, string>;

export interface StorageAdapterDefinition<C extends StorageConfig = StorageConfig, S extends StorageCredentials = StorageCredentials> {
  /** Strict Zod objects: reject unknown keys and validate shape/length. Config is shown to administrators. */
  configSchema: z.ZodType<C>;
  credentialsSchema: z.ZodType<S>;
  purposes: readonly StoragePurpose[];
  create(input: { publicId: string; config: C; credentials: S }): StorageAdapter;
}

export interface StorageConnectionView {
  publicId: string;
  kind: StorageProviderKind;
  name: string;
  config: StorageConfig;
  credentialsConfigured: boolean;
  oauthConnected: boolean;
  enabled: boolean;
  version: number;
  lastTest: (StorageTestResult & { checkedAt: Date }) | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface StorageAssignmentView {
  purpose: StoragePurpose;
  connectionPublicId: string;
}

export interface StorageAssignedDestination extends StorageAssignmentView {
  destinationVersion: number;
  kind: StorageProviderKind;
  name: string;
}

export interface StorageConnectionCreate {
  kind: StorageProviderKind;
  name: string;
  config: StorageConfig;
  credentials?: StorageCredentials;
}

export interface StorageConnectionUpdate {
  publicId: string;
  expectedVersion: number;
  name?: string;
  config?: StorageConfig;
  /** Omit to keep; null to clear. Otherwise replace the full credential object. */
  credentials?: StorageCredentials | null;
  enabled?: boolean;
}

export interface StorageCopyInput extends StoragePutInput {
  purpose: StoragePurpose;
  connectionPublicId: string;
  correlationId?: string;
  /** Optional destination revision from a previously materialized copy record. */
  expectedDestinationVersion?: number;
  /** Worker lease fence, rechecked before outbound writes; called with tx during durable checks. */
  assertStillOwned: (tx?: Tx) => Promise<void>;
  /** Live source-scope check before each outbound stage. */
  assertSourceCurrent?: (tx: Tx) => Promise<void>;
}

export interface OrderFolderStateView {
  connectionPublicId: string;
  name: string;
  kind: "sharepoint" | "onedrive";
  route: "order_files" | "phase_files" | "order_folders";
  paths: string[] | null;
  templateBase: "ok" | "missing" | "not_applicable";
  state: "pending" | "created" | "failed" | "blocked";
  reasonCode: string | null;
  folderCount: number;
  skippedInvalid: number;
  updatedAt: string | null;
}

/** Increment 19 (R10): staff-visible reasons for the folder link. */
export const FOLDER_LINK_REASONS = [
  "STORAGE_FOLDER_LINK_NO_DESTINATION", "STORAGE_FOLDER_LINK_NO_ORDER_FOLDER", "STORAGE_FOLDER_LINK_NOT_CREATED",
  "STORAGE_FOLDER_LINK_NO_PATH", "STORAGE_FOLDER_LINK_NOT_FOUND", "STORAGE_FOLDER_LINK_DENIED", "STORAGE_FOLDER_LINK_BUSY",
  "STORAGE_FOLDER_LINK_UNAVAILABLE", "STORAGE_FOLDER_LINK_ADDRESS_REFUSED", "STORAGE_FOLDER_LINK_UNSUPPORTED",
] as const;
export type FolderLinkReason = (typeof FOLDER_LINK_REASONS)[number];

/** Increment 19 (R4): one linkable order folder. No address and no path. */
export interface FolderLinkTarget {
  /** Opaque `${connectionPublicId}:${route}`; only selects among server-derived targets. */
  targetId: string;
  connectionName: string;
  kind: "sharepoint" | "onedrive";
  route: OrderFolderStateView["route"];
  primary: boolean;
  available: boolean;
  reasonCode: FolderLinkReason | null;
}

export interface StorageModule extends ModuleLifecycle {
  trashOrderCopiesInTx(tx: Tx, orderId: number, orderPublicId: string): Promise<void>;
  purgeOrderCopies(orderId: number, orderPublicId: string, run: TrashPurgeRun): Promise<{
    deleted: number; external: number; shared: number; receipts: number; providerRecycleBin: number;
    unverifiedExternalCopies: Record<string, number>; acknowledgedExternalCopies: Record<string, number>;
  }>;
  copies: CopyLogService;
  orderCopies: OrderCopiesService;
  fileSync: ManagedFileSync & Pick<RootLayoutSwitch, "rootLayoutStatus" | "switchRootLayout" | "earlierRoots">;
  /** Increment 18 (R29): may a remote copy of this file (or its derived audio) exist? Read in the caller's tx. */
  externalCopyState: RootLayoutSwitch["externalCopyState"];
  orderFolders: {
    forOrder(principal: SessionPrincipal, input: { orderPublicId: string }): Promise<{ items: OrderFolderStateView[] }>;
    ensureNow(principal: SessionPrincipal, input: { orderPublicId: string }, correlationId: string): Promise<{ queued: boolean; destinations: number }>;
    /** Increment 19 (R4): no Graph call. */
    links(principal: SessionPrincipal, input: { orderPublicId: string }): Promise<{ items: FolderLinkTarget[] }>;
    /** Increment 19 (R5): one validated Graph lookup; the address is never stored, cached or logged. */
    openLink(principal: SessionPrincipal, input: { orderPublicId: string; targetId: string }, correlationId: string): Promise<{ url: string }>;
  } & ReturnType<typeof createBulkOrderFolders>;
  orderFolderTemplate: ReturnType<typeof createOrderFolderTemplate>;
  validateStageFileSyncTargets: ManagedFileSync["validateStageFileSyncTargets"];
  stageReceiptPdf: ManagedFileSync["stageReceiptPdf"];
  registerAdapter<C extends StorageConfig, S extends StorageCredentials>(
    kind: StorageProviderKind, definition: StorageAdapterDefinition<C, S>,
  ): void;
  connections: {
    list(principal: SessionPrincipal, input: { cursor?: string; limit?: number }): Promise<{
      items: StorageConnectionView[]; nextCursor: string | null;
    }>;
    get(principal: SessionPrincipal, input: { publicId: string }): Promise<StorageConnectionView>;
    create(principal: SessionPrincipal, input: StorageConnectionCreate): Promise<StorageConnectionView>;
    update(principal: SessionPrincipal, input: StorageConnectionUpdate, tx?: Tx): Promise<StorageConnectionView>;
    test(principal: SessionPrincipal, input: { publicId: string; expectedVersion: number }): Promise<StorageConnectionView>;
  };
  assignments: {
    list(principal: SessionPrincipal): Promise<StorageAssignmentView[]>;
    set(principal: SessionPrincipal, input: { purpose: StoragePurpose; connectionPublicIds: string[] }): Promise<StorageAssignmentView[]>;
  };
  /** Worker-side: only enabled, currently assigned connections. Includes no config or credentials. */
  listAssigned(purpose: StoragePurpose, tx?: DbOrTx): Promise<StorageAssignedDestination[]>;
  /** Server-only OAuth support; lock and check the live administrator, kind and version in caller's tx. */
  readProviderSetup(principal: SessionPrincipal, input: {
    publicId: string; kind: StorageProviderKind; expectedVersion: number;
  }, tx: Tx): Promise<{ config: StorageConfig; credentials: StorageCredentials | null }>;
  /** Server-only SharePoint sync support; checks active assignment, provider kind and the worker fence. */
  readAssignedProvider(input: {
    purpose: "order_data"; connectionPublicId: string; kind: "sharepoint"; assertStillOwned: (tx?: Tx) => Promise<void>;
  }): Promise<{ config: StorageConfig; credentials: StorageCredentials }>;
  /** Worker-side: fail closed if disabled/unassigned; verify provider-reported size and digest. */
  copy(input: StorageCopyInput): Promise<StoragePutResult>;
  /** Called inside file publication; stages durable jobs for the active order-file assignments. */
  stageOrderFile(filePublicId: string, tx: Tx, metadata?: { orderPublicId: string; managedOnly?: boolean }): Promise<void>;
  /** Automation-only bulk staging, bounded and constrained to the current order_files assignment. */
  stageOrderFilesForAutomation(input: {
    orderPublicId: string; filePublicId?: string; connectionPublicId?: string; correlationId: string; signal: AbortSignal;
    assertStillOwned: (tx?: Tx) => Promise<void>;
  }): Promise<{ queued: number; cause?: "STORAGE_ASSIGNMENT_INACTIVE" | "STORAGE_COPY_SOURCE_INACTIVE" | "STORAGE_COPY_BATCH_LIMIT" }>;
}
