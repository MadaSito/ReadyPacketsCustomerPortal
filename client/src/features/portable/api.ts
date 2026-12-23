/**
 * Frozen Increment 24 client API types and narrow tRPC adapters for:
 * - `portable.admin.selection.{customers, orders, preview}`
 * - `portable.admin.startExport` (extended with `kind: "records"`)
 * - `platform.admin.config.{categories, export, importPreview, importApply}` (v2)
 *
 * Contract source: `docs/engineering/INCREMENT_24_CONTRACT.md` (r2, Frozen API).
 * Once the server router exposes each procedure on this branch, the adapter types
 * can be verified directly against `inferRouterOutputs<AppRouter>` without touching screens.
 */
import { useMemo } from "react";
import { useTRPCClient } from "@/lib/trpc";

export type CustomerStatus = "pending_activation" | "active" | "suspended" | "deactivated";

export interface CustomerFilter {
  query?: string;
  status?: CustomerStatus;
}

export interface CustomerSelectionRow {
  customerId: string;
  customerRef: string | null;
  name: string;
  email: string;
  status: string;
  createdAt: string;
}

export interface CustomerSelectionPage {
  items: CustomerSelectionRow[];
  nextCursor: string | null;
}

export interface OrderFilter {
  customerId?: string;
  status?: string;
  from?: string;
  to?: string;
  referencePrefix?: string;
}

export interface OrderSelectionRow {
  orderId: string;
  reference: string;
  projectName: string;
  customerId: string | null;
  customerName: string | null;
  statusKey: string;
  statusLabel: string;
  createdAt: string;
  inGroup: boolean;
}

export interface OrderSelectionPage {
  items: OrderSelectionRow[];
  nextCursor: string | null;
}

export type SelectionPart<F> =
  | { ids: string[] }
  | { filter: F; expectedCount: number; token: string };

export interface RecordsSelection {
  kind: "records";
  customers?: SelectionPart<CustomerFilter>;
  orders?: SelectionPart<OrderFilter>;
}

export interface CountOnlySelection {
  kind: "records";
  countOnly: {
    customers?: CustomerFilter;
    orders?: OrderFilter;
  };
}

export type SelectionLimitKind =
  | "roots_customers"
  | "roots_orders"
  | "records_per_type"
  | "objects"
  | "object_bytes"
  | "total_bytes";

export interface SelectionMatchCount {
  count: number;
  capped: boolean;
  token?: string | null;
}

export interface SelectionTotals {
  customers: number;
  orders: number;
  groupAddedOrders: number;
  fileVersions: number;
  fileBytes: number;
}

export interface SelectionLimitBreach {
  limit: SelectionLimitKind;
  max: number;
}

export interface SelectionPreviewResult {
  matches: {
    customers: SelectionMatchCount | null;
    orders: SelectionMatchCount | null;
  };
  totals: SelectionTotals | null;
  exceeded: SelectionLimitBreach[];
}

export type StartExportSelection =
  | { kind: "all" }
  | { kind: "customers" | "orders"; ids: string[] }
  | RecordsSelection;

export type ConfigCategory =
  | "general"
  | "presentation"
  | "security"
  | "identity"
  | "mail"
  | "integrations"
  | "observability"
  | "backup"
  | "jobs"
  | "files"
  | "orders"
  | "engagement"
  | "compliance"
  | "portable"
  | "analytics"
  | "features"
  | "privacy"
  | "connections";

export interface ConfigCategoryInfo {
  key: ConfigCategory;
  label: string;
  defaultSelected: boolean;
  settingCount: number;
}

export interface ConfigReenterItem {
  key: string;
  label: string;
}

export interface ConfigCategoriesResult {
  categories: ConfigCategoryInfo[];
  reenter: ConfigReenterItem[];
  notCarried: string[];
}

export interface ConfigExportInput {
  categories: ConfigCategory[];
  passphrase: string;
}

export interface ConfigExportResult {
  document: string;
  fileName: string;
  formatVersion: 2;
  counts: {
    settings: number;
    skipped: number;
    reenter: number;
  };
  categories: ConfigCategory[];
}

export type ConfigRejectReason =
  | "NOT_EXPORTABLE"
  | "INVALID_VALUE"
  | "DUPLICATE"
  | "ENVIRONMENT"
  | "SECRET"
  | "OWNER_MANAGED"
  | "INCOMPLETE_CONNECTION";

export type ConfigSkipReason =
  | "ENVIRONMENT"
  | "SECRET"
  | "OWNER_MANAGED"
  | "NOT_EXPORTABLE"
  | "UNKNOWN_SETTING"
  | "OWNER_CAPABILITY_REQUIRED";

export interface ConfigImportCategorySummary {
  key: ConfigCategory;
  label: string;
  defaultSelected: boolean;
  changes: number;
}

export interface ConfigImportChange {
  key: string;
  label: string;
  category: ConfigCategory;
  change: "add" | "modify" | "unchanged";
  from: string | null;
  to: string;
  truncated: boolean;
  accessCritical: boolean;
  consequence: string | null;
}

export interface ConfigImportPreviewResult {
  digest: string;
  formatVersion: 1 | 2;
  exportedAt: string;
  sourceRelease: string;
  categories: ConfigImportCategorySummary[];
  changes: ConfigImportChange[];
  rejected: Array<{ key: string; reason: ConfigRejectReason }>;
  skipped: Array<{
    key: string;
    label: string | null;
    reason: ConfigSkipReason;
    capability?: string;
  }>;
  accessCritical: {
    emailCodeAccounts: number;
  };
  reenter: ConfigReenterItem[];
  counts: {
    add: number;
    modify: number;
    unchanged: number;
    rejected: number;
  };
}

export interface ConfigImportApplyInput {
  document: string;
  passphrase: string;
  expectedPreviewDigest: string;
  categories: ConfigCategory[];
  confirmAccessCritical: string[];
}

export interface ConfigImportApplyResult {
  applied: number;
  categories: ConfigCategory[];
}

export interface PortableSelectionApi {
  customers(input: { filter?: CustomerFilter; cursor?: string; limit?: number }): Promise<CustomerSelectionPage>;
  orders(input: { filter?: OrderFilter; cursor?: string; limit?: number }): Promise<OrderSelectionPage>;
  preview(input: { selection: RecordsSelection | CountOnlySelection }): Promise<SelectionPreviewResult>;
  startExport(input: { selection: StartExportSelection; passphrase: string }): Promise<unknown>;
}

export interface ConfigTransferApi {
  categories(): Promise<ConfigCategoriesResult>;
  exportConfig(input: ConfigExportInput): Promise<ConfigExportResult>;
  importPreview(input: { document: string; passphrase: string }): Promise<ConfigImportPreviewResult>;
  importApply(input: ConfigImportApplyInput): Promise<ConfigImportApplyResult>;
}

interface DynamicPortableAdmin {
  selection: {
    customers: { query(input: { filter?: CustomerFilter; cursor?: string; limit?: number }): Promise<CustomerSelectionPage> };
    orders: { query(input: { filter?: OrderFilter; cursor?: string; limit?: number }): Promise<OrderSelectionPage> };
    preview: { mutate(input: { selection: RecordsSelection | CountOnlySelection }): Promise<SelectionPreviewResult> };
  };
  startExport: { mutate(input: { selection: StartExportSelection; passphrase: string }): Promise<unknown> };
}

interface DynamicConfigAdmin {
  categories: { query(input?: Record<string, never>): Promise<ConfigCategoriesResult> };
  export: { mutate(input: ConfigExportInput): Promise<ConfigExportResult> };
  importPreview: { mutate(input: { document: string; passphrase: string }): Promise<ConfigImportPreviewResult> };
  importApply: { mutate(input: ConfigImportApplyInput): Promise<ConfigImportApplyResult> };
}

export function usePortableSelectionApi(): PortableSelectionApi {
  const client = useTRPCClient();
  return useMemo(() => {
    const portableAdmin = (client as unknown as { portable: { admin: DynamicPortableAdmin } }).portable.admin;
    return {
      customers: (input) => portableAdmin.selection.customers.query(input),
      orders: (input) => portableAdmin.selection.orders.query(input),
      preview: (input) => portableAdmin.selection.preview.mutate(input),
      startExport: (input) => portableAdmin.startExport.mutate(input),
    };
  }, [client]);
}

export function useConfigTransferApi(): ConfigTransferApi {
  const client = useTRPCClient();
  return useMemo(() => {
    const configAdmin = (client as unknown as { platform: { admin: { config: DynamicConfigAdmin } } }).platform.admin.config;
    return {
      categories: () => configAdmin.categories.query({}),
      exportConfig: (input) => configAdmin.export.mutate(input),
      importPreview: (input) => configAdmin.importPreview.mutate(input),
      importApply: (input) => configAdmin.importApply.mutate(input),
    };
  }, [client]);
}

export const CUSTOMER_STATUS_OPTIONS = [
  { value: "", label: "All statuses" },
  { value: "active", label: "Active" },
  { value: "pending_activation", label: "Pending activation" },
  { value: "suspended", label: "Suspended" },
  { value: "deactivated", label: "Deactivated" },
] as const;

export const CONFIG_REJECT_REASON_LABELS: Record<ConfigRejectReason, string> = {
  NOT_EXPORTABLE: "Cannot be imported",
  INVALID_VALUE: "Invalid value",
  DUPLICATE: "Listed twice",
  ENVIRONMENT: "Server-specific environment setting",
  SECRET: "Secret (must be re-entered manually)",
  OWNER_MANAGED: "Managed by owner only",
  INCOMPLETE_CONNECTION: "Incomplete connection configuration",
};

export const CONFIG_SKIP_REASON_LABELS: Record<ConfigSkipReason, string> = {
  ENVIRONMENT: "Server-specific environment setting",
  SECRET: "Secret (re-enter on the destination)",
  OWNER_MANAGED: "Managed by owner only",
  NOT_EXPORTABLE: "Not exportable",
  UNKNOWN_SETTING: "Not recognised by this version",
  OWNER_CAPABILITY_REQUIRED: "Requires additional owner permission",
};

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib.toFixed(1)} KiB`;
  const mib = kib / 1024;
  return `${mib.toFixed(1)} MiB`;
}

export function describeSelectionLimit(breach: SelectionLimitBreach): string {
  switch (breach.limit) {
    case "roots_customers":
      return `Too many selected customers (maximum ${breach.max.toLocaleString()}). Narrow your customer selection.`;
    case "roots_orders":
      return `Too many selected orders (maximum ${breach.max.toLocaleString()}). Narrow your order selection.`;
    case "records_per_type":
      return `This selection includes more than ${breach.max.toLocaleString()} records of one type. Select fewer records.`;
    case "objects":
      return `This selection has more than ${breach.max.toLocaleString()} files. Select fewer records.`;
    case "object_bytes":
      return `A file in this selection exceeds the ${formatBytes(breach.max)} single-file limit. Select fewer records.`;
    case "total_bytes":
      return `The files in this selection exceed the ${formatBytes(breach.max)} total size limit. Select fewer records.`;
  }
}

export const PORTABLE_SCOPE_EXPLANATION = {
  customer:
    "A selected customer brings their profile (with billing details and MFA preference) and every live order they own, including each order's full order group, items, status history, shares, current files, messages, tickets, policy acceptances, intake submissions, invoices, payments, and refunds.",
  order:
    "A selected order brings its whole order group (the first order of the project and every order added to it), the records under those orders, and the owning customer's profile.",
} as const;
