/**
 * The narrow slices of peer modules that orders calls, resolved at call time from `deps.services`.
 * A missing method fails closed (UNAVAILABLE) instead of silently skipping a security step.
 */
import { DomainError } from "../../core/errors.js";
import type { DbOrTx, Logger, Tx } from "../../core/types.js";
import type { Services } from "../../container.js";
import type { UserRole } from "../../../shared/domain.js";

export interface OrdersUserView {
  id: number;
  publicId: string;
  role: UserRole;
  status: string;
  email: string;
  name: string;
  customerRef: string | null;
}

export interface IdentityPort {
  getUser(userId: number, opts?: { tx?: DbOrTx; forUpdate?: boolean }): Promise<OrdersUserView | null>;
  getUserByPublicId(publicId: string, opts?: { tx?: DbOrTx; forUpdate?: boolean }): Promise<OrdersUserView | null>;
}

export interface FilesPort {
  reassignOrderFiles(orderId: number, ownerUserId: number, tx: Tx): Promise<void>;
}

export interface FileLockPort {
  autoLockPhaseFilesInTx(
    tx: Tx,
    input: { orderId: number; orderPublicId: string; stageKey?: string | null; statusKeys?: readonly string[]; trigger: string; correlationId?: string },
  ): Promise<{ lockedCount: number; alreadyLockedCount: number; totalCount: number; correlationId: string }>;
  liftAutoSubmissionLocksInTx(
    tx: Tx,
    input: { orderId: number; orderPublicId: string; stageKey?: string | null; statusKeys?: readonly string[]; trigger: string; correlationId?: string },
  ): Promise<{ unlockedCount: number; manualPreservedCount: number; correlationId: string }>;
}

export interface EngagementPort {
  notify(input: { userId: number; kind: string; title: string; body: string; link?: string; idempotencyKey?: string; skipEmail?: boolean }, tx?: Tx): Promise<unknown>;
}

const unavailable = (reason: string) =>
  new DomainError("UNAVAILABLE", reason, "This action is temporarily unavailable. Please try again later.");

function method<T>(holder: unknown, name: string): T | null {
  if (holder && typeof (holder as Record<string, unknown>)[name] === "function") {
    const fn = (holder as Record<string, (...args: unknown[]) => unknown>)[name]!;
    return fn.bind(holder) as T;
  }
  return null;
}

export function identityPort(services: Services): IdentityPort {
  const holder = (services as Partial<Services>).identity;
  const getUser = method<IdentityPort["getUser"]>(holder, "getUser");
  const getUserByPublicId = method<IdentityPort["getUserByPublicId"]>(holder, "getUserByPublicId");
  if (!getUser || !getUserByPublicId) throw unavailable("IDENTITY_UNAVAILABLE");
  return { getUser, getUserByPublicId };
}

/** Increment 08 (D2): identity's name parts for the reference stem (identity maintainer's D1 port). */
export interface NameParts {
  firstName: string;
  lastName: string;
  preferredName: string | null;
  customerRef: string | null;
}

/**
 * Reads `identity.users.namePartsInTx` inside the caller's tx. While that port is absent (older identity module), the
 * parts are derived from the display name the same way identity does: first token / last token. Never logged.
 */
export async function namePartsInTx(services: Services, tx: DbOrTx, userId: number): Promise<NameParts> {
  const users = ((services as Partial<Services>).identity as { users?: unknown } | undefined)?.users;
  const fn = method<(tx: DbOrTx, userId: number) => Promise<NameParts>>(users, "namePartsInTx");
  if (fn) return fn(tx, userId);
  const user = await identityPort(services).getUser(userId, { tx });
  if (!user) throw unavailable("IDENTITY_UNAVAILABLE");
  const tokens = user.name.normalize("NFC").trim().split(/\s+/).filter(Boolean);
  return { firstName: tokens[0] ?? "", lastName: tokens.length > 1 ? tokens[tokens.length - 1]! : "", preferredName: null, customerRef: user.customerRef };
}

/** Increment 16: name parts plus the owner's customer-ID anchor, from ONE locked read (identity's orderOwnerRefInTx). */
export interface OrderOwnerRef extends NameParts {
  /** 0 = no customer_ref_history row; N = latest row id; null = identity has no anchor port (pre-release rule). */
  refHistoryId: number | null;
}

/**
 * Increment 16 (B): `identity.users.orderOwnerRefInTx` — locks the owner's users row FOR UPDATE and reads the latest
 * history id (current reads), so the reference stem and the anchor agree. Without that port (older identity module)
 * the name parts come from `namePartsInTx` and the anchor is null (the order keeps the pre-release timestamp rule).
 */
export async function orderOwnerRefInTx(services: Services, tx: Tx, userId: number): Promise<OrderOwnerRef> {
  const users = ((services as Partial<Services>).identity as { users?: unknown } | undefined)?.users;
  const fn = method<(tx: Tx, userId: number) => Promise<NameParts & { refHistoryId: number }>>(users, "orderOwnerRefInTx");
  if (fn) {
    const ref = await fn(tx, userId);
    return { firstName: ref.firstName, lastName: ref.lastName, preferredName: ref.preferredName, customerRef: ref.customerRef, refHistoryId: ref.refHistoryId };
  }
  return { ...(await namePartsInTx(services, tx, userId)), refHistoryId: null };
}

/**
 * Increment 16: the anchor equivalent to the legacy rule at `at` (identity's refHistoryIdAtInTx; call only while the
 * owner's row is held). number = anchor; null = no anchor gives exactly the legacy answer (caller refuses);
 * undefined = identity has no such port (caller keeps the pre-release NULL anchor).
 */
export async function refHistoryIdAtInTx(services: Services, tx: Tx, userId: number, at: Date): Promise<number | null | undefined> {
  const users = ((services as Partial<Services>).identity as { users?: unknown } | undefined)?.users;
  const fn = method<(tx: Tx, userId: number, at: Date) => Promise<number | null>>(users, "refHistoryIdAtInTx");
  return fn ? fn(tx, userId, at) : undefined;
}

export function filesPort(services: Services): FilesPort {
  const fn = method<FilesPort["reassignOrderFiles"]>((services as Partial<Services>).files, "reassignOrderFiles");
  if (!fn) throw unavailable("FILES_UNAVAILABLE");
  return { reassignOrderFiles: fn };
}

/** Increment 28.5 (R5): optional tx-aware file lock port (absent only in standalone orders unit tests without files). */
export function fileLockPort(services: Services): FileLockPort | null {
  const files = (services as Partial<Services>).files;
  const autoLock = method<FileLockPort["autoLockPhaseFilesInTx"]>(files, "autoLockPhaseFilesInTx");
  const lift = method<FileLockPort["liftAutoSubmissionLocksInTx"]>(files, "liftAutoSubmissionLocksInTx");
  return autoLock && lift ? { autoLockPhaseFilesInTx: autoLock, liftAutoSubmissionLocksInTx: lift } : null;
}

/** Notifications are best-effort side channels; absence is tolerated (returns null). */
export function engagementPort(services: Services): EngagementPort | null {
  const fn = method<EngagementPort["notify"]>((services as Partial<Services>).engagement, "notify");
  return fn ? { notify: fn } : null;
}

export interface CompliancePort {
  assertRequiredPoliciesAccepted(userId: number, opts?: { audience?: "customer" | "staff"; tx?: DbOrTx }): Promise<void>;
}

/** Policy-acceptance gate for order creation. Absent compliance module ⇒ null (gate not installed). */
export function compliancePort(services: Services): CompliancePort | null {
  const fn = method<CompliancePort["assertRequiredPoliciesAccepted"]>((services as Partial<Services>).compliance, "assertRequiredPoliciesAccepted");
  return fn ? { assertRequiredPoliciesAccepted: fn } : null;
}

/**
 * Increment 05 (C3, the lead's decision G-C3-02): authoritative payment exposure of one order from compliance (billing),
 * read in the cancelling transaction with the order's invoices locked. Not the display summary. Partial payments
 * count in grossPaidMinor. Absent ⇒ null ⇒ orders never releases a redemption automatically (fail closed).
 */
export interface OrderPaymentExposure {
  grossPaidMinor: number;
  payableInvoiceOpen: boolean;
  providerCapturePending: boolean;
  /**
   * The lead's scope decision (closes G-C3-02): true when ANY provider payment attempt row has ever been created for the
   * order, whatever its status (failed, cancelled, expired, ambiguous). Missing ⇒ treated as true (stays used).
   */
  providerAttemptEver: boolean;
}
export type OrderPaymentExposurePort = (tx: Tx, orderPublicId: string) => Promise<OrderPaymentExposure>;
export function paymentExposurePort(services: Services): OrderPaymentExposurePort | null {
  return method<OrderPaymentExposurePort>((services as Partial<Services>).compliance, "orderPaymentExposureInTx");
}

export type OrderPaymentSettlementInTxPort = (
  tx: Tx,
  principal: import("../../core/types.js").SessionPrincipal,
  input: {
    orderPublicId: string;
    settlement: "invoice_customer" | "paid_outside" | "no_charge";
    method?: "cash" | "check" | "bank_transfer" | "card_offline" | "other" | undefined;
    reference?: string | undefined;
    idempotencyKey: string;
    correlationId?: string | undefined;
  },
) => Promise<{
  invoicePublicId: string;
  invoiceNumber: string;
  settlement: "invoice_customer" | "paid_outside" | "no_charge";
  paymentState: "unpaid" | "paid";
}>;

export function orderPaymentSettlementPort(services: Services): OrderPaymentSettlementInTxPort | null {
  return method<OrderPaymentSettlementInTxPort>((services as Partial<Services>).compliance, "settleOrderPaymentInTx");
}

export type OrderInvoiceSummaryInTxPort = (
  orderPublicId: string,
  dbOrTx?: DbOrTx,
) => Promise<{ hasNonVoidInvoice: boolean; latestInvoicePublicId: string | null; latestInvoiceNumber: string | null }>;

export function orderInvoiceSummaryPort(services: Services): OrderInvoiceSummaryInTxPort | null {
  return method<OrderInvoiceSummaryInTxPort>((services as Partial<Services>).compliance, "getOrderInvoiceSummaryInTx");
}

/**
 * Strictly conservative release fence: true only for a well-formed answer proving nothing was paid, no invoice is
 * payable, and no provider payment attempt was ever created. Anything else (or a missing field) ⇒ stays used.
 */
export function releaseIsSafe(exposure: unknown): boolean {
  if (!exposure || typeof exposure !== "object") return false;
  const e = exposure as Partial<OrderPaymentExposure>;
  return e.grossPaidMinor === 0 && e.payableInvoiceOpen === false && e.providerCapturePending === false && e.providerAttemptEver === false;
}

/* ---------------- Increment 05 (C3): promotions port, binding signatures from INCREMENT_05_CONTRACT §3 ---------------- */

export interface PromotionLine {
  productPublicId: string;
  packetNumber: number | null;
  tierKey: string | null;
  lineTotalMinor: number;
}
export interface PromotionContext {
  /** Raw input; normalised by promotions. Never logged. */
  code: string;
  /** The order owner, not the actor. */
  customerUserId: number;
  actorUserId: number;
  currency: string;
  lines: readonly PromotionLine[];
  subtotalMinor: number;
  /** 0 when the bundle rule did not apply. */
  bundleDiscountMinor: number;
  bundleLabel: string | null;
}
export interface PromotionOutcome {
  promoPublicId: string;
  /** Customer-facing label. */
  label: string;
  /** The part due to the code. */
  promoDiscountMinor: number;
  /** May be 0 when the code replaced the bundle discount. */
  bundleDiscountMinor: number;
  /** Total discount to store on the order. */
  discountMinor: number;
  /** Combined label for order and invoice. */
  discountLabel: string;
  totalMinor: number;
}
export interface PromotionsPort {
  preview(ctx: PromotionContext, opts?: { tx?: DbOrTx }): Promise<PromotionOutcome>;
  redeemInTx(tx: Tx, ctx: PromotionContext & { orderPublicId: string; correlationId: string }): Promise<PromotionOutcome>;
  releaseForOrderInTx(tx: Tx, input: { orderPublicId: string; reason: "order_cancelled" }): Promise<{ released: boolean }>;
  /** Optional: `feature.promotions`. When present and false, orders refuses codes with the uniform error. */
  isEnabled?(opts?: { tx?: DbOrTx }): Promise<boolean>;
  /**
   * Optional (C1, SIEM maintainer): runs `fn` OUTSIDE any orders transaction — rate limits, lockout check, and durable
   * recording of a PROMO_NOT_APPLICABLE refusal after `fn`'s transaction has rolled back. Orders wraps quote and
   * create with it whenever a code is present; never used inside a caller-held tx (checkout).
   */
  guardAttempt?<T>(actorUserId: number, fn: () => Promise<T>): Promise<T>;
}

/** The one message for every refusal that must not reveal whether a code exists (contract D3). */
export const promoNotApplicable = () => new DomainError("VALIDATION", "PROMO_NOT_APPLICABLE", "This code cannot be applied.");

/** Promotions module, or null when it is absent (callers refuse a code with the uniform error). */
export function promotionsPort(services: Services): PromotionsPort | null {
  const holder: unknown = (services as unknown as Partial<Record<string, unknown>>).promotions;
  const preview = method<PromotionsPort["preview"]>(holder, "preview");
  const redeemInTx = method<PromotionsPort["redeemInTx"]>(holder, "redeemInTx");
  const releaseForOrderInTx = method<PromotionsPort["releaseForOrderInTx"]>(holder, "releaseForOrderInTx");
  if (!preview || !redeemInTx || !releaseForOrderInTx) return null;
  const isEnabled = method<NonNullable<PromotionsPort["isEnabled"]>>(holder, "isEnabled");
  const guardAttempt = method<NonNullable<PromotionsPort["guardAttempt"]>>(holder, "guardAttempt");
  return { preview, redeemInTx, releaseForOrderInTx, ...(isEnabled ? { isEnabled } : {}), ...(guardAttempt ? { guardAttempt } : {}) };
}

/** Runs `fn` under the promotions attempt guard when a code is present (and the port offers it); otherwise as is. */
export function withPromoAttemptGuard<T>(services: Services, promoCode: string | undefined, actorUserId: number, fn: () => Promise<T>): Promise<T> {
  if (promoCode === undefined) return fn();
  const port = promotionsPort(services);
  return port?.guardAttempt ? port.guardAttempt(actorUserId, fn) : fn();
}

/** Port for a code, or the uniform refusal when the module is absent or `feature.promotions` is off. */
export async function requirePromotions(services: Services, tx?: DbOrTx): Promise<PromotionsPort> {
  const port = promotionsPort(services);
  if (!port) throw promoNotApplicable();
  if (port.isEnabled && !(await port.isEnabled(tx ? { tx } : undefined))) throw promoNotApplicable();
  return port;
}

/**
 * Increment 27 (C8 / N-27g, LD-27-1): an account's display name for "last edited by", through identity's own ports.
 * Identity's `users.displayNameInTx` alone decides (its one erased definition, `isErasedUserRow`: purge timestamps only,
 * never a reason label; plus trash); nothing here knows a column or an encryption context. The trimmed name, or null when identity answers null, throws, or the
 * port is missing (fail closed to the neutral label). Never the e-mail address.
 */
export async function editorDisplayNameInTx(
  services: Services,
  tx: DbOrTx,
  userId: number,
  logger?: Logger,
): Promise<string | null> {
  const identity = (services as Partial<Services>).identity;
  const displayName = method<(tx: DbOrTx, userId: number) => Promise<string | null>>((identity as { users?: unknown } | undefined)?.users, "displayNameInTx");
  if (!displayName) return null;
  try {
    return await displayName(tx, userId);
  } catch {
    logger?.warn("workflow editor display name unavailable", {
      code: "WORKFLOW_EDITOR_NAME_UNAVAILABLE",
    });
    return null;
  }
}
