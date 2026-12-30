/** Public types of the orders module (imported by other modules through ./index.js). */
import type { DbOrTx, Tx } from "../../core/types.js";
import type { Deliverable, PacketTier, ORDER_LOCK_STATES, GRANT_ROLES, GRANT_STATUSES, NOTE_VISIBILITIES } from "./schema.js";
import type { WorkflowDefinition } from "./workflowTypes.js";
import type { OrderStatusColor } from "../../../shared/orderStatusCatalog.js";
import type { BundleQuote } from "./pricing.js";
import type { input as ZodInput } from "zod";
import type { importOrderInputSchema } from "./portable.js";

export type OrderLockState = (typeof ORDER_LOCK_STATES)[number];
export type GrantRole = (typeof GRANT_ROLES)[number];
export type GrantStatus = (typeof GRANT_STATUSES)[number];
export type NoteVisibility = (typeof NOTE_VISIBILITIES)[number];
export type OrderAccessRole = "owner" | "contributor" | "viewer" | "staff" | "admin";
export type OrderWriteKind = "order" | "sharing" | "file" | "message" | "intake" | "invoice" | "status";

export interface OrderAccessView {
  /** Internal numeric id — server-side only, never send to clients. */
  id: number;
  publicId: string;
  reference: string;
  ownerUserId: number;
  ownerPublicId: string;
  statusKey: string;
  lockState: OrderLockState;
  locked: boolean;
  readOnlyImported: boolean;
  accessRole: OrderAccessRole;
  /** Cosmetic hint: may this principal write kind=order right now. */
  canWrite: boolean;
  origin: "portal" | "import";
  version: number;
  workflowVersionId: number;
  /** Increment 05 (C4 invoices): stored totals, always set by orders (optional only for peer test fakes). `discountLabel` is the COMBINED label when a code applied. */
  discountMinor?: number;
  discountLabel?: string | null;
  /** The part of discountMinor due to the discount code (0 without a code). */
  promoDiscountMinor?: number;
  promoLabel?: string | null;
  /** discountMinor − promoDiscountMinor (bundle part; may be 0 when the code replaced the bundle discount). */
  bundleDiscountMinor?: number;
}

export interface AccessOptions {
  tx?: DbOrTx;
  /** SELECT … FOR UPDATE (only meaningful inside a transaction). */
  forUpdate?: boolean;
}

export interface OrderSummary {
  publicId: string;
  reference: string;
  projectName: string;
  statusKey: string;
  statusLabel: string;
  statusTone: string;
  /** Increment 10 (D1): resolved badge colour (state, else catalogue); null = the tone colour. */
  statusColor: OrderStatusColor | null;
  lockState: OrderLockState;
  totalMinor: number;
  currency: string;
  accessRole: OrderAccessRole;
  createdAt: Date;
  updatedAt: Date;
}

export interface OrderRef {
  id: number;
  publicId: string;
  reference: string;
  /** Part B: the order name (projectName), for storage folder tokens and copy sources. */
  name: string;
  ownerUserId: number;
  lockState: OrderLockState;
  statusKey: string;
  /** Increment 04: pinned workflow version (for phase checks via isStatusPhaseLocked). */
  workflowVersionId: number;
  /** Increment 16: when the order was created (resolves `{customer_ref}` as of that time); optional for test fakes. */
  createdAt?: Date;
  /**
   * Increment 16: the owner's customer-ID anchor (orders.owner_ref_history_id) for identity's customerRefForOrder.
   * NULL = pre-release order (resolve by createdAt); 0 = no history row at the time; N = that history row's id.
   */
  ownerRefHistoryId?: number | null;
}

export type AccessibleOrderIds = { all: true } | { all: false; orderIds: number[]; truncated: boolean };

/* ------------------------------------------------------------- portable */

export interface PortableLineItem {
  publicId: string;
  productPublicId: string | null;
  productVersion: number | null;
  name: string;
  description: string;
  features: string[];
  packetNumber: number | null;
  tier: PacketTier | null;
  outcome: string;
  timeline: string;
  deliverables: Deliverable[];
  unitPriceMinor: number;
  currency: string;
  quantity: number;
  lineTotalMinor: number;
}

export interface PortableStatusEvent {
  publicId: string;
  fromStatus: string | null;
  toStatus: string;
  actorRole: string;
  reasonCode: string;
  occurredAt: Date;
}

export interface PortableNote {
  publicId: string;
  body: string;
  createdAt: Date;
}

export interface PortableOrder {
  id: number;
  publicId: string;
  reference: string;
  retiredReferences: string[];
  /** Increment 08 (D3): null = the order is its own group root. */
  groupRootOrderId: number | null;
  groupRootPublicId: string | null;
  ownerUserId: number;
  projectName: string;
  statusKey: string;
  workflowKey: string;
  /** Narrow business archive projection, omitted for other consumers. */
  workflowVersionId?: number;
  phaseAcknowledgements?: {
    stageKey: string;
    ackSource: string;
    ackAt: Date | null;
    noteAccepted: boolean;
    ackPolicyAcceptancePublicId: string | null;
    ackPolicyVersion: number | null;
  }[];
  lockState: OrderLockState;
  subtotalMinor: number;
  discountMinor: number;
  discountLabel: string | null;
  promoDiscountMinor: number;
  promoLabel: string | null;
  totalMinor: number;
  currency: string;
  origin: "portal" | "import";
  createdAt: Date;
  updatedAt: Date;
  submittedAt: Date | null;
  /** Increment 09 (D2): null for a live order. */
  trash: { trashedAt: Date; batchId: string | null; reason: string | null; purgeStartedAt: Date | null; purgedAt: Date | null } | null;
  lineItems: PortableLineItem[];
  statusHistory: PortableStatusEvent[];
  customerNotes: PortableNote[];
}

export interface PortableSelection {
  includePhaseAcknowledgements?: boolean;
  after?: number;
  limit: number;
  customerIds?: number[];
  orderIds?: number[];
  /** Increment 08 (D3): orders whose id OR group_root_order_id is in the list (whole groups). */
  groupRootIds?: number[];
  /**
   * Increment 24 (L6): with both `customerIds` and `groupRootIds`, match orders of those customers OR in those groups
   * (a mixed records selection). Default: every given filter must match.
   */
  union?: boolean;
  /** Increment 09 (D2): include trashed orders and tombstones (whole-installation export only). Default: live only. */
  includeTrashed?: boolean;
}

export type ImportOrderInput = ZodInput<typeof importOrderInputSchema>;
export type { ImportReceipt as ImportOrderResult } from "./portable.js";

export interface OrderSearchHit {
  publicId: string;
  reference: string;
  projectName: string;
  statusLabel: string;
  /** Increment 10 (D1). */
  statusTone: string;
  statusColor: OrderStatusColor | null;
  updatedAt: Date;
}

export type { WorkflowDefinition, Tx };

/* ------------------------------------------------------- increment 02 */

export type { Deliverable, PacketTier };
export type { BundleRule } from "./settings.js";
export type { BundleQuote };
export type {
  CatalogActor,
  CatalogGroupView,
  CatalogProductView,
  CatalogSystemActor,
  OfferingsImportInput,
  OfferingsImportResult,
} from "./catalog.js";

/** Server-computed price of a selection (`orders.quote`); the same figures `orders.create` stores. */
export interface OrderQuote {
  currency: string;
  subtotalMinor: number;
  discountMinor: number;
  discountLabel: string | null;
  totalMinor: number;
  bundle: BundleQuote | null;
  /** Increment 05: the code's part of discountMinor and its label; null without a code. */
  promo: { label: string; promoDiscountMinor: number } | null;
}

/** Trusted production scope for P101/P201 payloads (`OrdersModule.getProductionScope`). */
export interface OrderProductionScope {
  orderId: number;
  orderPublicId: string;
  reference: string;
  createdAt: Date;
  projectName: string;
  ownerUserId: number;
  statusKey: string;
  /** True when the current status is classified as canceled (`isCanceledStatus`: key or `order_status_catalog.category === "canceled"`). */
  statusCanceled: boolean;
  lockState: OrderLockState;
  origin: "portal" | "import";
  /** One entry per packet, ascending packet number. */
  packets: { packetNumber: number; tier: PacketTier }[];
  /** Line items without a packet number. */
  otherItemCount: number;
  /** Increment 28.6 (A2): order total, currency & payment state for server-owned payment settlement callout. */
  totalMinor?: number;
  currency?: string;
  paymentState?: string;
}
