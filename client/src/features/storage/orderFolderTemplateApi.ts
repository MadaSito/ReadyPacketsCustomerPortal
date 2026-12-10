/**
 * Typed client facade for Default order folders (/admin/storage/order-folders):
 *   - trpc.storage.orderFolderTemplate.{get,save,workflowFolders}
 *   - trpc.storage.orderFolders.{bulkStatus,bulkStart,bulkCancel}
 */
import type { UseQueryOptions } from "@tanstack/react-query";
import type { OrderFolderTemplateNode } from "@shared/orderFolderTemplate";
import { useTRPC, useTRPCClient } from "@/lib/trpc";

interface QueryProcNoInput<TOutput> {
  queryOptions(): UseQueryOptions<TOutput, Error, TOutput, readonly unknown[]>;
  queryKey(): readonly unknown[];
}

export interface ExpectedExtraDestinationVersion {
  connectionPublicId: string;
  destinationVersion: number;
}

export interface OrderFolderDestinationSummaryLine {
  label: string;
  value: string;
}

export interface OrderFolderDestinationSummary {
  lines: OrderFolderDestinationSummaryLine[];
}

export interface OrderFolderTemplateConnectionView {
  publicId: string;
  name: string;
  kind: "sharepoint" | "onedrive";
  enabled: boolean;
  usedFor: ("order_files" | "phase_files")[];
  selectable: boolean;
  needsReapproval: boolean;
  destinationVersion: number;
  destinationSummary: OrderFolderDestinationSummary | null;
}

export interface OrderFolderTemplateLimits {
  maxDepth: number;
  maxFolders: number;
  maxNameLength: number;
  maxExtraDestinations: number;
}

export interface OrderFolderTemplateGetView {
  version: number;
  folders: OrderFolderTemplateNode[];
  extraConnectionPublicIds: string[];
  folderCount: number;
  updatedAt: string | null;
  updatedByName: string | null;
  connections: OrderFolderTemplateConnectionView[];
  limits: OrderFolderTemplateLimits;
}

export interface OrderFolderTemplateSaveInput {
  expectedVersion: number;
  folders: OrderFolderTemplateNode[];
  extraConnectionPublicIds: string[];
  expectedExtraDestinationVersions: ExpectedExtraDestinationVersion[];
}

export interface OrderFolderTemplateSaveOutput {
  version: number;
  changed: boolean;
}

export interface WorkflowPhaseFolderSummary {
  key: string;
  label: string;
  documents: string;
  audio: string;
}

export interface WorkflowFolderSummaryView {
  workflowPublicId: string;
  name: string;
  format: 1 | 2 | 3;
  storageFolderBase: string;
  hasOrderRef?: boolean;
  hasOrderToken: boolean;
  orderNameAnchorFallback?: boolean;
  phases: WorkflowPhaseFolderSummary[];
}

export type BulkOrderFoldersScope = "open" | "all";

export interface BulkOrderFoldersRunView {
  publicId: string;
  state: "running" | "completed" | "failed" | "canceled";
  scope: BulkOrderFoldersScope;
  scanned: number;
  staged: number;
  startedAt: string;
  finishedAt: string | null;
  reasonCode: string | null;
}

export interface BulkOrderFoldersStatusView {
  run: BulkOrderFoldersRunView | null;
  eligibleOrders: {
    open: number;
    all: number;
  };
}

export function useOrderFolderTemplateQueries() {
  const trpc = useTRPC() as unknown as {
    storage: {
      orderFolderTemplate: {
        get: QueryProcNoInput<OrderFolderTemplateGetView>;
        workflowFolders: QueryProcNoInput<WorkflowFolderSummaryView[]>;
      };
      orderFolders: {
        bulkStatus: QueryProcNoInput<BulkOrderFoldersStatusView>;
      };
    };
  };

  return {
    templateGet: trpc.storage.orderFolderTemplate.get,
    workflowFolders: trpc.storage.orderFolderTemplate.workflowFolders,
    bulkStatus: trpc.storage.orderFolders.bulkStatus,
  };
}

export function useOrderFolderTemplateMutations() {
  const client = useTRPCClient() as unknown as {
    storage: {
      orderFolderTemplate: {
        save: {
          mutate: (input: OrderFolderTemplateSaveInput) => Promise<OrderFolderTemplateSaveOutput>;
        };
      };
      orderFolders: {
        bulkStart: {
          mutate: (input: { scope: BulkOrderFoldersScope }) => Promise<BulkOrderFoldersStatusView>;
        };
        bulkCancel: {
          mutate: (input: { runPublicId: string }) => Promise<{ canceled: boolean }>;
        };
      };
    };
  };

  return {
    saveTemplate: (input: OrderFolderTemplateSaveInput) =>
      client.storage.orderFolderTemplate.save.mutate(input),
    bulkStart: (input: { scope: BulkOrderFoldersScope }) =>
      client.storage.orderFolders.bulkStart.mutate(input),
    bulkCancel: (input: { runPublicId: string }) =>
      client.storage.orderFolders.bulkCancel.mutate(input),
  };
}
