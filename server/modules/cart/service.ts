/**
 * Server-side Cart & Checkout business logic (Increment 04, Package L).
 * Owner: recovery ops maintainer.
 *
 * Security & business invariants:
 *  - Feature `cart` defaults OFF; all customer operations fail closed (`NOT_FOUND: CART_FEATURE_DISABLED`) when off.
 *  - Customer ownership re-evaluated on every read/write; cross-customer IDs yield `NOT_FOUND` + `authz.cart.denied`.
 *  - Prices, bundle rules, and tax are ALWAYS recomputed on the server from the live catalogue and compliance settings.
 *  - Checkout creates the order and one issued invoice atomically in ONE DB transaction (`tx`), then invokes
 *    `payments.startCheckout` outside `tx` (no DB locks held across outbound HTTPS).
 *  - `getCheckoutStatus` is strictly read-only and NEVER marks an invoice or attempt paid (Decision 12).
 *  - `restoreCheckout` is an idempotent `POST` mutation that cancels unpaid attempts and refuses if already paid.
 */
import { and, asc, desc, eq, inArray, like, lt, lte, or } from "drizzle-orm";
import { roleHasCapability } from "../../../shared/capabilities.js";
import type { ModuleDeps, Services } from "../../container.js";
import { conflict, DomainError, forbidden, notFound, validation } from "../../core/errors.js";
import { ulid, ULID_PATTERN } from "../../core/ids.js";
import type { ClaimedJob, DbOrTx, JobResult, ModuleHealth, SessionPrincipal, Tx } from "../../core/types.js";
import { liveUserPredicate } from "../identity/live.js";
import { users } from "../identity/schema.js";
import type { CatalogGroupView, CatalogProductView } from "../orders/catalog.js";
import { readSetting } from "../platform/index.js";
import {
  assertValidPromotionOutcome,
  cartBillingProfilePort,
  cartCompliancePort,
  cartOrdersPort,
  cartPaymentsPort,
  computeCartBundlePricing,
  createCartActorCheck,
  isPromotionsEnabledForCart,
  PROMO_SPECIFIC_REASON_CODES,
  promoNotApplicable,
  requireCartPromotionsPort,
  type CartAddOnTarget,
  type CartPromotionContext,
} from "./ports.js";
import { cartItems, carts, type CartItemRow, type CartRow } from "./schema.js";
import { CART_ABANDONED_TTL_HOURS, CART_FEATURE_FLAG } from "./settings.js";
import {
  addItemsInputSchema,
  billingDetailsSchema,
  checkoutInputSchema,
  saveDraftDetailsInputSchema,
  setCartTargetInputSchema,
  type AdminOpenCartDetail,
  type AdminOpenCartSummary,
  type BillingDetails,
  type BillingDetailsInput,
  type CartAddToOrderView,
  type CartAppliedPromoView,
  type CartLineView,
  type CartModule,
  type CartPromoNoticeView,
  type CartTierOptionView,
  type CartTotalsView,
  type CartView,
  type CheckoutCartResult,
  type CheckoutConfirmationState,
  type CheckoutPaymentFailureClass,
  type PacketTierName,
  type RestoreCheckoutResult,
} from "./types.js";
import {
  createCartTrashParticipant,
  isCheckoutOrderLive,
  isMysqlDeadlockError,
  lockRestoreOrdersFenceInTx,
  shareLockLiveAddOnTargetInTx,
} from "./trash.js";
import { createCartUpsellService } from "./upsell.js";
import type { z } from "zod";

export const CART_JOB_EXPIRE_ABANDONED = "cart.abandoned.expire";
export const CART_SCHEDULE_EXPIRE_ABANDONED = "cart.abandoned.hourly";
const MAX_CART_LINES = 50;
const MAX_ADMIN_PAGE = 100;

function encodeCartCursor(id: number): string {
  return Buffer.from(`c:${id}`, "utf8").toString("base64url");
}

function decodeCartCursor(cursor: string | undefined): number | null {
  if (!cursor) return null;
  const raw = Buffer.from(cursor, "base64url").toString("utf8");
  const match = /^c:(\d{1,15})$/.exec(raw);
  if (!match) throw validation("INVALID_CURSOR", "The list position is not valid. Reload the list.");
  return Number(match[1]);
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

const staleCartVersion = () =>
  conflict("STALE_VERSION", "Your cart was updated in another tab or window. Review the refreshed cart and try again.");

const cartFeatureDisabled = () => notFound("CART_FEATURE_DISABLED");

const cartNotFound = () => notFound("CART_NOT_FOUND");

function parseCartInput<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.output<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw validation("VALIDATION_FAILED", first?.message ?? "Invalid checkout input.");
  }
  return parsed.data;
}

interface IndexedCatalogProduct {
  product: CatalogProductView;
  groupName: string;
  tierOptions: CartTierOptionView[];
}

function indexCatalog(groups: readonly CatalogGroupView[]): Map<string, IndexedCatalogProduct> {
  const map = new Map<string, IndexedCatalogProduct>();
  for (const group of groups) {
    const tierOptions: CartTierOptionView[] = group.products
      .filter((p): p is CatalogProductView & { tier: PacketTierName } => p.packetNumber !== null && p.tier !== null && p.active)
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((p) => ({
        productPublicId: p.publicId,
        tier: p.tier,
        name: p.name,
        priceMinor: p.priceMinor,
        currency: p.currency,
        timeline: p.timeline,
      }));
    for (const product of group.products) {
      map.set(product.publicId, {
        product,
        groupName: group.name,
        tierOptions: product.packetNumber !== null ? tierOptions : [],
      });
    }
  }
  return map;
}

function formatBillingMemo(billing: BillingDetailsInput): string {
  const parts: string[] = [`Bill to: ${billing.fullName}`];
  if (billing.company) parts.push(billing.company);
  const locality = [billing.city, billing.region, billing.postalCode, billing.country].filter(Boolean).join(", ");
  if (locality) parts.push(locality);
  if (billing.taxId) parts.push(`Tax ID: ${billing.taxId}`);
  return parts.join(" · ").slice(0, 950);
}

const KNOWN_PAYMENT_FAILURE_CLASSES = new Set<CheckoutPaymentFailureClass>([
  "configuration",
  "egress",
  "provider_auth",
  "provider_permission",
  "provider_request",
  "provider_transient",
  "provider_response",
  "untrusted_redirect_url",
  "below_minimum",
  "currency_mismatch",
  "order_locked",
  "unknown",
]);

function mapReasonCodeToFailureClass(reasonCode: string): CheckoutPaymentFailureClass {
  switch (reasonCode) {
    case "AMOUNT_BELOW_PROVIDER_MINIMUM":
      return "below_minimum";
    case "CURRENCY_MISMATCH":
      return "currency_mismatch";
    case "ORDER_LOCKED":
    case "ORDER_CANCELLED":
    case "IMPORTED_INVOICE_READ_ONLY":
    case "INVOICE_VOIDED":
      return "order_locked";
    case "PROVIDER_NOT_CONFIGURED":
    case "PROVIDER_VERIFICATION_STALE":
    case "ONLINE_PAYMENT_DISABLED":
    case "STRIPE_KEY_MODE_MISMATCH":
    case "SQUARE_CONFIGURATION_INVALID":
      return "configuration";
    case "STRIPE_AUTH_INVALID_KEY":
      return "provider_auth";
    case "STRIPE_KEY_MISSING_PERMISSION":
      return "provider_permission";
    case "STRIPE_UNTRUSTED_REDIRECT_URL":
      return "untrusted_redirect_url";
    case "STRIPE_MODE_MISMATCH":
    case "STRIPE_INVALID_JSON":
    case "STRIPE_INVALID_SESSION_ID":
    case "SQUARE_RESPONSE_INVALID":
      return "provider_response";
    case "STRIPE_INVALID_REQUEST":
    case "SQUARE_REQUEST_REFUSED":
      return "provider_request";
    case "STRIPE_RATE_LIMITED":
    case "STRIPE_UPSTREAM_5XX":
    case "STRIPE_NETWORK_TIMEOUT":
    case "PAYMENTS_START_TRANSIENT_FAILURE":
      return "provider_transient";
    default:
      return /^EGRESS_/u.test(reasonCode) ? "egress" : "unknown";
  }
}

function customerSafePaymentUnavailableMessage(failureClass: CheckoutPaymentFailureClass): string {
  switch (failureClass) {
    case "configuration":
    case "provider_auth":
    case "provider_permission":
    case "egress":
      return "Online card payment is temporarily unavailable while payment settings are being updated. Your order and invoice are ready.";
    case "below_minimum":
      return "This invoice balance is below the online card payment minimum. Open your invoice for payment options.";
    case "currency_mismatch":
      return "Online card payment is not available in this invoice's currency. Open your invoice for payment instructions.";
    case "order_locked":
      return "Online payment is not available for this order right now. Open your invoice for details.";
    default:
      return "We could not open the secure payment page right now. You can select Pay now to try again or open your invoice.";
  }
}

function classifyPostCommitPaymentFailure(err: unknown): {
  reasonCode: string;
  attemptPublicId: string | null;
  failureClass: CheckoutPaymentFailureClass;
  explicitOnlineAvailable: boolean | null;
  safeMessage: string;
} {
  const reasonCode =
    err instanceof DomainError && /^[A-Z0-9_]{2,64}$/u.test(err.reasonCode)
      ? err.reasonCode
      : "PAYMENT_START_FAILED";
  const details = err instanceof DomainError ? err.details : undefined;
  const rawAttemptId = details?.attemptPublicId;
  const attemptPublicId =
    typeof rawAttemptId === "string" && ULID_PATTERN.test(rawAttemptId) ? rawAttemptId : null;
  const rawFailureClass = details?.failureClass;
  const failureClass =
    typeof rawFailureClass === "string" && KNOWN_PAYMENT_FAILURE_CLASSES.has(rawFailureClass as CheckoutPaymentFailureClass)
      ? (rawFailureClass as CheckoutPaymentFailureClass)
      : mapReasonCodeToFailureClass(reasonCode);
  const explicitOnlineAvailable =
    typeof details?.onlinePaymentAvailable === "boolean" ? details.onlinePaymentAvailable : null;
  return {
    reasonCode,
    attemptPublicId,
    failureClass,
    explicitOnlineAvailable,
    safeMessage: customerSafePaymentUnavailableMessage(failureClass),
  };
}

export function createCartService(deps: ModuleDeps): CartModule {
  const actorCheck = createCartActorCheck(deps.services, deps.clock);

  const encryptNote = (note: string, cartPublicId: string): string | null =>
    note.length > 0 ? deps.crypto.encrypt(note, `carts.note:${cartPublicId}`) : null;

  const decryptNote = (noteEnc: string | null, cartPublicId: string): string => {
    if (!noteEnc) return "";
    try {
      return deps.crypto.decrypt(noteEnc, `carts.note:${cartPublicId}`);
    } catch {
      deps.logger.warn("cart note could not be decrypted", { cartPublicId });
      return "";
    }
  };

  const encryptBilling = (billing: BillingDetailsInput | null, cartPublicId: string): string | null =>
    billing ? deps.crypto.encrypt(JSON.stringify(billing), `carts.billing:${cartPublicId}`) : null;

  const decryptBilling = (billingEnc: string | null, cartPublicId: string): BillingDetails | null => {
    if (!billingEnc) return null;
    try {
      const raw = JSON.parse(deps.crypto.decrypt(billingEnc, `carts.billing:${cartPublicId}`)) as unknown;
      const parsed = billingDetailsSchema.safeParse(raw);
      return parsed.success ? parsed.data : null;
    } catch {
      deps.logger.warn("cart billing details could not be decrypted", { cartPublicId });
      return null;
    }
  };

  /** Encrypts raw promo code with cart-bound AAD (`carts.promo_code:<publicId>`). Never log raw codes! */
  const encryptPromoCode = (code: string, cartPublicId: string): string =>
    deps.crypto.encrypt(code, `carts.promo_code:${cartPublicId}`);

  const decryptPromoCode = (promoEnc: string | null, cartPublicId: string): string | null => {
    if (!promoEnc) return null;
    try {
      return deps.crypto.decrypt(promoEnc, `carts.promo_code:${cartPublicId}`);
    } catch {
      deps.logger.warn("cart promotional code ciphertext could not be decrypted", { cartPublicId });
      return null;
    }
  };

  async function denyCartAuthz(
    principal: SessionPrincipal,
    reasonCode: string,
    resource: { type: string; publicId?: string | null } = { type: "cart" },
  ): Promise<void> {
    await deps.audit.record({
      category: "security",
      eventName: "authz.cart.denied",
      action: "authorize",
      outcome: "denied",
      severity: "WARN",
      reasonCode,
      actor: { userId: principal.userId, role: principal.role },
      resource,
    });
  }

  async function assertCustomerPrecheck(principal: SessionPrincipal): Promise<void> {
    if (principal.state !== "full" || principal.pendingSteps.length > 0) {
      await denyCartAuthz(principal, "REMEDIATION_SESSION");
      throw new DomainError("REMEDIATION_REQUIRED", "ACCOUNT_STEP_PENDING", "Please finish securing your account to continue.");
    }
    if (principal.role !== "customer" || !roleHasCapability(principal.role, "orders.create")) {
      await denyCartAuthz(principal, "CUSTOMER_ROLE_REQUIRED");
      throw forbidden("CUSTOMER_ROLE_REQUIRED");
    }
  }

  async function assertStaffCartReadPrecheck(principal: SessionPrincipal): Promise<void> {
    if (principal.state !== "full" || principal.pendingSteps.length > 0) {
      await denyCartAuthz(principal, "REMEDIATION_SESSION", { type: "cart_admin" });
      throw new DomainError("REMEDIATION_REQUIRED", "ACCOUNT_STEP_PENDING", "Please finish securing your account to continue.");
    }
    if ((principal.role !== "staff" && principal.role !== "admin") || !roleHasCapability(principal.role, "carts.read_all")) {
      await denyCartAuthz(principal, "CAPABILITY_NOT_GRANTED", { type: "cart_admin" });
      throw forbidden("CAPABILITY_NOT_GRANTED");
    }
  }

  async function assertCartEnabled(tx?: Tx): Promise<void> {
    const enabled = await deps.settings.isFeatureEnabled(CART_FEATURE_FLAG.flag, tx);
    if (!enabled) throw cartFeatureDisabled();
  }

  function mapRowsToLiveLines(
    itemRows: readonly CartItemRow[],
    catalogMap: ReadonlyMap<string, IndexedCatalogProduct>,
  ): CartLineView[] {
    return itemRows.map((row) => {
      const entry = catalogMap.get(row.productPublicId);
      if (!entry || !entry.product.active) {
        const unitPriceMinor = row.snapshotUnitPriceMinor ?? 0;
        const currency = row.snapshotCurrency ?? "USD";
        return {
          itemPublicId: row.publicId,
          productPublicId: row.productPublicId,
          packetNumber: row.packetNumber ?? null,
          groupName: entry?.groupName ?? "Unavailable item",
          tier: (row.snapshotTier as PacketTierName | null) ?? null,
          tierOptions: [],
          name: row.snapshotName ?? "Unavailable catalogue item",
          description: "",
          outcome: "",
          timeline: "",
          quantity: row.quantity,
          unitPriceMinor,
          lineTotalMinor: unitPriceMinor * row.quantity,
          currency,
          available: false,
        };
      }
      const p = entry.product;
      const lineTotalMinor = p.priceMinor * row.quantity;
      if (!Number.isSafeInteger(lineTotalMinor)) {
        throw validation("AMOUNT_TOO_LARGE", "The cart total is too large.");
      }
      return {
        itemPublicId: row.publicId,
        productPublicId: p.publicId,
        packetNumber: p.packetNumber,
        groupName: entry.groupName,
        tier: p.tier,
        tierOptions: entry.tierOptions,
        name: p.name,
        description: p.description,
        outcome: p.outcome,
        timeline: p.timeline,
        quantity: row.quantity,
        unitPriceMinor: p.priceMinor,
        lineTotalMinor,
        currency: p.currency,
        available: true,
      };
    });
  }

  /** Computes live line items + server totals from active catalogue, bundle rule, promotions, and compliance tax rate. */
  async function computeLiveLinesAndTotals(
    itemRows: readonly CartItemRow[],
    catalogMap: ReadonlyMap<string, IndexedCatalogProduct>,
    bundleRule: Awaited<ReturnType<ReturnType<typeof cartOrdersPort>["getBundleRule"]>>,
    billingCountry: string | null,
    billingRegion: string | null,
    tx?: DbOrTx,
    promoInput?: {
      ownerUserId: number;
      actorUserId: number;
      hasStoredPromo: boolean;
      storedCode: string | null;
      storedLabel: string | null;
    },
  ): Promise<{
    lines: CartLineView[];
    hasUnavailableItems: boolean;
    mixedCurrency: boolean;
    totals: CartTotalsView;
    promoNotice: CartPromoNoticeView | null;
  }> {
    const lines = mapRowsToLiveLines(itemRows, catalogMap);

    const availableLines = lines.filter((l) => l.available);
    const hasUnavailableItems = availableLines.length !== lines.length;
    const currencies = new Set(availableLines.map((l) => l.currency));
    const mixedCurrency = currencies.size > 1;
    const currency = currencies.size === 1 ? [...currencies][0]! : null;

    if (availableLines.length === 0 || mixedCurrency || !currency) {
      const promoNotice: CartPromoNoticeView | null = promoInput?.hasStoredPromo
        ? {
            reasonCode: "PROMO_NOT_ELIGIBLE_ITEMS",
            message: "Add eligible items to your cart to apply your discount code.",
            previousLabel: promoInput.storedLabel,
          }
        : null;
      return {
        lines,
        hasUnavailableItems,
        mixedCurrency,
        promoNotice,
        totals: {
          currency,
          subtotalMinor: 0,
          discountMinor: 0,
          discountLabel: null,
          subtotalAfterDiscountMinor: 0,
          taxRateBps: 0,
          taxMinor: 0,
          totalMinor: 0,
          bundle: null,
          promo: null,
        },
      };
    }

    const bundlePricing = computeCartBundlePricing(
      availableLines.map((l) => ({
        packetNumber: l.packetNumber,
        quantity: l.quantity,
        lineTotalMinor: l.lineTotalMinor,
      })),
      bundleRule,
    );

    let discountMinor = bundlePricing.discountMinor;
    let discountLabel = bundlePricing.discountLabel;
    let subtotalAfterDiscountMinor = bundlePricing.subtotalAfterDiscountMinor;
    let appliedPromo: CartAppliedPromoView | null = null;
    let promoNotice: CartPromoNoticeView | null = null;

    if (promoInput?.hasStoredPromo) {
      if (!promoInput.storedCode) {
        promoNotice = {
          reasonCode: "PROMO_NOT_APPLICABLE",
          message: "Your previously applied discount code is no longer valid and was removed from the total.",
          previousLabel: promoInput.storedLabel,
        };
      } else {
        try {
          const promoPort = await requireCartPromotionsPort(deps.services, tx);
          const promoCtx: CartPromotionContext = {
            code: promoInput.storedCode,
            customerUserId: promoInput.ownerUserId,
            actorUserId: promoInput.actorUserId,
            currency,
            lines: availableLines.map((l) => ({
              productPublicId: l.productPublicId,
              packetNumber: l.packetNumber,
              tierKey: l.tier,
              lineTotalMinor: l.lineTotalMinor,
            })),
            subtotalMinor: bundlePricing.subtotalMinor,
            bundleDiscountMinor: bundlePricing.discountMinor,
            bundleLabel: bundlePricing.discountLabel,
          };
          const outcome = await promoPort.preview(promoCtx, {
            ...(tx ? { tx } : {}),
            recheck: true,
          });
          assertValidPromotionOutcome(outcome, bundlePricing.subtotalMinor);
          discountMinor = outcome.discountMinor;
          discountLabel = outcome.discountLabel;
          subtotalAfterDiscountMinor = outcome.totalMinor;
          appliedPromo = {
            promoPublicId: outcome.promoPublicId,
            label: outcome.label,
            promoDiscountMinor: outcome.promoDiscountMinor,
            bundleDiscountMinor: outcome.bundleDiscountMinor,
          };
        } catch (err) {
          const reasonCode = err instanceof DomainError ? err.reasonCode : "PROMO_NOT_APPLICABLE";
          const specificSafe =
            err instanceof DomainError && PROMO_SPECIFIC_REASON_CODES.has(err.reasonCode)
              ? err.safeMessage
              : "Your previously applied discount code is no longer valid and was removed from the total.";
          promoNotice = {
            reasonCode,
            message: specificSafe,
            previousLabel: promoInput.storedLabel,
          };
        }
      }
    }

    const taxQuote = await cartCompliancePort(deps.services).quoteTaxMinor(
      {
        subtotalAfterDiscountMinor,
        currency,
        billingCountry,
        billingRegion,
      },
      tx,
    );

    const totalMinor = subtotalAfterDiscountMinor + taxQuote.taxMinor;
    if (!Number.isSafeInteger(totalMinor)) {
      throw validation("AMOUNT_TOO_LARGE", "The cart total is too large.");
    }

    return {
      lines,
      hasUnavailableItems,
      mixedCurrency,
      promoNotice,
      totals: {
        currency,
        subtotalMinor: bundlePricing.subtotalMinor,
        discountMinor,
        discountLabel,
        subtotalAfterDiscountMinor,
        taxRateBps: taxQuote.taxRateBps,
        taxMinor: taxQuote.taxMinor,
        totalMinor,
        bundle: bundlePricing.bundle,
        promo: appliedPromo,
      },
    };
  }

  async function computeLiveLinesForCart(
    cartId: number,
    catalogMap: ReadonlyMap<string, IndexedCatalogProduct>,
    dbOrTx: DbOrTx,
  ): Promise<CartLineView[]> {
    const rows = await dbOrTx
      .select()
      .from(cartItems)
      .where(eq(cartItems.cartId, cartId))
      .orderBy(asc(cartItems.position), asc(cartItems.id));
    return mapRowsToLiveLines(rows, catalogMap);
  }

  // Forward-declared so `upsellService` and `hydrateOpenCartForUser` can reference one another cleanly.
  // eslint-disable-next-line prefer-const
  let upsellService: ReturnType<typeof createCartUpsellService>;

  async function hydrateOpenCartForUser(
    principal: SessionPrincipal,
    tx?: Tx,
    opts?: { recordImpressions?: boolean },
  ): Promise<CartView> {
    const userId = principal.userId;
    const dbOrTx: DbOrTx = tx ?? deps.db;
    const ordersSvc = cartOrdersPort(deps.services);
    const complianceSvc = cartCompliancePort(deps.services);
    const paymentsSvc = cartPaymentsPort(deps.services);

    const [openCart] = await dbOrTx
      .select()
      .from(carts)
      .where(and(eq(carts.ownerUserId, userId), eq(carts.status, "open")))
      .limit(1);

    const itemRows = openCart
      ? await dbOrTx
          .select()
          .from(cartItems)
          .where(eq(cartItems.cartId, openCart.id))
          .orderBy(asc(cartItems.position), asc(cartItems.id))
      : [];

    const billingProfileSvc = cartBillingProfilePort(deps.services);
    const [
      catalogGroups,
      bundleRule,
      paymentConfig,
      onlineEnabled,
      rawPendingPolicies,
      promotionsEnabled,
      placeOrderAgreement,
      addOnTarget,
      savedBillingForPreview,
    ] = await Promise.all([
      ordersSvc.listActiveCatalog(tx),
      ordersSvc.getBundleRule(tx),
      paymentsSvc.getPublicCheckoutConfig(dbOrTx),
      paymentsSvc.isOnlineCheckoutEnabled(dbOrTx),
      complianceSvc.requiredAcceptancesFor(userId, { audience: "customer", ...(tx ? { tx } : {}) }),
      isPromotionsEnabledForCart(deps.services, dbOrTx),
      ordersSvc.getPlaceOrderAgreementStatus(principal, dbOrTx),
      openCart?.addToOrderPublicId
        ? ordersSvc.addOnTargetInTx(dbOrTx, userId, openCart.addToOrderPublicId)
        : Promise.resolve(null),
      billingProfileSvc
        ? billingProfileSvc.getForUserInTx(dbOrTx, userId).catch(() => null)
        : Promise.resolve(null),
    ]);

    // Decision D14: when `orders.agreement_gate` governs a policy at `placeOrder` with
    // `signatureMode === "typed_name"`, ensure `requiresTypedSignature` is `true` on that
    // pending policy (matching compliance's effective `requiresTypedSignature` semantics in
    // both worlds) so `/cart/checkout` renders the typed-name field inline instead of a
    // checkbox-only dead end, and signing inline satisfies `assertCustomerMayPlaceOrder`
    // in one step without prompting a second time.
    const pendingPolicies =
      placeOrderAgreement.required &&
      placeOrderAgreement.signatureMode === "typed_name" &&
      placeOrderAgreement.policyPublicId !== null
        ? rawPendingPolicies.map((policy) =>
            policy.documentPublicId === placeOrderAgreement.policyPublicId && !policy.requiresTypedSignature
              ? { ...policy, requiresTypedSignature: true }
              : policy,
          )
        : rawPendingPolicies;

    const catalogMap = indexCatalog(catalogGroups);
    const billing = openCart ? decryptBilling(openCart.billingEnc, openCart.publicId) : null;
    const note = openCart ? decryptNote(openCart.noteEnc, openCart.publicId) : "";
    const hasStoredPromo = Boolean(openCart?.appliedPromoCodeEnc);
    const storedPromoCode = openCart ? decryptPromoCode(openCart.appliedPromoCodeEnc, openCart.publicId) : null;

    const previewBillingCountry =
      openCart?.billingCountry ?? billing?.country ?? savedBillingForPreview?.details.country ?? null;
    const previewBillingRegion =
      openCart?.billingRegion ??
      billing?.region ??
      (savedBillingForPreview?.details.region ? savedBillingForPreview.details.region : null);

    const computed = await computeLiveLinesAndTotals(
      itemRows,
      catalogMap,
      bundleRule,
      previewBillingCountry,
      previewBillingRegion,
      dbOrTx,
      openCart
        ? {
            ownerUserId: openCart.ownerUserId,
            actorUserId: userId,
            hasStoredPromo,
            storedCode: storedPromoCode,
            storedLabel: openCart.appliedPromoLabel ?? null,
          }
        : undefined,
    );

    const targetPacketSet = addOnTarget ? new Set(addOnTarget.packetNumbers) : null;
    const annotatedLines: CartLineView[] = computed.lines.map((line) => ({
      ...line,
      alreadyInTargetProject: Boolean(
        targetPacketSet && line.packetNumber !== null && targetPacketSet.has(line.packetNumber),
      ),
    }));

    const addToOrder: CartAddToOrderView | null = !openCart?.addToOrderPublicId
      ? null
      : addOnTarget
        ? (() => {
            const conflictingItemPublicIds = annotatedLines
              .filter((l) => l.alreadyInTargetProject)
              .map((l) => l.itemPublicId);
            const currencyMismatch =
              computed.totals.currency !== null && computed.totals.currency !== addOnTarget.currency;
            return {
              orderPublicId: openCart.addToOrderPublicId,
              rootPublicId: addOnTarget.rootPublicId,
              rootReference: addOnTarget.rootReference,
              projectName: addOnTarget.projectName,
              currency: addOnTarget.currency,
              packetNumbers: addOnTarget.packetNumbers,
              targetAvailable: !currencyMismatch,
              conflictingItemPublicIds,
              currencyMismatch,
            };
          })()
        : {
            orderPublicId: openCart.addToOrderPublicId,
            rootPublicId: null,
            rootReference: null,
            projectName: openCart.projectName ?? null,
            currency: computed.totals.currency ?? null,
            packetNumbers: [],
            targetAvailable: false,
            conflictingItemPublicIds: [],
            currencyMismatch: false,
          };

    const availableLines = annotatedLines.filter((l) => l.available);
    const [upsells, smallTotalEvaluation] = await Promise.all([
      upsellService.computeForOpenCart({
        openCart,
        availableLines,
        catalogGroups,
        catalogMap,
        bundleRule,
        dbOrTx,
        recordImpressions: Boolean(opts?.recordImpressions && !tx),
        ...(targetPacketSet ? { excludedPacketNumbers: targetPacketSet } : {}),
      }),
      computed.totals.currency
        ? paymentsSvc.evaluateCheckoutAmount(computed.totals.totalMinor, computed.totals.currency, dbOrTx)
        : Promise.resolve(null),
    ]);

    const itemCount = annotatedLines.reduce((sum, l) => sum + l.quantity, 0);

    return {
      cartPublicId: openCart?.publicId ?? null,
      version: openCart?.version ?? 1,
      status: "open",
      itemCount,
      projectName: addOnTarget?.projectName ?? openCart?.projectName ?? "",
      addToOrder,
      note,
      billing,
      items: annotatedLines,
      hasUnavailableItems: computed.hasUnavailableItems,
      mixedCurrency: computed.mixedCurrency,
      totals: computed.totals,
      upsells,
      promotionsEnabled,
      promoNotice: computed.promoNotice,
      paymentProvider: paymentConfig.provider,
      paymentEnvironment: paymentConfig.mode,
      onlinePaymentEnabled: onlineEnabled,
      smallTotalEvaluation,
      pendingPolicies,
      placeOrderAgreement,
      updatedAt: openCart?.updatedAt ?? null,
    };
  }

  /** Lock or create the single `open` cart row for `ownerUserId` inside `tx`. */
  async function getOrCreateOpenCartInTx(tx: Tx, ownerUserId: number, now: Date): Promise<CartRow> {
    const [existing] = await tx
      .select()
      .from(carts)
      .where(and(eq(carts.ownerUserId, ownerUserId), eq(carts.status, "open")))
      .for("update")
      .limit(1);
    if (existing) return existing;

    const publicId = ulid(now.getTime());
    await tx.insert(carts).values({
      publicId,
      ownerUserId,
      activeOwnerSlot: ownerUserId,
      status: "open",
      lastActivityAt: now,
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
    const [created] = await tx
      .select()
      .from(carts)
      .where(eq(carts.publicId, publicId))
      .for("update")
      .limit(1);
    return created!;
  }

  async function requireOpenCartWithVersionInTx(
    tx: Tx,
    ownerUserId: number,
    expectedVersion: number,
    expectedPublicId?: string,
  ): Promise<CartRow> {
    const [cart] = await tx
      .select()
      .from(carts)
      .where(and(eq(carts.ownerUserId, ownerUserId), eq(carts.status, "open")))
      .for("update")
      .limit(1);
    if (!cart || (expectedPublicId && cart.publicId !== expectedPublicId)) {
      throw cartNotFound();
    }
    if (cart.version !== expectedVersion) {
      throw staleCartVersion();
    }
    return cart;
  }

  async function bumpCartVersionInTx(
    tx: Tx,
    cart: CartRow,
    now: Date,
    extra: Partial<typeof carts.$inferInsert> = {},
  ): Promise<number> {
    const nextVersion = cart.version + 1;
    const [res] = await tx
      .update(carts)
      .set({
        ...extra,
        lastActivityAt: now,
        version: nextVersion,
        updatedAt: now,
      })
      .where(and(eq(carts.id, cart.id), eq(carts.version, cart.version)));
    if (res.affectedRows !== 1) throw staleCartVersion();
    return nextVersion;
  }

  async function executeExpireBatch(
    options: { limit?: number; job?: ClaimedJob<Record<string, never>> } = {},
  ): Promise<{ expiredCount: number }> {
    const batchLimit = Math.min(Math.max(options.limit ?? 100, 1), 200);
    const ttlHours = await readSetting(deps.settings, CART_ABANDONED_TTL_HOURS);
    const now = deps.clock.now();
    const cutoff = new Date(now.getTime() - ttlHours * 3_600_000);

    return deps.db.transaction(async (tx) => {
      if (options.job) {
        await options.job.assertStillOwned(tx);
      }
      const candidateRows = await tx
        .select({ id: carts.id, ownerUserId: carts.ownerUserId })
        .from(carts)
        .innerJoin(users, eq(users.id, carts.ownerUserId))
        .where(and(eq(carts.status, "open"), lte(carts.lastActivityAt, cutoff), liveUserPredicate()))
        .orderBy(asc(carts.lastActivityAt), asc(carts.id))
        .limit(batchLimit);
      if (candidateRows.length === 0) {
        return { expiredCount: 0 };
      }

      // Lock candidate owners `FOR SHARE` in ascending `users.id` order BEFORE `carts FOR UPDATE` and
      // re-verify `liveUserPredicate()` so a concurrent customer trash cannot race between snapshot and cart lock.
      const sortedOwnerIds = [...new Set(candidateRows.map((c) => c.ownerUserId))].sort((a, b) => a - b);
      const lockedLiveOwners = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(inArray(users.id, sortedOwnerIds), liveUserPredicate()))
        .orderBy(asc(users.id))
        .for("share");
      if (lockedLiveOwners.length === 0) {
        return { expiredCount: 0 };
      }
      const liveOwnerIdSet = new Set(lockedLiveOwners.map((u) => u.id));
      const liveCandidateCartIds = candidateRows
        .filter((c) => liveOwnerIdSet.has(c.ownerUserId))
        .map((c) => c.id);
      if (liveCandidateCartIds.length === 0) {
        return { expiredCount: 0 };
      }

      const staleRows = await tx
        .select()
        .from(carts)
        .where(
          and(
            inArray(carts.id, liveCandidateCartIds),
            inArray(carts.ownerUserId, [...liveOwnerIdSet]),
            eq(carts.status, "open"),
            lte(carts.lastActivityAt, cutoff),
          ),
        )
        .orderBy(asc(carts.id))
        .for("update");

      let expiredCount = 0;
      for (const row of staleRows) {
        const [updated] = await tx
          .update(carts)
          .set({
            status: "expired",
            activeOwnerSlot: null,
            expiredAt: now,
            version: row.version + 1,
            updatedAt: now,
          })
          .where(and(eq(carts.id, row.id), eq(carts.version, row.version), eq(carts.status, "open")));
        if (updated.affectedRows !== 1) continue;
        expiredCount += 1;
        await deps.audit.record(
          {
            category: "business",
            eventName: "cart.expired",
            action: "expire",
            outcome: "completed",
            actor: { role: "system" },
            resource: { type: "cart", publicId: row.publicId },
            ...(options.job ? { correlationId: options.job.correlationId, jobId: options.job.jobId } : {}),
            attributes: {
              inactivity_hours: ttlHours,
            },
          },
          tx,
        );
      }
      return { expiredCount };
    });
  }

  upsellService = createCartUpsellService({
    deps,
    actorCheck,
    indexCatalog,
    assertCustomerPrecheck,
    assertCartEnabled,
    denyCartAuthz,
    bumpCartVersionInTx,
    hydrateOpenCartForUser,
    computeLiveLines: computeLiveLinesForCart,
  });

  const cartTrashParticipant = createCartTrashParticipant(deps);
  let initialized = false;
  let trashRegistered = false;

  return {
    init() {
      if (!trashRegistered) {
        const trashRegistry = (deps.services as Partial<Services>).trash;
        if (trashRegistry) {
          trashRegistry.register(cartTrashParticipant);
          trashRegistered = true;
        }
      }
      if (initialized) return;
      initialized = true;
      deps.jobs.register<Record<string, never>>(
        CART_JOB_EXPIRE_ABANDONED,
        async (job): Promise<JobResult> => {
          const { expiredCount } = await executeExpireBatch({ limit: 100, job });
          return { outcome: "completed", safeCounts: { expired_carts: expiredCount } };
        },
        { retrySafe: true },
      );
      deps.jobs.registerSchedule({
        name: CART_SCHEDULE_EXPIRE_ABANDONED,
        type: CART_JOB_EXPIRE_ABANDONED,
        everyMs: 60 * 60 * 1000,
        payload: {},
      });
      void upsellService.seedOnStartup().catch((err: unknown) => {
        deps.logger.warn("cart starter upsell seed skipped on startup", {
          errorName: err instanceof Error ? err.name : "unknown",
        });
      });
    },

    async health(): Promise<ModuleHealth[]> {
      const checkedAt = deps.clock.now();
      try {
        const enabled = await deps.settings.isFeatureEnabled(CART_FEATURE_FLAG.flag);
        return [
          {
            component: "cart.checkout",
            state: "ok",
            summary: enabled
              ? "Shopping cart and checkout are enabled."
              : "Shopping cart is disabled (default).",
            checkedAt,
          },
        ];
      } catch {
        return [{ component: "cart.checkout", state: "failing", summary: "Cart state could not be checked.", checkedAt }];
      }
    },

    async getBadgeCount(principal) {
      if (principal.state !== "full" || principal.pendingSteps.length > 0 || principal.role !== "customer") {
        return { enabled: false, itemCount: 0 };
      }
      const enabled = await deps.settings.isFeatureEnabled(CART_FEATURE_FLAG.flag);
      if (!enabled) return { enabled: false, itemCount: 0 };

      const [openCart] = await deps.db
        .select({ id: carts.id })
        .from(carts)
        .where(and(eq(carts.ownerUserId, principal.userId), eq(carts.status, "open")))
        .limit(1);
      if (!openCart) return { enabled: true, itemCount: 0 };

      const rows = await deps.db
        .select({ quantity: cartItems.quantity })
        .from(cartItems)
        .where(eq(cartItems.cartId, openCart.id))
        .limit(MAX_CART_LINES);
      const itemCount = rows.reduce((sum, r) => sum + r.quantity, 0);
      return { enabled: true, itemCount };
    },

    async getMyCart(principal) {
      await assertCustomerPrecheck(principal);
      await assertCartEnabled();
      return hydrateOpenCartForUser(principal, undefined, { recordImpressions: true });
    },

    async addItems(principal, rawInput) {
      await assertCustomerPrecheck(principal);
      await assertCartEnabled();

      const input = parseCartInput(addItemsInputSchema, rawInput);

      // Deduplicate repeated productPublicIds in the same call
      const seenProductIds = new Set<string>();
      for (const item of input.items) {
        if (seenProductIds.has(item.productPublicId)) {
          throw validation("DUPLICATE_ITEM", "Each item may appear once per request; adjust the quantity instead.");
        }
        seenProductIds.add(item.productPublicId);
      }

      const ordersSvc = cartOrdersPort(deps.services);
      const catalogGroups = await ordersSvc.listActiveCatalog();
      const catalogMap = indexCatalog(catalogGroups);

      // Validate every requested item against the live active catalogue on the server
      const resolvedAdditions = input.items.map((item) => {
        const entry = catalogMap.get(item.productPublicId);
        if (!entry || !entry.product.active) {
          throw validation("PRODUCT_UNAVAILABLE", "One of the selected items is no longer available.");
        }
        if (entry.product.packetNumber !== null && item.quantity !== 1) {
          throw validation("PACKET_QUANTITY_ONE", "Each packet can be ordered once.");
        }
        return {
          product: entry.product,
          quantity: item.quantity,
        };
      });

      // Refuse two tiers of the same packet in one addItems call
      const seenPacketsInRequest = new Set<number>();
      for (const entry of resolvedAdditions) {
        if (entry.product.packetNumber !== null) {
          if (seenPacketsInRequest.has(entry.product.packetNumber)) {
            throw validation("PACKET_TIER_CONFLICT", "Choose one tier per packet.");
          }
          seenPacketsInRequest.add(entry.product.packetNumber);
        }
      }

      const RETRY_ADD_ITEMS_TARGET_SENTINEL = Symbol("RETRY_ADD_ITEMS_TARGET_SENTINEL");
      let deniedTargetOrderPublicId: string | null = null;
      try {
        let sentinelRetries = 0;
        let deadlockRetries = 0;
        for (;;) {
          deniedTargetOrderPublicId = null;
          try {
            await deps.db.transaction(async (tx) => {
              const liveActor = await actorCheck(principal, tx, "orders.create");
              if (liveActor.role !== "customer") throw forbidden("CUSTOMER_ROLE_REQUIRED");
              await assertCartEnabled(tx);

              let peekedOpenAddTo: string | null = null;
              if (input.addToOrderPublicId === undefined) {
                const [peekOpen] = await tx
                  .select({ addToOrderPublicId: carts.addToOrderPublicId })
                  .from(carts)
                  .where(and(eq(carts.ownerUserId, principal.userId), eq(carts.activeOwnerSlot, principal.userId)))
                  .limit(1);
                peekedOpenAddTo = peekOpen?.addToOrderPublicId ?? null;
              }

              const candidateTargetPublicId =
                input.addToOrderPublicId === null
                  ? null
                  : typeof input.addToOrderPublicId === "string"
                    ? input.addToOrderPublicId
                    : peekedOpenAddTo;

              const lockedAddOn = candidateTargetPublicId
                ? await shareLockLiveAddOnTargetInTx(tx, principal.userId, candidateTargetPublicId)
                : null;

              const now = deps.clock.now();
              const cart = await getOrCreateOpenCartInTx(tx, principal.userId, now);
              if (
                input.addToOrderPublicId === undefined &&
                peekedOpenAddTo !== (cart.addToOrderPublicId ?? null)
              ) {
                throw RETRY_ADD_ITEMS_TARGET_SENTINEL;
              }

              const existingItems = await tx
                .select()
                .from(cartItems)
                .where(eq(cartItems.cartId, cart.id))
                .orderBy(asc(cartItems.position), asc(cartItems.id))
                .for("update");

              let activeTarget: CartAddOnTarget | null = null;
              let nextAddToOrderPublicId: string | null | undefined;
              if (input.addToOrderPublicId === null) {
                activeTarget = null;
                nextAddToOrderPublicId = null;
              } else if (typeof input.addToOrderPublicId === "string") {
                const resolved = lockedAddOn
                  ? await ordersSvc.addOnTargetInTx(tx, principal.userId, input.addToOrderPublicId)
                  : null;
                if (!resolved || resolved.rootPublicId !== lockedAddOn?.rootPublicId) {
                  deniedTargetOrderPublicId = input.addToOrderPublicId;
                  throw notFound("ORDER_NOT_FOUND");
                }
                activeTarget = resolved;
                nextAddToOrderPublicId = resolved.rootPublicId;
              } else if (cart.addToOrderPublicId) {
                const resolved = lockedAddOn
                  ? await ordersSvc.addOnTargetInTx(tx, principal.userId, cart.addToOrderPublicId)
                  : null;
                if (!resolved || resolved.rootPublicId !== lockedAddOn?.rootPublicId) {
                  throw conflict("ADD_ON_TARGET_UNAVAILABLE", "Packets can no longer be added to this project.");
                }
                activeTarget = resolved;
                nextAddToOrderPublicId = resolved.rootPublicId;
              }

          if (activeTarget) {
            const targetPackets = new Set(activeTarget.packetNumbers);
            for (const add of resolvedAdditions) {
              if (add.product.currency !== activeTarget.currency) {
                throw conflict(
                  "ADD_ON_TARGET_UNAVAILABLE",
                  "Items priced in a different currency cannot be added to this project.",
                );
              }
              if (add.product.packetNumber !== null && targetPackets.has(add.product.packetNumber)) {
                throw conflict(
                  "PACKET_ALREADY_IN_PROJECT",
                  "A selected packet is already part of this project. Remove it and try again.",
                );
              }
            }
          }

          // Enforce single currency across existing available items + newly added items
          const currencies = new Set<string>();
          for (const existing of existingItems) {
            const live = catalogMap.get(existing.productPublicId);
            if (live?.product.active) currencies.add(live.product.currency);
          }
          for (const add of resolvedAdditions) {
            currencies.add(add.product.currency);
          }
          if (currencies.size > 1) {
            throw validation("MIXED_CURRENCY", "Items priced in different currencies cannot be combined in one cart.");
          }

          let nextPosition = existingItems.reduce((maxPos, r) => Math.max(maxPos, r.position + 1), 0);
          let projectedCount = existingItems.length;

          for (const add of resolvedAdditions) {
            const sameProduct = existingItems.find((r) => r.productPublicId === add.product.publicId);
            if (sameProduct) {
              const nextQty = add.product.packetNumber !== null ? 1 : Math.min(1000, sameProduct.quantity + add.quantity);
              await tx
                .update(cartItems)
                .set({
                  quantity: nextQty,
                  snapshotName: add.product.name,
                  snapshotTier: add.product.tier,
                  snapshotUnitPriceMinor: add.product.priceMinor,
                  snapshotCurrency: add.product.currency,
                  updatedAt: now,
                })
                .where(eq(cartItems.id, sameProduct.id));
              continue;
            }

            if (add.product.packetNumber !== null) {
              const samePacket = existingItems.find((r) => r.packetNumber === add.product.packetNumber);
              if (samePacket) {
                if (input.replacePacketTiers === false) {
                  throw validation("PACKET_TIER_CONFLICT", "Choose one tier per packet.");
                }
                await tx
                  .update(cartItems)
                  .set({
                    productPublicId: add.product.publicId,
                    packetNumber: add.product.packetNumber,
                    quantity: 1,
                    snapshotName: add.product.name,
                    snapshotTier: add.product.tier,
                    snapshotUnitPriceMinor: add.product.priceMinor,
                    snapshotCurrency: add.product.currency,
                    updatedAt: now,
                  })
                  .where(eq(cartItems.id, samePacket.id));
                continue;
              }
            }

            projectedCount += 1;
            if (projectedCount > MAX_CART_LINES) {
              throw validation("CART_LIMIT_REACHED", `A cart can hold at most ${MAX_CART_LINES} line items.`);
            }

            await tx.insert(cartItems).values({
              publicId: ulid(now.getTime()),
              cartId: cart.id,
              productPublicId: add.product.publicId,
              packetNumber: add.product.packetNumber,
              quantity: add.quantity,
              position: nextPosition++,
              snapshotName: add.product.name,
              snapshotTier: add.product.tier,
              snapshotUnitPriceMinor: add.product.priceMinor,
              snapshotCurrency: add.product.currency,
              createdAt: now,
              updatedAt: now,
            });
          }

          const extraUpdates: Partial<typeof carts.$inferInsert> = {};
          if (nextAddToOrderPublicId !== undefined) {
            extraUpdates.addToOrderPublicId = nextAddToOrderPublicId;
          }
          if (activeTarget) {
            extraUpdates.projectName = activeTarget.projectName;
          } else if (input.projectName !== undefined && input.projectName.length > 0) {
            extraUpdates.projectName = input.projectName;
          }
          if (input.note !== undefined && input.note.length > 0) {
            extraUpdates.noteEnc = encryptNote(input.note, cart.publicId);
          }
          await bumpCartVersionInTx(tx, cart, now, extraUpdates);

          await deps.audit.record(
            {
              category: "business",
              eventName: "cart.item_added",
              action: "update",
              outcome: "completed",
              actor: { userId: principal.userId, role: liveActor.role },
              resource: { type: "cart", publicId: cart.publicId },
              attributes: {
                add_to_order_public_id: activeTarget?.rootPublicId ?? null,
              },
              safeCounts: { added_items: resolvedAdditions.length },
            },
            tx,
          );
            });
            break;
          } catch (innerErr) {
            if (innerErr === RETRY_ADD_ITEMS_TARGET_SENTINEL) {
              if (sentinelRetries >= 2) throw staleCartVersion();
              sentinelRetries += 1;
              continue;
            }
            if (isMysqlDeadlockError(innerErr) && deadlockRetries < 3) {
              deadlockRetries += 1;
              await new Promise((resolve) => setTimeout(resolve, 10 * deadlockRetries));
              continue;
            }
            throw innerErr;
          }
        }
      } catch (err) {
        if (deniedTargetOrderPublicId) {
          await denyCartAuthz(principal, "ADD_ON_TARGET_NOT_AUTHORIZED", {
            type: "order",
            publicId: deniedTargetOrderPublicId,
          });
        }
        throw err;
      }

      return hydrateOpenCartForUser(principal, undefined, { recordImpressions: true });
    },

    async updateItem(principal, input) {
      await assertCustomerPrecheck(principal);
      await assertCartEnabled();

      const ordersSvc = cartOrdersPort(deps.services);
      const catalogGroups = await ordersSvc.listActiveCatalog();
      const catalogMap = indexCatalog(catalogGroups);

      await deps.db.transaction(async (tx) => {
        const liveActor = await actorCheck(principal, tx, "orders.create");
        if (liveActor.role !== "customer") throw forbidden("CUSTOMER_ROLE_REQUIRED");
        await assertCartEnabled(tx);

        const now = deps.clock.now();
        const cart = await requireOpenCartWithVersionInTx(tx, principal.userId, input.expectedVersion);

        const [itemRow] = await tx
          .select()
          .from(cartItems)
          .where(and(eq(cartItems.cartId, cart.id), eq(cartItems.publicId, input.itemPublicId)))
          .for("update")
          .limit(1);
        if (!itemRow) throw notFound("CART_ITEM_NOT_FOUND");

        const targetProductPublicId = input.productPublicId ?? itemRow.productPublicId;
        const entry = catalogMap.get(targetProductPublicId);
        if (!entry || !entry.product.active) {
          throw validation("PRODUCT_UNAVAILABLE", "The selected item or tier is no longer available.");
        }

        const nextQuantity = input.quantity ?? itemRow.quantity;
        if (entry.product.packetNumber !== null && nextQuantity !== 1) {
          throw validation("PACKET_QUANTITY_ONE", "Each packet can be ordered once.");
        }

        if (cart.addToOrderPublicId) {
          const activeTarget = await ordersSvc.addOnTargetInTx(tx, principal.userId, cart.addToOrderPublicId);
          if (!activeTarget) {
            throw conflict("ADD_ON_TARGET_UNAVAILABLE", "Packets can no longer be added to this project.");
          }
          if (entry.product.currency !== activeTarget.currency) {
            throw conflict(
              "ADD_ON_TARGET_UNAVAILABLE",
              "Items priced in a different currency cannot be added to this project.",
            );
          }
          if (entry.product.packetNumber !== null && activeTarget.packetNumbers.includes(entry.product.packetNumber)) {
            throw conflict(
              "PACKET_ALREADY_IN_PROJECT",
              "A selected packet is already part of this project. Remove it and try again.",
            );
          }
        }

        // Prevent switching to another packet that already exists on a different line in the cart
        if (entry.product.packetNumber !== null) {
          const [conflictPacket] = await tx
            .select({ id: cartItems.id })
            .from(cartItems)
            .where(and(eq(cartItems.cartId, cart.id), eq(cartItems.packetNumber, entry.product.packetNumber)))
            .limit(2);
          if (conflictPacket && conflictPacket.id !== itemRow.id) {
            throw validation("PACKET_TIER_CONFLICT", "Choose one tier per packet.");
          }
        }

        if (targetProductPublicId !== itemRow.productPublicId) {
          const [conflictProd] = await tx
            .select({ id: cartItems.id })
            .from(cartItems)
            .where(and(eq(cartItems.cartId, cart.id), eq(cartItems.productPublicId, targetProductPublicId)))
            .limit(1);
          if (conflictProd && conflictProd.id !== itemRow.id) {
            throw validation("DUPLICATE_ITEM", "That item is already in your cart.");
          }
        }

        await tx
          .update(cartItems)
          .set({
            productPublicId: entry.product.publicId,
            packetNumber: entry.product.packetNumber,
            quantity: nextQuantity,
            snapshotName: entry.product.name,
            snapshotTier: entry.product.tier,
            snapshotUnitPriceMinor: entry.product.priceMinor,
            snapshotCurrency: entry.product.currency,
            updatedAt: now,
          })
          .where(eq(cartItems.id, itemRow.id));

        await bumpCartVersionInTx(tx, cart, now);

        await deps.audit.record(
          {
            category: "business",
            eventName: "cart.item_updated",
            action: "update",
            outcome: "completed",
            actor: { userId: principal.userId, role: liveActor.role },
            resource: { type: "cart", publicId: cart.publicId },
            attributes: {
              item_public_id: itemRow.publicId,
              product_public_id: entry.product.publicId,
              quantity: nextQuantity,
            },
          },
          tx,
        );
      });

      return hydrateOpenCartForUser(principal, undefined, { recordImpressions: true });
    },

    async removeItem(principal, input) {
      await assertCustomerPrecheck(principal);
      await assertCartEnabled();

      await deps.db.transaction(async (tx) => {
        const liveActor = await actorCheck(principal, tx, "orders.create");
        if (liveActor.role !== "customer") throw forbidden("CUSTOMER_ROLE_REQUIRED");
        await assertCartEnabled(tx);

        const now = deps.clock.now();
        const cart = await requireOpenCartWithVersionInTx(tx, principal.userId, input.expectedVersion);

        const [deleted] = await tx
          .delete(cartItems)
          .where(and(eq(cartItems.cartId, cart.id), eq(cartItems.publicId, input.itemPublicId)));
        if (deleted.affectedRows === 0) {
          throw notFound("CART_ITEM_NOT_FOUND");
        }

        await bumpCartVersionInTx(tx, cart, now);

        await deps.audit.record(
          {
            category: "business",
            eventName: "cart.item_removed",
            action: "delete",
            outcome: "completed",
            actor: { userId: principal.userId, role: liveActor.role },
            resource: { type: "cart", publicId: cart.publicId },
            attributes: { item_public_id: input.itemPublicId },
          },
          tx,
        );
      });

      return hydrateOpenCartForUser(principal, undefined, { recordImpressions: true });
    },

    async clearCart(principal, input) {
      await assertCustomerPrecheck(principal);
      await assertCartEnabled();

      await deps.db.transaction(async (tx) => {
        const liveActor = await actorCheck(principal, tx, "orders.create");
        if (liveActor.role !== "customer") throw forbidden("CUSTOMER_ROLE_REQUIRED");
        await assertCartEnabled(tx);

        const now = deps.clock.now();
        const cart = await requireOpenCartWithVersionInTx(tx, principal.userId, input.expectedVersion);
        const [deleted] = await tx.delete(cartItems).where(eq(cartItems.cartId, cart.id));

        await bumpCartVersionInTx(tx, cart, now, {
          addToOrderPublicId: null,
          appliedPromoCodeEnc: null,
          appliedPromoPublicId: null,
          appliedPromoLabel: null,
          appliedPromoIdempotencyKey: null,
        });

        await deps.audit.record(
          {
            category: "business",
            eventName: "cart.cleared",
            action: "delete",
            outcome: "completed",
            actor: { userId: principal.userId, role: liveActor.role },
            resource: { type: "cart", publicId: cart.publicId },
            safeCounts: { removed_items: deleted.affectedRows },
          },
          tx,
        );
      });

      return hydrateOpenCartForUser(principal, undefined, { recordImpressions: true });
    },

    async setTarget(principal, rawInput) {
      await assertCustomerPrecheck(principal);
      await assertCartEnabled();

      const input = parseCartInput(setCartTargetInputSchema, rawInput);
      const ordersSvc = cartOrdersPort(deps.services);

      let deniedTargetOrderPublicId: string | null = null;
      try {
        let deadlockRetries = 0;
        for (;;) {
          deniedTargetOrderPublicId = null;
          try {
            await deps.db.transaction(async (tx) => {
              const liveActor = await actorCheck(principal, tx, "orders.create");
              if (liveActor.role !== "customer") throw forbidden("CUSTOMER_ROLE_REQUIRED");
              await assertCartEnabled(tx);

              let nextAddToOrderPublicId: string | null = null;
              let resolvedTarget: CartAddOnTarget | null = null;
              if (input.addToOrderPublicId !== null) {
                const lockedAddOn = await shareLockLiveAddOnTargetInTx(tx, principal.userId, input.addToOrderPublicId);
                resolvedTarget = lockedAddOn
                  ? await ordersSvc.addOnTargetInTx(tx, principal.userId, input.addToOrderPublicId)
                  : null;
                if (!resolvedTarget || resolvedTarget.rootPublicId !== lockedAddOn?.rootPublicId) {
                  deniedTargetOrderPublicId = input.addToOrderPublicId;
                  throw notFound("ORDER_NOT_FOUND");
                }
                nextAddToOrderPublicId = resolvedTarget.rootPublicId;
              }

              const now = deps.clock.now();
              const cart =
                input.expectedVersion !== undefined
                  ? await requireOpenCartWithVersionInTx(tx, principal.userId, input.expectedVersion)
                  : await getOrCreateOpenCartInTx(tx, principal.userId, now);

              await bumpCartVersionInTx(tx, cart, now, {
                addToOrderPublicId: nextAddToOrderPublicId,
                ...(resolvedTarget ? { projectName: resolvedTarget.projectName } : {}),
              });

              await deps.audit.record(
                {
                  category: "business",
                  eventName: "cart.target_updated",
                  action: "update",
                  outcome: "completed",
                  actor: { userId: principal.userId, role: liveActor.role },
                  resource: { type: "cart", publicId: cart.publicId },
                  attributes: {
                    add_to_order_public_id: nextAddToOrderPublicId,
                  },
                },
                tx,
              );
            });
            break;
          } catch (innerErr) {
            if (isMysqlDeadlockError(innerErr) && deadlockRetries < 3) {
              deadlockRetries += 1;
              await new Promise((resolve) => setTimeout(resolve, 10 * deadlockRetries));
              continue;
            }
            throw innerErr;
          }
        }
      } catch (err) {
        if (deniedTargetOrderPublicId) {
          await denyCartAuthz(principal, "ADD_ON_TARGET_NOT_AUTHORIZED", {
            type: "order",
            publicId: deniedTargetOrderPublicId,
          });
        }
        throw err;
      }

      return hydrateOpenCartForUser(principal, undefined, { recordImpressions: true });
    },

    async saveDraftDetails(principal, rawInput) {
      await assertCustomerPrecheck(principal);
      await assertCartEnabled();

      const input = parseCartInput(saveDraftDetailsInputSchema, rawInput);
      const ordersSvc = cartOrdersPort(deps.services);

      const RETRY_DRAFT_TARGET_SENTINEL = Symbol("RETRY_DRAFT_TARGET_SENTINEL");
      let deniedTargetOrderPublicId: string | null = null;
      try {
        let sentinelRetries = 0;
        let deadlockRetries = 0;
        for (;;) {
          deniedTargetOrderPublicId = null;
          try {
            await deps.db.transaction(async (tx) => {
              const liveActor = await actorCheck(principal, tx, "orders.create");
              if (liveActor.role !== "customer") throw forbidden("CUSTOMER_ROLE_REQUIRED");
              await assertCartEnabled(tx);

              let peekedOpenAddTo: string | null = null;
              if (input.addToOrderPublicId === undefined) {
                const [peekOpen] = await tx
                  .select({ addToOrderPublicId: carts.addToOrderPublicId })
                  .from(carts)
                  .where(and(eq(carts.ownerUserId, principal.userId), eq(carts.activeOwnerSlot, principal.userId)))
                  .limit(1);
                peekedOpenAddTo = peekOpen?.addToOrderPublicId ?? null;
              }

              const candidateTargetPublicId =
                input.addToOrderPublicId === null
                  ? null
                  : typeof input.addToOrderPublicId === "string"
                    ? input.addToOrderPublicId
                    : peekedOpenAddTo;

              const lockedAddOn = candidateTargetPublicId
                ? await shareLockLiveAddOnTargetInTx(tx, principal.userId, candidateTargetPublicId)
                : null;

              const now = deps.clock.now();
              const cart = await requireOpenCartWithVersionInTx(tx, principal.userId, input.expectedVersion);
              if (
                input.addToOrderPublicId === undefined &&
                peekedOpenAddTo !== (cart.addToOrderPublicId ?? null)
              ) {
                throw RETRY_DRAFT_TARGET_SENTINEL;
              }

              let activeTarget: CartAddOnTarget | null = null;
              let nextAddToOrderPublicId: string | null | undefined;
              if (input.addToOrderPublicId === null) {
                nextAddToOrderPublicId = null;
              } else if (typeof input.addToOrderPublicId === "string") {
                const resolved = lockedAddOn
                  ? await ordersSvc.addOnTargetInTx(tx, principal.userId, input.addToOrderPublicId)
                  : null;
                if (!resolved || resolved.rootPublicId !== lockedAddOn?.rootPublicId) {
                  deniedTargetOrderPublicId = input.addToOrderPublicId;
                  throw notFound("ORDER_NOT_FOUND");
                }
                activeTarget = resolved;
                nextAddToOrderPublicId = resolved.rootPublicId;
              } else if (cart.addToOrderPublicId) {
                const resolved = lockedAddOn
                  ? await ordersSvc.addOnTargetInTx(tx, principal.userId, cart.addToOrderPublicId)
                  : null;
                activeTarget = resolved && resolved.rootPublicId === lockedAddOn?.rootPublicId ? resolved : null;
                if (!activeTarget) {
                  nextAddToOrderPublicId = null;
                }
              }

              const billingUpdates: Partial<typeof carts.$inferInsert> =
                input.billing === undefined
                  ? {}
                  : input.billing === null
                    ? { billingEnc: null, billingCountry: null, billingRegion: null }
                    : {
                        billingEnc: encryptBilling(input.billing, cart.publicId),
                        billingCountry: input.billing.country,
                        billingRegion: input.billing.region || null,
                      };

              await bumpCartVersionInTx(tx, cart, now, {
                projectName: activeTarget ? activeTarget.projectName : (input.projectName || null),
                ...(nextAddToOrderPublicId !== undefined ? { addToOrderPublicId: nextAddToOrderPublicId } : {}),
                noteEnc: encryptNote(input.note ?? "", cart.publicId),
                ...billingUpdates,
              });

              await deps.audit.record(
                {
                  category: "business",
                  eventName: "cart.details_saved",
                  action: "update",
                  outcome: "completed",
                  actor: { userId: principal.userId, role: liveActor.role },
                  resource: { type: "cart", publicId: cart.publicId },
                  attributes: {
                    has_billing: input.billing !== null && input.billing !== undefined,
                    add_to_order_public_id:
                      nextAddToOrderPublicId !== undefined ? nextAddToOrderPublicId : (cart.addToOrderPublicId ?? null),
                  },
                },
                tx,
              );
            });
            break;
          } catch (innerErr) {
            if (innerErr === RETRY_DRAFT_TARGET_SENTINEL) {
              if (sentinelRetries >= 2) throw staleCartVersion();
              sentinelRetries += 1;
              continue;
            }
            if (isMysqlDeadlockError(innerErr) && deadlockRetries < 3) {
              deadlockRetries += 1;
              await new Promise((resolve) => setTimeout(resolve, 10 * deadlockRetries));
              continue;
            }
            throw innerErr;
          }
        }
      } catch (err) {
        if (deniedTargetOrderPublicId) {
          await denyCartAuthz(principal, "ADD_ON_TARGET_NOT_AUTHORIZED", {
            type: "order",
            publicId: deniedTargetOrderPublicId,
          });
        }
        throw err;
      }

      return hydrateOpenCartForUser(principal, undefined, { recordImpressions: true });
    },

    async applyCode(principal, input) {
      await assertCustomerPrecheck(principal);
      await assertCartEnabled();

      // Verify promotions module & feature switch first; uniform error when disabled or absent (D3 / §3).
      const promoPort = await requireCartPromotionsPort(deps.services);

      const ordersSvc = cartOrdersPort(deps.services);
      const [openCartRows, catalogGroups, bundleRule] = await Promise.all([
        deps.db
          .select()
          .from(carts)
          .where(and(eq(carts.ownerUserId, principal.userId), eq(carts.status, "open")))
          .limit(1),
        ordersSvc.listActiveCatalog(),
        ordersSvc.getBundleRule(),
      ]);

      const openCart = openCartRows[0];
      if (!openCart) {
        throw validation("PROMO_NOT_ELIGIBLE_ITEMS", "Add items to your cart before applying a discount code.");
      }

      // Idempotent replay with the same `(idempotencyKey, normalized code)` produces one effect (§4);
      // reusing the same idempotencyKey for a different code is rejected (`CONFLICT`).
      const normalizedInputCode = input.code.trim().toUpperCase();
      if (
        input.idempotencyKey &&
        openCart.appliedPromoIdempotencyKey === input.idempotencyKey &&
        openCart.appliedPromoCodeEnc
      ) {
        const existingCode = decryptPromoCode(openCart.appliedPromoCodeEnc, openCart.publicId);
        if (existingCode?.trim().toUpperCase() !== normalizedInputCode) {
          throw conflict("IDEMPOTENCY_KEY_REUSED", "Idempotency key was already used for a different discount code.");
        }
        return hydrateOpenCartForUser(principal, undefined, { recordImpressions: true });
      }

      const itemRows = await deps.db
        .select()
        .from(cartItems)
        .where(eq(cartItems.cartId, openCart.id))
        .orderBy(asc(cartItems.position), asc(cartItems.id));

      const catalogMap = indexCatalog(catalogGroups);
      const lines = mapRowsToLiveLines(itemRows, catalogMap);
      const availableLines = lines.filter((l) => l.available);
      const currencies = new Set(availableLines.map((l) => l.currency));
      const currency = currencies.size === 1 ? [...currencies][0]! : null;

      if (availableLines.length === 0 || !currency) {
        throw validation("PROMO_NOT_ELIGIBLE_ITEMS", "Add eligible items to your cart before applying a discount code.");
      }

      const bundlePricing = computeCartBundlePricing(
        availableLines.map((l) => ({
          packetNumber: l.packetNumber,
          quantity: l.quantity,
          lineTotalMinor: l.lineTotalMinor,
        })),
        bundleRule,
      );

      // Call `preview` BEFORE opening the cart write transaction so failed guesses commit their rate-limit counters in `promotions`.
      const outcome = await promoPort.preview({
        code: input.code,
        customerUserId: principal.userId,
        actorUserId: principal.userId,
        currency,
        lines: availableLines.map((l) => ({
          productPublicId: l.productPublicId,
          packetNumber: l.packetNumber,
          tierKey: l.tier,
          lineTotalMinor: l.lineTotalMinor,
        })),
        subtotalMinor: bundlePricing.subtotalMinor,
        bundleDiscountMinor: bundlePricing.discountMinor,
        bundleLabel: bundlePricing.discountLabel,
      });
      assertValidPromotionOutcome(outcome, bundlePricing.subtotalMinor);

      await deps.db.transaction(async (tx) => {
        const liveActor = await actorCheck(principal, tx, "orders.create");
        if (liveActor.role !== "customer") throw forbidden("CUSTOMER_ROLE_REQUIRED");
        await assertCartEnabled(tx);
        await requireCartPromotionsPort(deps.services, tx);

        const [lockedCart] = await tx
          .select()
          .from(carts)
          .where(and(eq(carts.ownerUserId, principal.userId), eq(carts.status, "open")))
          .for("update")
          .limit(1);
        if (!lockedCart) {
          throw validation("PROMO_NOT_ELIGIBLE_ITEMS", "Add items to your cart before applying a discount code.");
        }

        if (
          input.idempotencyKey &&
          lockedCart.appliedPromoIdempotencyKey === input.idempotencyKey &&
          lockedCart.appliedPromoCodeEnc
        ) {
          const existingCode = decryptPromoCode(lockedCart.appliedPromoCodeEnc, lockedCart.publicId);
          if (existingCode?.trim().toUpperCase() !== normalizedInputCode) {
            throw conflict("IDEMPOTENCY_KEY_REUSED", "Idempotency key was already used for a different discount code.");
          }
          return;
        }

        // Re-verify live cart lines and promotion eligibility inside the cart lock (`recheck: true` so passive
        // verification inside `tx` does not double-count entry rate limits).
        const lockedItemRows = await tx
          .select()
          .from(cartItems)
          .where(eq(cartItems.cartId, lockedCart.id))
          .orderBy(asc(cartItems.position), asc(cartItems.id))
          .for("update");
        const lockedCatalogGroups = await ordersSvc.listActiveCatalog(tx, { forShare: true });
        const lockedBundleRule = await ordersSvc.getBundleRule(tx);
        const lockedCatalogMap = indexCatalog(lockedCatalogGroups);
        const lockedLines = mapRowsToLiveLines(lockedItemRows, lockedCatalogMap).filter((l) => l.available);
        const lockedCurrencies = new Set(lockedLines.map((l) => l.currency));
        const lockedCurrency = lockedCurrencies.size === 1 ? [...lockedCurrencies][0]! : null;
        if (lockedLines.length === 0 || !lockedCurrency) {
          throw validation("PROMO_NOT_ELIGIBLE_ITEMS", "Add eligible items to your cart before applying a discount code.");
        }
        const lockedBundle = computeCartBundlePricing(
          lockedLines.map((l) => ({
            packetNumber: l.packetNumber,
            quantity: l.quantity,
            lineTotalMinor: l.lineTotalMinor,
          })),
          lockedBundleRule,
        );
        const verifiedOutcome = await promoPort.preview(
          {
            code: input.code,
            customerUserId: principal.userId,
            actorUserId: principal.userId,
            currency: lockedCurrency,
            lines: lockedLines.map((l) => ({
              productPublicId: l.productPublicId,
              packetNumber: l.packetNumber,
              tierKey: l.tier,
              lineTotalMinor: l.lineTotalMinor,
            })),
            subtotalMinor: lockedBundle.subtotalMinor,
            bundleDiscountMinor: lockedBundle.discountMinor,
            bundleLabel: lockedBundle.discountLabel,
          },
          { tx, recheck: true },
        );
        assertValidPromotionOutcome(verifiedOutcome, lockedBundle.subtotalMinor);

        const now = deps.clock.now();
        await bumpCartVersionInTx(tx, lockedCart, now, {
          appliedPromoCodeEnc: encryptPromoCode(input.code, lockedCart.publicId),
          appliedPromoPublicId: verifiedOutcome.promoPublicId,
          appliedPromoLabel: verifiedOutcome.label,
          appliedPromoIdempotencyKey: input.idempotencyKey ?? null,
        });

        await deps.audit.record(
          {
            category: "business",
            eventName: "cart.promo.applied",
            action: "update",
            outcome: "completed",
            actor: { userId: principal.userId, role: liveActor.role },
            resource: { type: "cart", publicId: lockedCart.publicId },
            attributes: {
              promo_public_id: verifiedOutcome.promoPublicId,
              promo_label: verifiedOutcome.label,
              promo_discount_minor: verifiedOutcome.promoDiscountMinor,
            },
          },
          tx,
        );
      });

      return hydrateOpenCartForUser(principal, undefined, { recordImpressions: true });
    },

    async removeCode(principal, input) {
      await assertCustomerPrecheck(principal);
      await assertCartEnabled();

      await deps.db.transaction(async (tx) => {
        const liveActor = await actorCheck(principal, tx, "orders.create");
        if (liveActor.role !== "customer") throw forbidden("CUSTOMER_ROLE_REQUIRED");
        await assertCartEnabled(tx);

        const [lockedCart] = await tx
          .select()
          .from(carts)
          .where(and(eq(carts.ownerUserId, principal.userId), eq(carts.status, "open")))
          .for("update")
          .limit(1);
        if (!lockedCart) return;

        if (input?.expectedVersion !== undefined && lockedCart.version !== input.expectedVersion) {
          throw staleCartVersion();
        }
        if (!lockedCart.appliedPromoCodeEnc) return;

        const prevPromoPublicId = lockedCart.appliedPromoPublicId;
        const prevPromoLabel = lockedCart.appliedPromoLabel;
        const now = deps.clock.now();

        await bumpCartVersionInTx(tx, lockedCart, now, {
          appliedPromoCodeEnc: null,
          appliedPromoPublicId: null,
          appliedPromoLabel: null,
          appliedPromoIdempotencyKey: null,
        });

        await deps.audit.record(
          {
            category: "business",
            eventName: "cart.promo.removed",
            action: "update",
            outcome: "completed",
            actor: { userId: principal.userId, role: liveActor.role },
            resource: { type: "cart", publicId: lockedCart.publicId },
            attributes: {
              promo_public_id: prevPromoPublicId,
              promo_label: prevPromoLabel,
            },
          },
          tx,
        );
      });

      return hydrateOpenCartForUser(principal, undefined, { recordImpressions: true });
    },

    acceptUpsell(principal, input) {
      return upsellService.acceptUpsell(principal, input);
    },

    dismissUpsell(principal, input) {
      return upsellService.dismissUpsell(principal, input);
    },

    async checkout(principal, rawInput) {
      await assertCustomerPrecheck(principal);
      await assertCartEnabled();

      const input = parseCartInput(checkoutInputSchema, rawInput);
      const ordersSvc = cartOrdersPort(deps.services);
      const complianceSvc = cartCompliancePort(deps.services);
      const paymentsSvc = cartPaymentsPort(deps.services);
      const billingProfileSvc = cartBillingProfilePort(deps.services);

      // Fast idempotency check: if this customer already checked out with the exact idempotencyKey, resume payment start
      const [existingByIdem] = await deps.db
        .select()
        .from(carts)
        .where(and(eq(carts.ownerUserId, principal.userId), eq(carts.checkoutIdempotencyKey, input.idempotencyKey)))
        .limit(1);

      let committed: {
        cartId: number;
        cartPublicId: string;
        cartVersion: number;
        orderPublicId: string;
        orderReference: string;
        invoicePublicId: string;
        invoiceNumber: string;
        currency: string;
        totalMinor: number;
        afterCommit?: () => Promise<void>;
      };

      if (existingByIdem) {
        if (
          !existingByIdem.checkoutInvoicePublicId ||
          !existingByIdem.checkoutInvoiceNumber ||
          !existingByIdem.checkedOutCurrency ||
          existingByIdem.checkedOutTotalMinor === null
        ) {
          throw conflict("CART_NOT_OPEN", "This cart has already been submitted or expired.");
        }
        if (
          !existingByIdem.checkoutOrderPublicId ||
          !existingByIdem.checkoutOrderReference ||
          !(await isCheckoutOrderLive(deps.db, existingByIdem))
        ) {
          throw cartNotFound();
        }
        committed = {
          cartId: existingByIdem.id,
          cartPublicId: existingByIdem.publicId,
          cartVersion: existingByIdem.version,
          orderPublicId: existingByIdem.checkoutOrderPublicId,
          orderReference: existingByIdem.checkoutOrderReference,
          invoicePublicId: existingByIdem.checkoutInvoicePublicId,
          invoiceNumber: existingByIdem.checkoutInvoiceNumber,
          currency: existingByIdem.checkedOutCurrency,
          totalMinor: existingByIdem.checkedOutTotalMinor,
        };
      } else {
        // Pre-read open cart's `addToOrderPublicId` outside `tx` so we can lock the group root `orders` row FIRST
        // (`orders -> users -> user_sessions -> carts`), matching `orders/actor.ts`'s canonical lock order (D3).
        const [preCart] = await deps.db
          .select({
            ownerUserId: carts.ownerUserId,
            status: carts.status,
            addToOrderPublicId: carts.addToOrderPublicId,
          })
          .from(carts)
          .where(eq(carts.publicId, input.cartPublicId))
          .limit(1);
        let candidateAddToOrderPublicId: string | null =
          preCart && preCart.ownerUserId === principal.userId && preCart.status === "open"
            ? (preCart.addToOrderPublicId ?? null)
            : null;

        const RETRY_ROOT_LOCK_SENTINEL = Symbol("RETRY_ROOT_LOCK_SENTINEL");
        let deniedOtherCustomerCart = false;
        let deniedAddOnTargetOrderId: string | null = null;
        let hadAppliedPromoOnCart = false;
        let invalidatedPromoPublicId: string | null = null;
        let invalidatedPromoLabel: string | null = null;

        try {
          let txOutcome: typeof committed | null = null;
          let sentinelRetries = 0;
          let deadlockRetries = 0;
          for (;;) {
            deniedOtherCustomerCart = false;
            deniedAddOnTargetOrderId = null;
            hadAppliedPromoOnCart = false;
            invalidatedPromoPublicId = null;
            invalidatedPromoLabel = null;
            try {
              txOutcome = await deps.db.transaction(async (tx) => {
                // 1. If this cart targets an existing project, lock the group root `orders` row BEFORE `actorCheck`
                //    so we never invert `orders -> users -> user_sessions` with existing-order writers.
                const prelockedRoot =
                  candidateAddToOrderPublicId !== null
                    ? await ordersSvc.lockAddOnRootInTx(tx, principal.userId, candidateAddToOrderPublicId)
                    : null;

                // 2. Re-validate live actor (`users -> user_sessions`).
                const liveActor = await actorCheck(principal, tx, "orders.create");
                if (liveActor.role !== "customer") throw forbidden("CUSTOMER_ROLE_REQUIRED");
                await assertCartEnabled(tx);

                // 2b. Pre-acquire `users` FOR UPDATE before `carts` whenever saved-billing read/write runs in `tx`,
                //     preserving `orders -> users (FOR UPDATE) -> carts` and serializing `customer_billing_profiles` CAS.
                const effectiveBillingSource = input.billingSource ?? "custom";
                const willSaveBillingProfile =
                  effectiveBillingSource === "custom" && input.saveAsBillingProfile === true;
                if (billingProfileSvc && (effectiveBillingSource === "saved" || willSaveBillingProfile)) {
                  await tx
                    .select({ id: users.id })
                    .from(users)
                    .where(eq(users.id, principal.userId))
                    .for("update");
                }

                // 3. Lock the customer's cart row.
                const [targetCart] = await tx
                  .select()
                  .from(carts)
                  .where(eq(carts.publicId, input.cartPublicId))
                  .for("update")
                  .limit(1);

                if (!targetCart) throw cartNotFound();
                if (targetCart.ownerUserId !== principal.userId) {
                  deniedOtherCustomerCart = true;
                  throw cartNotFound();
                }
                if (targetCart.status !== "open") {
                  throw conflict("CART_NOT_OPEN", "This cart has already been submitted or expired.");
                }
                if (targetCart.version !== input.expectedVersion) {
                  throw staleCartVersion();
                }

                // 4. Verify `addToOrderPublicId` did not change between the pre-tx read and the `carts` lock.
                const lockedTargetOrderPublicId = targetCart.addToOrderPublicId ?? null;
                if (lockedTargetOrderPublicId !== candidateAddToOrderPublicId) {
                  candidateAddToOrderPublicId = lockedTargetOrderPublicId;
                  throw RETRY_ROOT_LOCK_SENTINEL;
                }

                hadAppliedPromoOnCart = Boolean(targetCart.appliedPromoCodeEnc);
                invalidatedPromoPublicId = targetCart.appliedPromoPublicId ?? null;
                invalidatedPromoLabel = targetCart.appliedPromoLabel ?? null;

                const storedPromoCode = targetCart.appliedPromoCodeEnc
                  ? decryptPromoCode(targetCart.appliedPromoCodeEnc, targetCart.publicId)
                  : null;
                if (hadAppliedPromoOnCart && !storedPromoCode) {
                  throw promoNotApplicable();
                }

                const itemsInCart = await tx
                  .select()
                  .from(cartItems)
                  .where(eq(cartItems.cartId, targetCart.id))
                  .orderBy(asc(cartItems.position), asc(cartItems.id))
                  .for("update");
                if (itemsInCart.length === 0) {
                  throw validation("CART_EMPTY", "Add at least one packet or item to your cart before checking out.");
                }

                // Validate D3 add-on target or standalone projectName before policy/order writes.
                let effectiveProjectName: string;
                if (lockedTargetOrderPublicId !== null) {
                  if (!prelockedRoot) {
                    deniedAddOnTargetOrderId = lockedTargetOrderPublicId;
                    throw notFound("ORDER_NOT_FOUND");
                  }
                  const addOnTarget = await ordersSvc.addOnTargetInTx(tx, principal.userId, lockedTargetOrderPublicId);
                  if (!addOnTarget) {
                    throw conflict("ADD_ON_TARGET_UNAVAILABLE", "Packets can no longer be added to this project.");
                  }
                  const takenPackets = new Set(addOnTarget.packetNumbers);
                  for (const item of itemsInCart) {
                    if (item.packetNumber !== null && takenPackets.has(item.packetNumber)) {
                      throw conflict(
                        "PACKET_ALREADY_IN_PROJECT",
                        "A selected packet is already part of this project. Remove it and try again.",
                      );
                    }
                  }
                  effectiveProjectName = addOnTarget.projectName;
                } else {
                  const suppliedProjectName = input.projectName?.trim() ?? "";
                  const rawProjectName =
                    suppliedProjectName.length > 0 ? suppliedProjectName : (targetCart.projectName ?? "").trim();
                  if (rawProjectName.length === 0) {
                    throw validation("PROJECT_NAME_REQUIRED", "Enter a project name.");
                  }
                  effectiveProjectName = rawProjectName;
                }

                // Resolve D4 billing details (`saved` profile vs `custom` details) and generation tokens
                // using a locking current read (`{ forUpdate: true }`) under `users` FOR UPDATE so InnoDB
                // REPEATABLE READ never reads a stale pre-lock `customer_billing_profiles` snapshot.
                let resolvedBilling: BillingDetails;
                if (effectiveBillingSource === "saved") {
                  if (
                    !input.savedBillingPublicId ||
                    input.savedBillingVersion === undefined ||
                    input.savedBillingVersion < 1
                  ) {
                    throw validation(
                      "SAVED_BILLING_TOKEN_REQUIRED",
                      "Review your saved billing information and confirm again.",
                    );
                  }
                  const savedProfile = billingProfileSvc
                    ? await billingProfileSvc.getForUserInTx(tx, principal.userId, { forUpdate: true })
                    : null;
                  if (!savedProfile) {
                    throw conflict(
                      "SAVED_BILLING_NOT_FOUND",
                      "Your saved billing information is no longer available. Enter your billing details to continue.",
                    );
                  }
                  if (
                    savedProfile.publicId !== input.savedBillingPublicId ||
                    savedProfile.version !== input.savedBillingVersion
                  ) {
                    throw conflict(
                      "SAVED_BILLING_CHANGED",
                      "Your saved billing information was updated in another window. Review your billing details and confirm again.",
                    );
                  }
                  resolvedBilling = savedProfile.details;
                } else {
                  if (!input.billing) {
                    throw validation("BILLING_REQUIRED", "Enter your billing details to continue.");
                  }
                  if (willSaveBillingProfile) {
                    if (
                      input.savedBillingVersion === undefined ||
                      input.savedBillingVersion < 0 ||
                      (input.savedBillingVersion >= 1 && !input.savedBillingPublicId)
                    ) {
                      throw validation(
                        "SAVED_BILLING_TOKEN_REQUIRED",
                        "Review your billing choice and confirm again.",
                      );
                    }
                  }
                  if (willSaveBillingProfile && billingProfileSvc) {
                    const currentProfile = await billingProfileSvc.getForUserInTx(tx, principal.userId, {
                      forUpdate: true,
                    });
                    const expectedAbsent =
                      input.savedBillingVersion === 0 || input.savedBillingPublicId === null;
                    if (expectedAbsent) {
                      if (currentProfile !== null) {
                        throw conflict(
                          "SAVED_BILLING_CHANGED",
                          "Billing information was saved in another window. Review your billing choice and confirm again.",
                        );
                      }
                    } else if (
                      !currentProfile ||
                      currentProfile.version !== input.savedBillingVersion ||
                      currentProfile.publicId !== input.savedBillingPublicId
                    ) {
                      throw conflict(
                        "SAVED_BILLING_CHANGED",
                        "Your saved billing information changed in another window. Review your billing choice and confirm again.",
                      );
                    }
                  }
                  resolvedBilling = input.billing;
                }

                // Decision D14: evaluate `orders.gates.placeOrder` BEFORE inline `recordCheckoutAcceptances`
                // when the gate requires a typed signature (`signatureMode === "typed_name"`), unless
                // `input.policyAcceptances` already supplies a non-empty `signerName` for that policy version.
                const placeOrderAgreement = await ordersSvc.getPlaceOrderAgreementStatus(principal, tx);
                let acceptancesToRecord = input.policyAcceptances;
                if (
                  placeOrderAgreement.required &&
                  placeOrderAgreement.signatureMode === "typed_name" &&
                  placeOrderAgreement.policyPublicId !== null
                ) {
                  const currentlyPending = await complianceSvc.requiredAcceptancesFor(principal.userId, {
                    audience: "customer",
                    tx,
                  });
                  const gatePending = currentlyPending.find(
                    (policy) => policy.documentPublicId === placeOrderAgreement.policyPublicId,
                  );
                  if (!placeOrderAgreement.met) {
                    const hasInlineTypedSignatureForGate = gatePending
                      ? input.policyAcceptances.some(
                          (item) =>
                            item.versionPublicId === gatePending.versionPublicId &&
                            Boolean(item.signerName && item.signerName.trim().length > 0),
                        )
                      : input.policyAcceptances.some((item) => Boolean(item.signerName && item.signerName.trim().length > 0));
                    if (!hasInlineTypedSignatureForGate) {
                      await ordersSvc.assertCustomerMayPlaceOrder(principal, tx);
                    }
                  } else {
                    const pendingVersionIds = new Set(currentlyPending.map((policy) => policy.versionPublicId));
                    acceptancesToRecord = input.policyAcceptances.filter(
                      (item) =>
                        pendingVersionIds.has(item.versionPublicId) ||
                        Boolean(item.signerName && item.signerName.trim().length > 0),
                    );
                  }
                }

                // Record any remaining checkout policy acceptances before order creation (orders re-asserts compliance & placeOrder gate inside tx)
                if (acceptancesToRecord.length > 0) {
                  await complianceSvc.recordCheckoutAcceptances(
                    {
                      principal,
                      items: acceptancesToRecord,
                    },
                    tx,
                  );
                }

                // Decision D14: assert `orders.gates.placeOrder` before `assertRequiredPoliciesAccepted` and before
                // promo redemption or order/invoice creation so an unsatisfied gate always raises `AGREEMENT_REQUIRED`.
                await ordersSvc.assertCustomerMayPlaceOrder(principal, tx);
                await complianceSvc.assertRequiredPoliciesAccepted(principal.userId, { audience: "customer", tx });

                // Recompute live catalogue prices, bundle discount & promo redemption via orders.createOrderFromCheckoutInTx
                const createdOrder = await ordersSvc.createOrderFromCheckoutInTx(
                  principal,
                  {
                    projectName: effectiveProjectName,
                    items: itemsInCart.map((item) => ({
                      productPublicId: item.productPublicId,
                      quantity: item.quantity,
                    })),
                    ...(input.note ? { note: input.note } : {}),
                    ...(storedPromoCode ? { promoCode: storedPromoCode } : {}),
                    ...(lockedTargetOrderPublicId ? { addToOrderPublicId: lockedTargetOrderPublicId } : {}),
                    idempotencyKey: input.idempotencyKey,
                  },
                  tx,
                );

                // Recompute server-side tax in minor units on subtotal after discount
                const taxQuote = await complianceSvc.quoteTaxMinor(
                  {
                    subtotalAfterDiscountMinor: createdOrder.totalMinor,
                    currency: createdOrder.currency,
                    billingCountry: resolvedBilling.country,
                    billingRegion: resolvedBilling.region || null,
                  },
                  tx,
                );

                // Issue one consolidated invoice atomically in the SAME transaction
                const issuedInvoice = await complianceSvc.issueCheckoutInvoiceInTx(
                  {
                    principal,
                    orderId: createdOrder.id,
                    orderPublicId: createdOrder.publicId,
                    currency: createdOrder.currency,
                    lines: createdOrder.lineItems.map((li) => ({
                      description: li.name,
                      quantity: li.quantity,
                      unitAmountMinor: li.unitPriceMinor,
                    })),
                    discountMinor: createdOrder.discountMinor,
                    taxMinor: taxQuote.taxMinor,
                    memo: formatBillingMemo(resolvedBilling),
                  },
                  tx,
                );

                if (input.expectedTotalMinor !== undefined && issuedInvoice.totalMinor !== input.expectedTotalMinor) {
                  throw new DomainError(
                    "CONFLICT",
                    "TOTAL_CHANGED_RECONFIRM",
                    "Your order total has changed. Your order was not placed — please review the updated total and confirm again.",
                    {
                      newTotalMinor: issuedInvoice.totalMinor,
                      currency: issuedInvoice.currency,
                    },
                  );
                }

                // Decision D5 (`payments.small_totals`): evaluate provider minimum inside `tx` so `"block"` rolls back cleanly without orphan orders/invoices.
                const amountEval = await paymentsSvc.evaluateCheckoutAmount(
                  issuedInvoice.totalMinor,
                  issuedInvoice.currency,
                  tx,
                );
                if (amountEval.smallTotalAction === "block") {
                  const minFormatted = (amountEval.minimumMinor / 100).toFixed(2);
                  throw new DomainError(
                    "CONFLICT",
                    "AMOUNT_BELOW_PROVIDER_MINIMUM",
                    `Online card payments require a minimum charge of ${issuedInvoice.currency} ${minFormatted}. Add another item or remove the discount code to continue.`,
                    {
                      minimumMinor: amountEval.minimumMinor,
                      totalMinor: issuedInvoice.totalMinor,
                      currency: issuedInvoice.currency,
                    },
                  );
                }

                // Decision D4: persist billing details to `customer_billing_profiles` when requested on custom billing.
                const shouldSaveBillingProfile =
                  effectiveBillingSource === "custom" && input.saveAsBillingProfile === true;
                if (shouldSaveBillingProfile && billingProfileSvc) {
                  await billingProfileSvc.saveForUserInTx(tx, principal.userId, resolvedBilling, {
                    userId: principal.userId,
                    role: liveActor.role,
                    via: "checkout",
                  });
                }

                const now = deps.clock.now();

                // Persist authoritative billed snapshots onto cart_items for auditability & cancel-restoration display
                const billedByProduct = new Map(createdOrder.lineItems.map((li) => [li.productPublicId, li]));
                for (const row of itemsInCart) {
                  const billed = billedByProduct.get(row.productPublicId);
                  if (billed) {
                    await tx
                      .update(cartItems)
                      .set({
                        snapshotName: billed.name,
                        snapshotUnitPriceMinor: billed.unitPriceMinor,
                        snapshotCurrency: billed.currency,
                        updatedAt: now,
                      })
                      .where(eq(cartItems.id, row.id));
                  }
                }

                const promoDiscountMinor = createdOrder.promoDiscountMinor ?? 0;
                const promoLabel = createdOrder.promoLabel ?? null;
                const zeroTotal = issuedInvoice.totalMinor === 0;

                const nextVersion = targetCart.version + 1;
                const [casUpdate] = await tx
                  .update(carts)
                  .set({
                    activeOwnerSlot: null,
                    // Never record a predictive waiver or checked_out state before settlement confirms in Phase 2.
                    // Only legacy zero-total checkouts (where no Wave-2 receipt settlement step exists) finish in Phase 1.
                    status: zeroTotal && !paymentsSvc.supportsSettledReceipts ? "checked_out" : "awaiting_payment",
                    paymentMode: null,
                    paymentAttemptPublicId: null,
                    projectName: effectiveProjectName,
                    noteEnc: encryptNote(input.note ?? "", targetCart.publicId),
                    billingEnc: encryptBilling(resolvedBilling, targetCart.publicId),
                    billingCountry: resolvedBilling.country,
                    billingRegion: resolvedBilling.region || null,
                    // Wipe raw code ciphertext post-checkout; retain public ID & customer-facing label snapshot only.
                    appliedPromoCodeEnc: null,
                    appliedPromoIdempotencyKey: null,
                    checkoutIdempotencyKey: input.idempotencyKey,
                    checkoutOrderId: createdOrder.id,
                    checkoutOrderPublicId: createdOrder.publicId,
                    checkoutOrderReference: createdOrder.reference,
                    checkoutInvoiceId: issuedInvoice.invoiceId,
                    checkoutInvoicePublicId: issuedInvoice.invoicePublicId,
                    checkoutInvoiceNumber: issuedInvoice.invoiceNumber,
                    checkedOutCurrency: issuedInvoice.currency,
                    checkedOutSubtotalMinor: issuedInvoice.subtotalMinor,
                    checkedOutDiscountMinor: issuedInvoice.discountMinor,
                    checkedOutDiscountLabel: createdOrder.discountLabel,
                    checkedOutPromoDiscountMinor: promoDiscountMinor,
                    checkedOutPromoLabel: promoLabel,
                    checkedOutTaxRateBps: taxQuote.taxRateBps,
                    checkedOutTaxMinor: issuedInvoice.taxMinor,
                    checkedOutTotalMinor: issuedInvoice.totalMinor,
                    checkedOutWaivedMinor: 0,
                    lastActivityAt: now,
                    checkedOutAt: now,
                    version: nextVersion,
                    updatedAt: now,
                  })
                  .where(and(eq(carts.id, targetCart.id), eq(carts.version, targetCart.version), eq(carts.status, "open")));
                if (casUpdate.affectedRows !== 1) throw staleCartVersion();

                await deps.audit.record(
                  {
                    category: "business",
                    eventName: "cart.checked_out",
                    action: "transition",
                    outcome: "completed",
                    actor: { userId: principal.userId, role: liveActor.role },
                    resource: { type: "cart", publicId: targetCart.publicId },
                    attributes: {
                      order_public_id: createdOrder.publicId,
                      invoice_public_id: issuedInvoice.invoicePublicId,
                      add_to_order_public_id: lockedTargetOrderPublicId,
                      billing_source: effectiveBillingSource,
                      saved_billing_updated: Boolean(shouldSaveBillingProfile && billingProfileSvc),
                      ...(zeroTotal ? { payment_mode: "no_payment_due" } : {}),
                      currency: issuedInvoice.currency,
                      subtotal_minor: issuedInvoice.subtotalMinor,
                      discount_minor: issuedInvoice.discountMinor,
                      promo_public_id: promoDiscountMinor > 0 ? targetCart.appliedPromoPublicId : null,
                      promo_discount_minor: promoDiscountMinor,
                      tax_minor: issuedInvoice.taxMinor,
                      total_minor: issuedInvoice.totalMinor,
                    },
                    safeCounts: { items: itemsInCart.length },
                  },
                  tx,
                );

                return {
                  cartId: targetCart.id,
                  cartPublicId: targetCart.publicId,
                  cartVersion: nextVersion,
                  orderPublicId: createdOrder.publicId,
                  orderReference: createdOrder.reference,
                  invoicePublicId: issuedInvoice.invoicePublicId,
                  invoiceNumber: issuedInvoice.invoiceNumber,
                  currency: issuedInvoice.currency,
                  totalMinor: issuedInvoice.totalMinor,
                  afterCommit: createdOrder.afterCommit,
                };
              });
              break;
            } catch (innerErr) {
              if (innerErr === RETRY_ROOT_LOCK_SENTINEL) {
                if (sentinelRetries >= 1) {
                  throw staleCartVersion();
                }
                sentinelRetries += 1;
                continue;
              }
              if (isMysqlDeadlockError(innerErr) && deadlockRetries < 3) {
                deadlockRetries += 1;
                await new Promise((resolve) => setTimeout(resolve, 10 * deadlockRetries));
                continue;
              }
              throw innerErr;
            }
          }
          if (!txOutcome) throw staleCartVersion();
          committed = txOutcome;
        } catch (err) {
          if (deniedOtherCustomerCart) {
            await denyCartAuthz(principal, "NOT_CART_OWNER", { type: "cart", publicId: input.cartPublicId });
            throw err;
          }
          if (deniedAddOnTargetOrderId) {
            await denyCartAuthz(principal, "ADD_ON_TARGET_NOT_AUTHORIZED", {
              type: "order",
              publicId: deniedAddOnTargetOrderId,
            });
            throw err;
          }
          // Decisions D3 & D5: if an applied code stopped being valid (or hit a lowered platform discount limit)
          // before checkout completed, DO NOT place the order; clear the invalid code and surface the updated total.
          if (
            hadAppliedPromoOnCart &&
            err instanceof DomainError &&
            (err.reasonCode === "PROMO_NOT_APPLICABLE" ||
              PROMO_SPECIFIC_REASON_CODES.has(err.reasonCode) ||
              err.code === "RATE_LIMITED")
          ) {
            await deps.db.transaction(async (cleanupTx) => {
              const [openRow] = await cleanupTx
                .select()
                .from(carts)
                .where(
                  and(
                    eq(carts.publicId, input.cartPublicId),
                    eq(carts.ownerUserId, principal.userId),
                    eq(carts.status, "open"),
                  ),
                )
                .for("update")
                .limit(1);
              if (!openRow || !openRow.appliedPromoCodeEnc) return;
              const now = deps.clock.now();
              await bumpCartVersionInTx(cleanupTx, openRow, now, {
                appliedPromoCodeEnc: null,
                appliedPromoPublicId: null,
                appliedPromoLabel: null,
                appliedPromoIdempotencyKey: null,
              });
              await deps.audit.record(
                {
                  category: "business",
                  eventName: "cart.promo.invalidated_at_checkout",
                  action: "transition",
                  outcome: "refused",
                  reasonCode: err.reasonCode,
                  actor: { userId: principal.userId, role: principal.role },
                  resource: { type: "cart", publicId: openRow.publicId },
                  attributes: {
                    promo_public_id: invalidatedPromoPublicId,
                    promo_label: invalidatedPromoLabel,
                  },
                },
                cleanupTx,
              );
            });

            const refreshed = await hydrateOpenCartForUser(principal);
            const reconfirmData: Record<string, string | number | boolean | readonly string[]> = {
              promoReasonCode: err.reasonCode,
              newTotalMinor: refreshed.totals.totalMinor,
              cartVersion: refreshed.version,
            };
            const prevLabel: string | null = invalidatedPromoLabel;
            if (prevLabel) reconfirmData.previousPromoLabel = prevLabel;
            if (refreshed.totals.currency) reconfirmData.currency = refreshed.totals.currency;
            throw new DomainError(
              "CONFLICT",
              "PROMO_RECONFIRM_TOTAL",
              "That discount code is no longer valid. Your order was not placed — please review the updated total and confirm again.",
              reconfirmData,
            );
          }
          throw err;
        }

        if (committed.afterCommit) {
          try {
            await committed.afterCommit();
          } catch (notifyErr) {
            deps.logger.warn("post-checkout order notification callback failed", {
              orderPublicId: committed.orderPublicId,
              errorName: notifyErr instanceof Error ? notifyErr.name : "unknown",
            });
          }
        }
      }

      // Zero-total checkout (e.g. 100% discount or $0 set_total): issue zero-total receipt via payments when Wave-2
      // settled receipts are supported, never create a hosted payment session, and return idempotently on replay.
      if (committed.totalMinor === 0) {
        let zeroReceiptPublicId: string | undefined;
        if (paymentsSvc.supportsSettledReceipts) {
          try {
            const settledZero = await paymentsSvc.startCheckout(
              committed.invoicePublicId,
              {
                successPath: "/checkout/return",
                cancelPath: "/checkout/cancel",
              },
              {
                principal,
                cartPublicId: committed.cartPublicId,
                idempotencyKey: input.idempotencyKey,
              },
            );
            if (settledZero.mode === "settled" && settledZero.receiptPublicId) {
              zeroReceiptPublicId = settledZero.receiptPublicId;
            }
          } catch (err) {
            if (!(err instanceof DomainError && err.reasonCode === "INVOICE_ALREADY_PAID")) {
              throw err;
            }
            const ledgerZero = await paymentsSvc.getCheckoutStatus(principal, {
              invoicePublicId: committed.invoicePublicId,
            });
            if (ledgerZero.receiptPublicId) {
              zeroReceiptPublicId = ledgerZero.receiptPublicId;
            }
          }
          await deps.db.transaction(async (tx) => {
            const [locked] = await tx.select().from(carts).where(eq(carts.id, committed.cartId)).for("update").limit(1);
            if (!locked || locked.status === "checked_out") return;
            const now = deps.clock.now();
            await tx
              .update(carts)
              .set({
                status: "checked_out",
                paymentMode: null,
                paymentAttemptPublicId: null,
                checkedOutWaivedMinor: 0,
                version: locked.version + 1,
                updatedAt: now,
              })
              .where(eq(carts.id, locked.id));
          });
        }
        return {
          mode: "no_payment_due",
          cartPublicId: committed.cartPublicId,
          orderPublicId: committed.orderPublicId,
          orderReference: committed.orderReference,
          invoicePublicId: committed.invoicePublicId,
          invoiceNumber: committed.invoiceNumber,
          currency: committed.currency,
          totalMinor: 0,
          ...(zeroReceiptPublicId ? { receiptPublicId: zeroReceiptPublicId } : {}),
        } satisfies CheckoutCartResult;
      }

      // Start hosted payment session, waive sub-minimum balance, or settle into pay-by-invoice mode OUTSIDE `tx`.
      // On idempotent replay (`existingByIdem`), we NEVER return a predictive waiver from cart columns: we re-run
      // `paymentsSvc.startCheckout` (or reconcile against the actual invoice ledger on `INVOICE_ALREADY_PAID`) so
      // `checkedOutWaivedMinor` and the returned mode reflect what actually settled.
      let paymentStart: Awaited<ReturnType<typeof paymentsSvc.startCheckout>>;
      try {
        paymentStart = await paymentsSvc.startCheckout(
          committed.invoicePublicId,
          {
            successPath: "/checkout/return",
            cancelPath: "/checkout/cancel",
          },
          {
            principal,
            cartPublicId: committed.cartPublicId,
            idempotencyKey: input.idempotencyKey,
          },
        );
      } catch (err) {
        let recoveredSettledStart: Awaited<ReturnType<typeof paymentsSvc.startCheckout>> | null = null;
        if (existingByIdem && err instanceof DomainError && err.reasonCode === "INVOICE_ALREADY_PAID") {
          const ledgerStatus = await paymentsSvc.getCheckoutStatus(principal, {
            invoicePublicId: committed.invoicePublicId,
          });
          if (ledgerStatus.invoiceStatus === "paid" && (ledgerStatus.waivedMinor ?? 0) > 0) {
            recoveredSettledStart = {
              mode: "settled",
              settlementKind: "waived_small_total",
              invoicePublicId: committed.invoicePublicId,
              waivedMinor: ledgerStatus.waivedMinor!,
              ...(ledgerStatus.receiptPublicId !== undefined ? { receiptPublicId: ledgerStatus.receiptPublicId } : {}),
            };
          } else if (existingByIdem.paymentMode === "invoice") {
            return {
              mode: "invoice",
              cartPublicId: committed.cartPublicId,
              orderPublicId: committed.orderPublicId,
              orderReference: committed.orderReference,
              invoicePublicId: committed.invoicePublicId,
              invoiceNumber: committed.invoiceNumber,
              currency: committed.currency,
              totalMinor: committed.totalMinor,
            } satisfies CheckoutCartResult;
          } else if (ledgerStatus.invoiceStatus === "paid") {
            await deps.db.transaction(async (tx) => {
              const [locked] = await tx.select().from(carts).where(eq(carts.id, committed.cartId)).for("update").limit(1);
              if (!locked || locked.status === "checked_out") return;
              const now = deps.clock.now();
              await tx
                .update(carts)
                .set({
                  status: "checked_out",
                  version: locked.version + 1,
                  updatedAt: now,
                })
                .where(eq(carts.id, locked.id));
            });
            return {
              mode: "paid",
              cartPublicId: committed.cartPublicId,
              orderPublicId: committed.orderPublicId,
              orderReference: committed.orderReference,
              invoicePublicId: committed.invoicePublicId,
              invoiceNumber: committed.invoiceNumber,
              currency: committed.currency,
              totalMinor: committed.totalMinor,
              ...(ledgerStatus.receiptPublicId !== undefined ? { receiptPublicId: ledgerStatus.receiptPublicId } : {}),
            } satisfies CheckoutCartResult;
          }
        }

        if (recoveredSettledStart) {
          paymentStart = recoveredSettledStart;
        } else {
          const classified = classifyPostCommitPaymentFailure(err);
          const onlinePaymentAvailable =
            classified.explicitOnlineAvailable !== null
              ? classified.explicitOnlineAvailable
              : classified.failureClass === "configuration" ||
                  classified.failureClass === "below_minimum" ||
                  classified.failureClass === "currency_mismatch" ||
                  classified.failureClass === "order_locked"
                ? false
                : await paymentsSvc.isOnlineCheckoutEnabled().catch(() => false);

          await deps.db.transaction(async (tx) => {
            const [locked] = await tx.select().from(carts).where(eq(carts.id, committed.cartId)).for("update").limit(1);
            if (!locked) return;
            const now = deps.clock.now();
            if (
              locked.status === "awaiting_payment" &&
              classified.attemptPublicId !== null &&
              locked.paymentAttemptPublicId !== classified.attemptPublicId
            ) {
              await tx
                .update(carts)
                .set({
                  paymentAttemptPublicId: classified.attemptPublicId,
                  version: locked.version + 1,
                  updatedAt: now,
                })
                .where(eq(carts.id, locked.id));
            }
            await deps.audit.record(
              {
                category: "integration",
                eventName: "cart.checkout_payment_start_failed",
                action: "transition",
                outcome: "failed",
                severity: "WARN",
                reasonCode: classified.reasonCode,
                actor: { userId: principal.userId, role: principal.role },
                resource: { type: "cart", publicId: committed.cartPublicId },
                orderPublicId: committed.orderPublicId,
                attributes: {
                  order_public_id: committed.orderPublicId,
                  invoice_public_id: committed.invoicePublicId,
                  attempt_public_id: classified.attemptPublicId,
                  failure_class: classified.failureClass,
                  online_payment_available: onlinePaymentAvailable,
                },
              },
              tx,
            );
          });

          return {
            mode: "payment_unavailable",
            cartPublicId: committed.cartPublicId,
            orderPublicId: committed.orderPublicId,
            orderReference: committed.orderReference,
            invoicePublicId: committed.invoicePublicId,
            invoiceNumber: committed.invoiceNumber,
            attemptPublicId: classified.attemptPublicId,
            currency: committed.currency,
            totalMinor: committed.totalMinor,
            onlinePaymentAvailable,
            reasonCode: classified.reasonCode,
            failureClass: classified.failureClass,
            safeMessage: classified.safeMessage,
          } satisfies CheckoutCartResult;
        }
      }

      if (paymentStart.mode === "settled") {
        const settledWaivedMinor =
          paymentStart.settlementKind === "waived_small_total"
            ? (paymentStart.waivedMinor ?? committed.totalMinor)
            : 0;

        await deps.db.transaction(async (tx) => {
          const [locked] = await tx.select().from(carts).where(eq(carts.id, committed.cartId)).for("update").limit(1);
          if (!locked) return;
          const alreadyReconciled =
            locked.status === "checked_out" &&
            locked.paymentMode === null &&
            locked.paymentAttemptPublicId === null &&
            (locked.checkedOutWaivedMinor ?? 0) === settledWaivedMinor;
          if (alreadyReconciled) return;

          const now = deps.clock.now();
          await tx
            .update(carts)
            .set({
              status: "checked_out",
              paymentMode: null,
              paymentAttemptPublicId: null,
              checkedOutWaivedMinor: settledWaivedMinor,
              version: locked.version + 1,
              updatedAt: now,
            })
            .where(eq(carts.id, locked.id));

          await deps.audit.record(
            {
              category: "business",
              eventName: "cart.checkout_payment_started",
              action: "transition",
              outcome: "completed",
              actor: { userId: principal.userId, role: principal.role },
              resource: { type: "cart", publicId: committed.cartPublicId },
              attributes: {
                order_public_id: committed.orderPublicId,
                invoice_public_id: committed.invoicePublicId,
                payment_mode:
                  paymentStart.settlementKind === "waived_small_total" ? "waived_small_total" : "no_payment_due",
                waived_minor: settledWaivedMinor,
                receipt_public_id: paymentStart.receiptPublicId ?? null,
              },
            },
            tx,
          );
        });

        if (paymentStart.settlementKind === "waived_small_total") {
          return {
            mode: "waived_small_total",
            cartPublicId: committed.cartPublicId,
            orderPublicId: committed.orderPublicId,
            orderReference: committed.orderReference,
            invoicePublicId: committed.invoicePublicId,
            invoiceNumber: committed.invoiceNumber,
            currency: committed.currency,
            totalMinor: committed.totalMinor,
            waivedMinor: settledWaivedMinor,
            ...(paymentStart.receiptPublicId ? { receiptPublicId: paymentStart.receiptPublicId } : {}),
          } satisfies CheckoutCartResult;
        }

        return {
          mode: "no_payment_due",
          cartPublicId: committed.cartPublicId,
          orderPublicId: committed.orderPublicId,
          orderReference: committed.orderReference,
          invoicePublicId: committed.invoicePublicId,
          invoiceNumber: committed.invoiceNumber,
          currency: committed.currency,
          totalMinor: 0,
          ...(paymentStart.receiptPublicId ? { receiptPublicId: paymentStart.receiptPublicId } : {}),
        } satisfies CheckoutCartResult;
      }

      let preservedSettledOutcome: { kind: "waived_small_total" | "no_payment_due"; waivedMinor: number } | null = null;
      await deps.db.transaction(async (tx) => {
        const [locked] = await tx.select().from(carts).where(eq(carts.id, committed.cartId)).for("update").limit(1);
        if (!locked) return;
        // Preserve an authoritative terminal settlement already reconciled by a concurrent completion.
        if (locked.status === "checked_out" && locked.paymentMode === null) {
          const existingWaived = locked.checkedOutWaivedMinor ?? 0;
          if (existingWaived > 0) {
            preservedSettledOutcome = { kind: "waived_small_total", waivedMinor: existingWaived };
            return;
          }
          if (locked.checkedOutTotalMinor === 0) {
            preservedSettledOutcome = { kind: "no_payment_due", waivedMinor: 0 };
            return;
          }
        }
        const nextStatus =
          locked.status === "checked_out" || paymentStart.mode === "invoice"
            ? "checked_out"
            : "awaiting_payment";
        const nextAttemptPublicId = paymentStart.mode === "redirect" ? paymentStart.attemptPublicId : null;
        const alreadyReconciled =
          locked.status === nextStatus &&
          locked.paymentMode === paymentStart.mode &&
          locked.paymentAttemptPublicId === nextAttemptPublicId &&
          (locked.checkedOutWaivedMinor ?? 0) === 0;
        if (alreadyReconciled) return;

        const now = deps.clock.now();
        await tx
          .update(carts)
          .set({
            status: nextStatus,
            paymentMode: paymentStart.mode,
            paymentAttemptPublicId: nextAttemptPublicId,
            checkedOutWaivedMinor: 0,
            version: locked.version + 1,
            updatedAt: now,
          })
          .where(eq(carts.id, locked.id));

        await deps.audit.record(
          {
            category: "business",
            eventName: "cart.checkout_payment_started",
            action: "transition",
            outcome: "completed",
            actor: { userId: principal.userId, role: principal.role },
            resource: { type: "cart", publicId: committed.cartPublicId },
            attributes: {
              order_public_id: committed.orderPublicId,
              invoice_public_id: committed.invoicePublicId,
              payment_mode: paymentStart.mode,
              provider: paymentStart.mode === "redirect" ? paymentStart.provider : "none",
              attempt_public_id: nextAttemptPublicId,
            },
          },
          tx,
        );
      });

      const preserved = preservedSettledOutcome as {
        kind: "waived_small_total" | "no_payment_due";
        waivedMinor: number;
      } | null;
      if (preserved) {
        if (preserved.kind === "waived_small_total") {
          return {
            mode: "waived_small_total",
            cartPublicId: committed.cartPublicId,
            orderPublicId: committed.orderPublicId,
            orderReference: committed.orderReference,
            invoicePublicId: committed.invoicePublicId,
            invoiceNumber: committed.invoiceNumber,
            currency: committed.currency,
            totalMinor: committed.totalMinor,
            waivedMinor: preserved.waivedMinor,
          } satisfies CheckoutCartResult;
        }
        return {
          mode: "no_payment_due",
          cartPublicId: committed.cartPublicId,
          orderPublicId: committed.orderPublicId,
          orderReference: committed.orderReference,
          invoicePublicId: committed.invoicePublicId,
          invoiceNumber: committed.invoiceNumber,
          currency: committed.currency,
          totalMinor: 0,
        } satisfies CheckoutCartResult;
      }

      if (paymentStart.mode === "invoice") {
        return {
          mode: "invoice",
          cartPublicId: committed.cartPublicId,
          orderPublicId: committed.orderPublicId,
          orderReference: committed.orderReference,
          invoicePublicId: committed.invoicePublicId,
          invoiceNumber: committed.invoiceNumber,
          currency: committed.currency,
          totalMinor: committed.totalMinor,
        } satisfies CheckoutCartResult;
      }

      return {
        mode: "redirect",
        cartPublicId: committed.cartPublicId,
        orderPublicId: committed.orderPublicId,
        orderReference: committed.orderReference,
        invoicePublicId: committed.invoicePublicId,
        invoiceNumber: committed.invoiceNumber,
        attemptPublicId: paymentStart.attemptPublicId,
        provider: paymentStart.provider,
        environment: paymentStart.environment,
        redirectUrl: paymentStart.redirectUrl,
        currency: committed.currency,
        totalMinor: committed.totalMinor,
      } satisfies CheckoutCartResult;
    },

    async getCheckoutStatus(principal, input) {
      await assertCustomerPrecheck(principal);
      await assertCartEnabled();

      // Strictly read-only: NEVER mutates cart, attempt, or invoice state (Decision 12).
      const paymentsSvc = cartPaymentsPort(deps.services);
      let cartRow: CartRow | undefined;
      let paymentStatus: Awaited<ReturnType<typeof paymentsSvc.getCheckoutStatus>>;

      if (input.cartPublicId) {
        const [found] = await deps.db.select().from(carts).where(eq(carts.publicId, input.cartPublicId)).limit(1);
        cartRow = found;
        if (!cartRow) throw cartNotFound();
        if (cartRow.ownerUserId !== principal.userId) {
          await denyCartAuthz(principal, "NOT_CART_OWNER", { type: "cart", publicId: cartRow.publicId });
          throw cartNotFound();
        }
        if (!cartRow.checkoutInvoicePublicId) {
          throw conflict("CART_NOT_CHECKED_OUT", "This cart has not completed checkout yet.");
        }
        if (
          !cartRow.checkoutOrderPublicId ||
          !cartRow.checkoutOrderReference ||
          !(await isCheckoutOrderLive(deps.db, cartRow))
        ) {
          throw cartNotFound();
        }
        try {
          paymentStatus = await paymentsSvc.getCheckoutStatus(principal, {
            invoicePublicId: cartRow.checkoutInvoicePublicId,
            ...(input.attemptPublicId ? { attemptPublicId: input.attemptPublicId } : {}),
          });
        } catch (err) {
          if (err instanceof DomainError && err.code === "NOT_FOUND") {
            throw cartNotFound();
          }
          throw err;
        }
        if (
          input.attemptPublicId &&
          (paymentStatus.attempt?.attemptPublicId !== input.attemptPublicId ||
            paymentStatus.invoicePublicId !== cartRow.checkoutInvoicePublicId)
        ) {
          throw cartNotFound();
        }
      } else if (input.attemptPublicId) {
        const [foundByAttempt] = await deps.db
          .select()
          .from(carts)
          .where(eq(carts.paymentAttemptPublicId, input.attemptPublicId))
          .limit(1);
        if (foundByAttempt) {
          if (foundByAttempt.ownerUserId !== principal.userId) {
            await denyCartAuthz(principal, "NOT_CART_OWNER", { type: "cart", publicId: foundByAttempt.publicId });
            throw cartNotFound();
          }
          if (!foundByAttempt.checkoutInvoicePublicId) {
            throw conflict("CART_NOT_CHECKED_OUT", "This cart has not completed checkout yet.");
          }
          if (
            !foundByAttempt.checkoutOrderPublicId ||
            !foundByAttempt.checkoutOrderReference ||
            !(await isCheckoutOrderLive(deps.db, foundByAttempt))
          ) {
            throw cartNotFound();
          }
          try {
            paymentStatus = await paymentsSvc.getCheckoutStatus(principal, {
              invoicePublicId: foundByAttempt.checkoutInvoicePublicId,
              attemptPublicId: input.attemptPublicId,
            });
          } catch (err) {
            if (err instanceof DomainError && err.code === "NOT_FOUND") {
              throw cartNotFound();
            }
            throw err;
          }
          cartRow = foundByAttempt;
        } else {
          // Support retry attempts created via `payments.startInvoiceCheckout` for a committed cart's invoice.
          try {
            paymentStatus = await paymentsSvc.getCheckoutStatus(principal, {
              attemptPublicId: input.attemptPublicId,
            });
          } catch (err) {
            if (err instanceof DomainError && err.code === "NOT_FOUND") {
              throw cartNotFound();
            }
            throw err;
          }
          const [foundByInvoice] = await deps.db
            .select()
            .from(carts)
            .where(eq(carts.checkoutInvoicePublicId, paymentStatus.invoicePublicId))
            .orderBy(desc(carts.id))
            .limit(1);
          if (!foundByInvoice) throw cartNotFound();
          if (foundByInvoice.ownerUserId !== principal.userId) {
            await denyCartAuthz(principal, "NOT_CART_OWNER", { type: "cart", publicId: foundByInvoice.publicId });
            throw cartNotFound();
          }
          if (!foundByInvoice.checkoutInvoicePublicId) {
            throw conflict("CART_NOT_CHECKED_OUT", "This cart has not completed checkout yet.");
          }
          if (
            !foundByInvoice.checkoutOrderPublicId ||
            !foundByInvoice.checkoutOrderReference ||
            !(await isCheckoutOrderLive(deps.db, foundByInvoice))
          ) {
            throw cartNotFound();
          }
          cartRow = foundByInvoice;
        }
      } else {
        throw cartNotFound();
      }

      const now = deps.clock.now();
      const waivedMinor =
        paymentStatus.invoiceStatus === "paid" ? (paymentStatus.waivedMinor ?? 0) : 0;
      const isWaivedSmallTotal = waivedMinor > 0;
      const isNoPaymentDue =
        !isWaivedSmallTotal &&
        (cartRow.checkedOutTotalMinor ?? paymentStatus.amountMinor) === 0 &&
        cartRow.paymentMode === null;
      const attempt = paymentStatus.attempt;
      const attemptRedirectedUnexpired = Boolean(
        attempt &&
          attempt.status === "redirected" &&
          (!attempt.expiresAt || attempt.expiresAt.getTime() > now.getTime()),
      );
      const attemptInFlight = paymentStatus.attemptInFlight ?? attemptRedirectedUnexpired;
      const onlinePaymentAvailable =
        paymentStatus.onlinePaymentAvailable ??
        (paymentStatus.providerConfigured !== "none" &&
          paymentStatus.invoiceStatus === "issued" &&
          paymentStatus.balanceDueMinor > 0);
      const onlinePaymentUnavailableReason =
        paymentStatus.onlinePaymentUnavailableReason ??
        (!onlinePaymentAvailable
          ? paymentStatus.providerConfigured === "none"
            ? "provider_off"
            : "invoice_not_payable"
          : null);
      const lastAttemptFailureClass = paymentStatus.lastAttemptFailureClass ?? null;
      const arrivedFromProviderWithRedirectedAttempt = Boolean(
        input.attemptPublicId && !input.cartPublicId && attemptRedirectedUnexpired,
      );

      let confirmationState: CheckoutConfirmationState;
      if ((isNoPaymentDue || isWaivedSmallTotal) && paymentStatus.invoiceStatus === "paid") {
        confirmationState = "no_payment_due";
      } else if (paymentStatus.invoiceStatus === "paid") {
        confirmationState = "paid";
      } else if (cartRow.paymentMode === "invoice" && paymentStatus.invoiceStatus === "issued") {
        confirmationState = "invoice_issued";
      } else if (cartRow.status === "restored" || attempt?.status === "cancelled" || paymentStatus.invoiceStatus === "void") {
        confirmationState = "cancelled";
      } else if (arrivedFromProviderWithRedirectedAttempt) {
        confirmationState = "pending_confirmation";
      } else {
        confirmationState = "awaiting_payment";
      }

      const alreadyRestored = cartRow.status === "restored";
      const canRestoreToCart =
        !alreadyRestored &&
        !isWaivedSmallTotal &&
        !isNoPaymentDue &&
        paymentStatus.invoiceStatus !== "paid" &&
        paymentStatus.invoiceStatus !== "void" &&
        (cartRow.paymentMode === "redirect" ||
          (cartRow.status === "awaiting_payment" && cartRow.paymentMode === null));

      return {
        cartPublicId: cartRow.publicId,
        confirmationState,
        paymentMode: isNoPaymentDue
          ? "no_payment_due"
          : isWaivedSmallTotal
            ? "waived_small_total"
            : (cartRow.paymentMode ?? (paymentStatus.providerConfigured !== "none" ? "redirect" : "invoice")),
        provider: attempt?.provider ?? paymentStatus.providerConfigured,
        attemptPublicId: attempt?.attemptPublicId ?? cartRow.paymentAttemptPublicId ?? null,
        attemptStatus: attempt?.status ?? null,
        attemptInFlight,
        onlinePaymentAvailable,
        onlinePaymentUnavailableReason,
        lastAttemptFailureClass,
        failureReasonCode: attempt?.failureReasonCode ?? null,
        orderPublicId: cartRow.checkoutOrderPublicId!,
        orderReference: cartRow.checkoutOrderReference!,
        invoicePublicId: cartRow.checkoutInvoicePublicId!,
        invoiceNumber: paymentStatus.invoiceNumber ?? cartRow.checkoutInvoiceNumber ?? null,
        invoiceStatus: paymentStatus.invoiceStatus,
        currency: cartRow.checkedOutCurrency ?? paymentStatus.currency,
        subtotalMinor: cartRow.checkedOutSubtotalMinor ?? paymentStatus.amountMinor,
        discountMinor: cartRow.checkedOutDiscountMinor ?? 0,
        discountLabel: cartRow.checkedOutDiscountLabel ?? null,
        promoDiscountMinor: cartRow.checkedOutPromoDiscountMinor ?? 0,
        promoLabel: cartRow.checkedOutPromoLabel ?? null,
        taxRateBps: cartRow.checkedOutTaxRateBps ?? 0,
        taxMinor: cartRow.checkedOutTaxMinor ?? 0,
        totalMinor: cartRow.checkedOutTotalMinor ?? paymentStatus.amountMinor,
        waivedMinor,
        balanceDueMinor: paymentStatus.balanceDueMinor,
        receiptPublicId: paymentStatus.receiptPublicId ?? null,
        canRestoreToCart,
        alreadyRestored,
        checkedOutAt: cartRow.checkedOutAt ?? null,
      };
    },

    async restoreCheckout(principal, input): Promise<RestoreCheckoutResult> {
      await assertCustomerPrecheck(principal);
      await assertCartEnabled();

      const paymentsSvc = cartPaymentsPort(deps.services);
      const complianceSvc = cartCompliancePort(deps.services);
      const ordersSvc = cartOrdersPort(deps.services);
      const catalogGroups = await ordersSvc.listActiveCatalog();
      const catalogMap = indexCatalog(catalogGroups);

      // Pre-resolve retry `attemptPublicId` outside `tx` so single-connection pools never deadlock on `paymentsSvc.getCheckoutStatus`.
      let resolvedRetryInvoicePublicId: string | null = null;
      let verifiedRetryAttemptForCart = false;
      if (!input.cartPublicId && input.attemptPublicId) {
        const [directByAttempt] = await deps.db
          .select({ id: carts.id })
          .from(carts)
          .where(eq(carts.paymentAttemptPublicId, input.attemptPublicId))
          .limit(1);
        if (!directByAttempt) {
          try {
            const resolved = await paymentsSvc.getCheckoutStatus(principal, {
              attemptPublicId: input.attemptPublicId,
            });
            resolvedRetryInvoicePublicId = resolved.invoicePublicId;
          } catch (err) {
            if (err instanceof DomainError && err.code === "NOT_FOUND") {
              throw cartNotFound();
            }
            throw err;
          }
        }
      } else if (input.cartPublicId && input.attemptPublicId) {
        const [directCart] = await deps.db
          .select({
            ownerUserId: carts.ownerUserId,
            paymentAttemptPublicId: carts.paymentAttemptPublicId,
            checkoutInvoicePublicId: carts.checkoutInvoicePublicId,
          })
          .from(carts)
          .where(eq(carts.publicId, input.cartPublicId))
          .limit(1);
        if (
          directCart &&
          directCart.ownerUserId === principal.userId &&
          directCart.paymentAttemptPublicId !== input.attemptPublicId
        ) {
          if (!directCart.checkoutInvoicePublicId) throw cartNotFound();
          try {
            const resolved = await paymentsSvc.getCheckoutStatus(principal, {
              invoicePublicId: directCart.checkoutInvoicePublicId,
              attemptPublicId: input.attemptPublicId,
            });
            if (
              resolved.attempt?.attemptPublicId !== input.attemptPublicId ||
              resolved.invoicePublicId !== directCart.checkoutInvoicePublicId
            ) {
              throw cartNotFound();
            }
            verifiedRetryAttemptForCart = true;
          } catch (err) {
            if (err instanceof DomainError && err.code === "NOT_FOUND") {
              throw cartNotFound();
            }
            throw err;
          }
        }
      }

      const RETRY_RESTORE_LOCK_SENTINEL = Symbol("RETRY_RESTORE_LOCK_SENTINEL");
      let deniedOtherCustomer = false;
      let targetCartPublicIdForAudit: string | null = input.cartPublicId ?? null;
      let alreadyRestoredFlag: boolean;

      try {
        let sentinelRetries = 0;
        let deadlockRetries = 0;
        for (;;) {
          deniedOtherCustomer = false;
          targetCartPublicIdForAudit = input.cartPublicId ?? null;
          alreadyRestoredFlag = false;
          try {
            await deps.db.transaction(async (tx) => {
              // 1. Re-validate live actor FIRST (`users FOR UPDATE -> user_sessions FOR UPDATE` via `assertCurrent`) so
              //    customer suspend + `trash.moveToTrash(customer)` (`users FOR UPDATE -> orders FOR UPDATE`) never inverts
              //    with `restoreCheckout` (`users FOR UPDATE -> orders FOR UPDATE/SHARE -> compliance_invoices -> payment_attempts -> carts`).
              const liveActor = await actorCheck(principal, tx, "orders.create");
              if (liveActor.role !== "customer") throw forbidden("CUSTOMER_ROLE_REQUIRED");
              await assertCartEnabled(tx);

              // 2. Unlocked peeks on candidate `sourceCart` and any existing `openCart` so all `orders` rows are locked
              //    in a single `orders.id ASC` pass BEFORE `compliance_invoices` / `payment_attempts` / `carts FOR UPDATE`.
              const [preCart] = input.cartPublicId
                ? await tx.select().from(carts).where(eq(carts.publicId, input.cartPublicId)).limit(1)
                : resolvedRetryInvoicePublicId
                  ? await tx
                      .select()
                      .from(carts)
                      .where(eq(carts.checkoutInvoicePublicId, resolvedRetryInvoicePublicId))
                      .orderBy(desc(carts.id))
                      .limit(1)
                  : await tx
                      .select()
                      .from(carts)
                      .where(eq(carts.paymentAttemptPublicId, input.attemptPublicId!))
                      .limit(1);

              const [preOpenCart] = await tx
                .select({ id: carts.id, addToOrderPublicId: carts.addToOrderPublicId })
                .from(carts)
                .where(and(eq(carts.ownerUserId, principal.userId), eq(carts.activeOwnerSlot, principal.userId)))
                .limit(1);

              const candidateCheckoutCart =
                preCart &&
                preCart.ownerUserId === principal.userId &&
                preCart.status !== "open" &&
                preCart.checkoutInvoicePublicId
                  ? preCart
                  : null;
              const candidateSourceAddTo =
                preCart &&
                preCart.ownerUserId === principal.userId &&
                preCart.status !== "open" &&
                preCart.status !== "restored"
                  ? (preCart.addToOrderPublicId ?? null)
                  : null;
              const candidateOpenAddTo = preOpenCart?.addToOrderPublicId ?? null;

              // 3. Ordered `orders` lock fence (`orders.id ASC`: `checkoutOrder FOR UPDATE`, `sourceAddOn`/`openAddOn` `FOR SHARE`).
              const ordersFence = await lockRestoreOrdersFenceInTx(tx, {
                ownerUserId: principal.userId,
                checkoutCart: candidateCheckoutCart,
                sourceAddToOrderPublicId: candidateSourceAddTo,
                openAddToOrderPublicId: candidateOpenAddTo,
              });

              let fencedSourceAddOnRootPublicId: string | null = null;
              if (ordersFence.liveSourceRootPublicId && candidateSourceAddTo) {
                const liveSourceTarget = await ordersSvc.addOnTargetInTx(
                  tx,
                  principal.userId,
                  candidateSourceAddTo,
                );
                fencedSourceAddOnRootPublicId =
                  liveSourceTarget && liveSourceTarget.rootPublicId === ordersFence.liveSourceRootPublicId
                    ? liveSourceTarget.rootPublicId
                    : null;
              }

              let fencedOpenAddOnRootPublicId: string | null = null;
              if (ordersFence.liveOpenRootPublicId && candidateOpenAddTo) {
                const liveOpenTarget = await ordersSvc.addOnTargetInTx(
                  tx,
                  principal.userId,
                  candidateOpenAddTo,
                );
                fencedOpenAddOnRootPublicId =
                  liveOpenTarget && liveOpenTarget.rootPublicId === ordersFence.liveOpenRootPublicId
                    ? liveOpenTarget.rootPublicId
                    : null;
              }

              // 4. Verify live checkout order + authoritative invoice status and cancel unpaid attempt transactionally (`tx`)
              //    BEFORE `carts FOR UPDATE`.
              let preVerifiedInvoiceId: string | null = null;
              if (candidateCheckoutCart) {
                if (
                  input.attemptPublicId &&
                  candidateCheckoutCart.paymentAttemptPublicId !== input.attemptPublicId &&
                  !resolvedRetryInvoicePublicId &&
                  !verifiedRetryAttemptForCart
                ) {
                  throw cartNotFound();
                }

                if (!ordersFence.checkoutOrderLive) {
                  throw cartNotFound();
                }

                let lockedInvoiceStatus: string | null = null;
                if (candidateCheckoutCart.status !== "restored" && complianceSvc.getInvoiceForCheckout) {
                  try {
                    const lockedInvoice = await complianceSvc.getInvoiceForCheckout(
                      candidateCheckoutCart.checkoutInvoicePublicId!,
                      {
                        principal,
                        tx,
                        forUpdate: true,
                      },
                    );
                    lockedInvoiceStatus = lockedInvoice.status;
                  } catch (err) {
                    if (err instanceof DomainError && err.code === "NOT_FOUND") {
                      throw cartNotFound();
                    }
                    throw err;
                  }
                }

                if (candidateCheckoutCart.status !== "restored") {
                  if (
                    candidateCheckoutCart.status === "checked_out" &&
                    (candidateCheckoutCart.paymentMode !== "invoice" ||
                      candidateCheckoutCart.checkedOutTotalMinor === 0 ||
                      (candidateCheckoutCart.checkedOutWaivedMinor ?? 0) > 0)
                  ) {
                    throw conflict("CHECKOUT_ALREADY_PAID", "Payment has already been confirmed for this order.");
                  }
                  if (lockedInvoiceStatus === "paid") {
                    throw conflict("CHECKOUT_ALREADY_PAID", "Payment has already been confirmed for this order.");
                  }

                  const resolvedAttemptId =
                    input.attemptPublicId ?? candidateCheckoutCart.paymentAttemptPublicId ?? undefined;
                  let cancelResult: Awaited<ReturnType<typeof paymentsSvc.cancelAttemptIfUnpaid>>;
                  try {
                    cancelResult = await paymentsSvc.cancelAttemptIfUnpaid(
                      principal,
                      {
                        invoicePublicId: candidateCheckoutCart.checkoutInvoicePublicId!,
                        ...(resolvedAttemptId ? { attemptPublicId: resolvedAttemptId } : {}),
                      },
                      tx,
                    );
                  } catch (err) {
                    if (err instanceof DomainError && err.code === "NOT_FOUND") {
                      throw cartNotFound();
                    }
                    throw err;
                  }
                  if (cancelResult.status === "paid") {
                    throw conflict("CHECKOUT_ALREADY_PAID", "Payment has already been confirmed for this order.");
                  }
                  preVerifiedInvoiceId = candidateCheckoutCart.checkoutInvoicePublicId;
                }
              }

              // 5. Lock owned `carts` rows in `carts.id ASC` order when both `sourceCart` and `openCart` already exist.
              if (preCart && preCart.ownerUserId === principal.userId && preOpenCart && preCart.id !== preOpenCart.id) {
                const orderedCartIds = [preCart.id, preOpenCart.id].sort((a, b) => a - b);
                await tx
                  .select({ id: carts.id })
                  .from(carts)
                  .where(and(inArray(carts.id, orderedCartIds), eq(carts.ownerUserId, principal.userId)))
                  .orderBy(asc(carts.id))
                  .for("update");
              }

              // 6. Lock `sourceCart` (`carts FOR UPDATE`).
              const [sourceCart] = input.cartPublicId
                ? await tx.select().from(carts).where(eq(carts.publicId, input.cartPublicId)).for("update").limit(1)
                : resolvedRetryInvoicePublicId
                  ? await tx
                      .select()
                      .from(carts)
                      .where(eq(carts.checkoutInvoicePublicId, resolvedRetryInvoicePublicId))
                      .orderBy(desc(carts.id))
                      .for("update")
                      .limit(1)
                  : await tx
                      .select()
                      .from(carts)
                      .where(eq(carts.paymentAttemptPublicId, input.attemptPublicId!))
                      .for("update")
                      .limit(1);

              if (!sourceCart) throw cartNotFound();
              targetCartPublicIdForAudit = sourceCart.publicId;
              if (sourceCart.ownerUserId !== principal.userId) {
                deniedOtherCustomer = true;
                throw cartNotFound();
              }
              if (
                input.attemptPublicId &&
                sourceCart.paymentAttemptPublicId !== input.attemptPublicId &&
                !resolvedRetryInvoicePublicId &&
                !verifiedRetryAttemptForCart
              ) {
                throw cartNotFound();
              }
              if (
                sourceCart.status !== "open" &&
                sourceCart.checkoutInvoicePublicId &&
                sourceCart.checkoutOrderId === null &&
                !sourceCart.checkoutOrderPublicId
              ) {
                throw cartNotFound();
              }

              // Idempotent repeat: already restored -> return current open cart without duplicating items
              if (sourceCart.status === "restored") {
                if (
                  (preCart?.checkoutOrderId ?? null) !== (sourceCart.checkoutOrderId ?? null) ||
                  (preCart?.checkoutOrderPublicId ?? null) !== (sourceCart.checkoutOrderPublicId ?? null)
                ) {
                  throw RETRY_RESTORE_LOCK_SENTINEL;
                }
                if (!ordersFence.checkoutOrderLive) {
                  throw cartNotFound();
                }
                alreadyRestoredFlag = true;
                return;
              }

              if (sourceCart.status === "open") {
                alreadyRestoredFlag = true;
                return;
              }

              if (!sourceCart.checkoutInvoicePublicId) {
                throw conflict("CART_NOT_RESTORABLE", "This cart cannot be restored.");
              }

              if (
                sourceCart.status === "checked_out" &&
                (sourceCart.paymentMode !== "invoice" ||
                  sourceCart.checkedOutTotalMinor === 0 ||
                  (sourceCart.checkedOutWaivedMinor ?? 0) > 0)
              ) {
                throw conflict("CHECKOUT_ALREADY_PAID", "Payment has already been confirmed for this order.");
              }

              if (
                preVerifiedInvoiceId !== sourceCart.checkoutInvoicePublicId ||
                (preCart?.checkoutOrderId ?? null) !== (sourceCart.checkoutOrderId ?? null) ||
                (preCart?.checkoutOrderPublicId ?? null) !== (sourceCart.checkoutOrderPublicId ?? null) ||
                (preCart?.addToOrderPublicId ?? null) !== (sourceCart.addToOrderPublicId ?? null)
              ) {
                throw RETRY_RESTORE_LOCK_SENTINEL;
              }

              const sourceItems = await tx
                .select()
                .from(cartItems)
                .where(eq(cartItems.cartId, sourceCart.id))
                .orderBy(asc(cartItems.position), asc(cartItems.id));

              const now = deps.clock.now();
              const openCart = await getOrCreateOpenCartInTx(tx, principal.userId, now);
              const existingOpenAddTo = openCart.addToOrderPublicId ?? null;
              if (candidateOpenAddTo !== existingOpenAddTo) {
                throw RETRY_RESTORE_LOCK_SENTINEL;
              }

              const existingOpenItems = await tx
                .select()
                .from(cartItems)
                .where(eq(cartItems.cartId, openCart.id))
                .orderBy(asc(cartItems.position), asc(cartItems.id))
                .for("update");

              let nextPos = existingOpenItems.reduce((m, r) => Math.max(m, r.position + 1), 0);
              let countInOpen = existingOpenItems.length;

              for (const srcItem of sourceItems) {
                const liveEntry = catalogMap.get(srcItem.productPublicId);
                const sameProd = existingOpenItems.find((e) => e.productPublicId === srcItem.productPublicId);
                if (sameProd) continue;

                if (srcItem.packetNumber !== null) {
                  const samePacket = existingOpenItems.find((e) => e.packetNumber === srcItem.packetNumber);
                  if (samePacket) continue;
                }

                if (countInOpen >= MAX_CART_LINES) break;
                countInOpen += 1;

                await tx.insert(cartItems).values({
                  publicId: ulid(now.getTime()),
                  cartId: openCart.id,
                  productPublicId: srcItem.productPublicId,
                  packetNumber: srcItem.packetNumber,
                  quantity: srcItem.packetNumber !== null ? 1 : srcItem.quantity,
                  position: nextPos++,
                  snapshotName: liveEntry?.product.name ?? srcItem.snapshotName,
                  snapshotTier: liveEntry?.product.tier ?? srcItem.snapshotTier,
                  snapshotUnitPriceMinor: liveEntry?.product.priceMinor ?? srcItem.snapshotUnitPriceMinor,
                  snapshotCurrency: liveEntry?.product.currency ?? srcItem.snapshotCurrency,
                  createdAt: now,
                  updatedAt: now,
                });
              }

              const sourceBilling = decryptBilling(sourceCart.billingEnc, sourceCart.publicId);
              const sourceNote = decryptNote(sourceCart.noteEnc, sourceCart.publicId);

              const restoredAddToOrderPublicId: string | null =
                fencedOpenAddOnRootPublicId ?? fencedSourceAddOnRootPublicId ?? null;

              await bumpCartVersionInTx(tx, openCart, now, {
                projectName: openCart.projectName ?? sourceCart.projectName,
                addToOrderPublicId: restoredAddToOrderPublicId,
                noteEnc: openCart.noteEnc ?? encryptNote(sourceNote, openCart.publicId),
                billingEnc: openCart.billingEnc ?? encryptBilling(sourceBilling, openCart.publicId),
                billingCountry: openCart.billingCountry ?? sourceCart.billingCountry,
                billingRegion: openCart.billingRegion ?? sourceCart.billingRegion,
              });

              const [casSource] = await tx
                .update(carts)
                .set({
                  status: "restored",
                  activeOwnerSlot: null,
                  restoredIntoCartPublicId: openCart.publicId,
                  restoredAt: now,
                  version: sourceCart.version + 1,
                  updatedAt: now,
                })
                .where(and(eq(carts.id, sourceCart.id), eq(carts.version, sourceCart.version)));
              if (casSource.affectedRows !== 1) throw staleCartVersion();

              await deps.audit.record(
                {
                  category: "business",
                  eventName: "cart.checkout_restored",
                  action: "transition",
                  outcome: "completed",
                  actor: { userId: principal.userId, role: liveActor.role },
                  resource: { type: "cart", publicId: sourceCart.publicId },
                  attributes: {
                    source_cart_public_id: sourceCart.publicId,
                    restored_into_cart_public_id: openCart.publicId,
                    invoice_public_id: sourceCart.checkoutInvoicePublicId,
                  },
                  safeCounts: { restored_items: sourceItems.length },
                },
                tx,
              );
            });
            break;
          } catch (err) {
            if (err === RETRY_RESTORE_LOCK_SENTINEL) {
              if (sentinelRetries >= 2) {
                throw staleCartVersion();
              }
              sentinelRetries += 1;
              continue;
            }
            if (isMysqlDeadlockError(err) && deadlockRetries < 3) {
              deadlockRetries += 1;
              await new Promise((resolve) => setTimeout(resolve, 10 * deadlockRetries));
              continue;
            }
            throw err;
          }
        }
      } catch (err) {
        if (deniedOtherCustomer) {
          await denyCartAuthz(principal, "NOT_CART_OWNER", { type: "cart", publicId: targetCartPublicIdForAudit });
        }
        throw err;
      }

      const cartView = await hydrateOpenCartForUser(principal);
      return {
        restored: !alreadyRestoredFlag,
        alreadyRestored: alreadyRestoredFlag,
        cart: cartView,
      };
    },

    async adminListOpen(principal, input) {
      await assertStaffCartReadPrecheck(principal);

      const pageLimit = Math.min(Math.max(input.limit ?? 25, 1), MAX_ADMIN_PAGE);
      const cursorId = decodeCartCursor(input.cursor);
      const searchTrimmed = input.search?.trim() ?? "";

      const [featureEnabled, abandonedTtlHours, catalogGroups, bundleRule] = await Promise.all([
        deps.settings.isFeatureEnabled(CART_FEATURE_FLAG.flag),
        readSetting(deps.settings, CART_ABANDONED_TTL_HOURS),
        cartOrdersPort(deps.services).listActiveCatalog(),
        cartOrdersPort(deps.services).getBundleRule(),
      ]);
      const catalogMap = indexCatalog(catalogGroups);

      return deps.db.transaction(
        async (tx) => {
          const predicates = [eq(carts.status, "open"), liveUserPredicate()];
          if (cursorId !== null) {
            predicates.push(lt(carts.id, cursorId));
          }
          if (searchTrimmed.length > 0) {
            const pattern = `%${escapeLike(searchTrimmed)}%`;
            predicates.push(
              or(
                like(carts.publicId, pattern),
                like(carts.projectName, pattern),
                like(users.publicId, pattern),
                like(users.customerRef, pattern),
              )!,
            );
          }

          const rows = await tx
            .select({
              cart: carts,
              customerPublicId: users.publicId,
              customerRef: users.customerRef,
            })
            .from(carts)
            .innerJoin(users, eq(users.id, carts.ownerUserId))
            .where(and(...predicates))
            .orderBy(desc(carts.id))
            .limit(pageLimit + 1);

          const hasMore = rows.length > pageLimit;
          const slice = hasMore ? rows.slice(0, pageLimit) : rows;
          const nextCursor = hasMore ? encodeCartCursor(slice[slice.length - 1]!.cart.id) : null;

          const cartIds = slice.map((r) => r.cart.id);
          const allItemRows = cartIds.length
            ? await tx
                .select()
                .from(cartItems)
                .where(inArray(cartItems.cartId, cartIds))
                .orderBy(asc(cartItems.position), asc(cartItems.id))
            : [];

          const itemsByCartId = new Map<number, CartItemRow[]>();
          for (const itemRow of allItemRows) {
            const list = itemsByCartId.get(itemRow.cartId) ?? [];
            list.push(itemRow);
            itemsByCartId.set(itemRow.cartId, list);
          }

          const summaries: AdminOpenCartSummary[] = [];
          for (const row of slice) {
            const cItems = itemsByCartId.get(row.cart.id) ?? [];
            const storedPromo = row.cart.appliedPromoCodeEnc
              ? decryptPromoCode(row.cart.appliedPromoCodeEnc, row.cart.publicId)
              : null;
            const computed = await computeLiveLinesAndTotals(
              cItems,
              catalogMap,
              bundleRule,
              row.cart.billingCountry,
              row.cart.billingRegion,
              tx,
              {
                ownerUserId: row.cart.ownerUserId,
                actorUserId: row.cart.ownerUserId,
                hasStoredPromo: Boolean(row.cart.appliedPromoCodeEnc),
                storedCode: storedPromo,
                storedLabel: row.cart.appliedPromoLabel ?? null,
              },
            );
            const itemCount = computed.lines.reduce((sum, l) => sum + l.quantity, 0);
            const packetSummary =
              computed.lines.length === 0
                ? "Empty cart"
                : computed.lines
                    .map((l) => (l.packetNumber !== null ? `P${l.packetNumber} ${l.tier ?? ""}`.trim() : `${l.name} ×${l.quantity}`))
                    .join(", ")
                    .slice(0, 160);

            summaries.push({
              cartPublicId: row.cart.publicId,
              customerPublicId: row.customerPublicId,
              customerRef: row.customerRef,
              projectName: row.cart.projectName,
              addToOrderPublicId: row.cart.addToOrderPublicId ?? null,
              itemCount,
              packetSummary,
              currency: computed.totals.currency,
              subtotalMinor: computed.totals.subtotalMinor,
              discountMinor: computed.totals.discountMinor,
              taxMinor: computed.totals.taxMinor,
              totalMinor: computed.totals.totalMinor,
              bundleApplied: computed.totals.bundle?.applied ?? false,
              hasUnavailableItems: computed.hasUnavailableItems,
              lastActivityAt: row.cart.lastActivityAt,
              expiresAt: new Date(row.cart.lastActivityAt.getTime() + abandonedTtlHours * 3_600_000),
              createdAt: row.cart.createdAt,
            });
          }

          return {
            featureEnabled,
            abandonedTtlHours,
            items: summaries,
            nextCursor,
          };
        },
        { isolationLevel: "repeatable read", withConsistentSnapshot: true },
      );
    },

    async adminGetOpen(principal, input): Promise<AdminOpenCartDetail> {
      await assertStaffCartReadPrecheck(principal);

      const [abandonedTtlHours, catalogGroups, bundleRule] = await Promise.all([
        readSetting(deps.settings, CART_ABANDONED_TTL_HOURS),
        cartOrdersPort(deps.services).listActiveCatalog(),
        cartOrdersPort(deps.services).getBundleRule(),
      ]);
      const catalogMap = indexCatalog(catalogGroups);

      return deps.db.transaction(
        async (tx) => {
          const [row] = await tx
            .select({
              cart: carts,
              customerPublicId: users.publicId,
              customerRef: users.customerRef,
            })
            .from(carts)
            .innerJoin(users, eq(users.id, carts.ownerUserId))
            .where(and(eq(carts.publicId, input.cartPublicId), eq(carts.status, "open"), liveUserPredicate()))
            .limit(1);

          if (!row) throw cartNotFound();

          const cItems = await tx
            .select()
            .from(cartItems)
            .where(eq(cartItems.cartId, row.cart.id))
            .orderBy(asc(cartItems.position), asc(cartItems.id));

          const storedPromo = row.cart.appliedPromoCodeEnc
            ? decryptPromoCode(row.cart.appliedPromoCodeEnc, row.cart.publicId)
            : null;
          const computed = await computeLiveLinesAndTotals(
            cItems,
            catalogMap,
            bundleRule,
            row.cart.billingCountry,
            row.cart.billingRegion,
            tx,
            {
              ownerUserId: row.cart.ownerUserId,
              actorUserId: row.cart.ownerUserId,
              hasStoredPromo: Boolean(row.cart.appliedPromoCodeEnc),
              storedCode: storedPromo,
              storedLabel: row.cart.appliedPromoLabel ?? null,
            },
          );
          const itemCount = computed.lines.reduce((sum, l) => sum + l.quantity, 0);
          const packetSummary =
            computed.lines.length === 0
              ? "Empty cart"
              : computed.lines
                  .map((l) => (l.packetNumber !== null ? `P${l.packetNumber} ${l.tier ?? ""}`.trim() : `${l.name} ×${l.quantity}`))
                  .join(", ")
                  .slice(0, 160);

          return {
            cartPublicId: row.cart.publicId,
            customerPublicId: row.customerPublicId,
            customerRef: row.customerRef,
            projectName: row.cart.projectName,
            addToOrderPublicId: row.cart.addToOrderPublicId ?? null,
            itemCount,
            packetSummary,
            currency: computed.totals.currency,
            subtotalMinor: computed.totals.subtotalMinor,
            discountMinor: computed.totals.discountMinor,
            taxMinor: computed.totals.taxMinor,
            totalMinor: computed.totals.totalMinor,
            bundleApplied: computed.totals.bundle?.applied ?? false,
            hasUnavailableItems: computed.hasUnavailableItems,
            lastActivityAt: row.cart.lastActivityAt,
            expiresAt: new Date(row.cart.lastActivityAt.getTime() + abandonedTtlHours * 3_600_000),
            createdAt: row.cart.createdAt,
            items: computed.lines,
            totals: computed.totals,
          };
        },
        { isolationLevel: "repeatable read", withConsistentSnapshot: true },
      );
    },

    adminListUpsellOffers(principal) {
      return upsellService.adminListUpsellOffers(principal);
    },

    adminCreateUpsellOffer(principal, input) {
      return upsellService.adminCreateUpsellOffer(principal, input);
    },

    adminUpdateUpsellOffer(principal, input) {
      return upsellService.adminUpdateUpsellOffer(principal, input);
    },

    adminSetUpsellOfferActive(principal, input) {
      return upsellService.adminSetUpsellOfferActive(principal, input);
    },

    adminSetUpsellFeature(principal, input) {
      return upsellService.adminSetUpsellFeature(principal, input);
    },

    adminSetAllUpsellOffersActive(principal, input) {
      return upsellService.adminSetAllUpsellOffersActive(principal, input);
    },

    adminSeedSuggestedUpsellOffers(principal) {
      return upsellService.adminSeedSuggestedUpsellOffers(principal);
    },

    adminDuplicateUpsellOffer(principal, input) {
      return upsellService.adminDuplicateUpsellOffer(principal, input);
    },

    adminDeleteUpsellOffer(principal, input) {
      return upsellService.adminDeleteUpsellOffer(principal, input);
    },

    ensureDefaultUpsellOffers() {
      return upsellService.seedOnStartup();
    },

    expireAbandonedCarts(options) {
      return executeExpireBatch({ ...(options?.limit !== undefined ? { limit: options.limit } : {}) });
    },

    async onInvoicePaidInTx(input, tx) {
      const invoicePublicId = input.invoicePublicId?.trim() ?? "";
      if (!invoicePublicId) {
        return { transitioned: false, cartPublicId: null };
      }

      const [cartRow] = await tx
        .select()
        .from(carts)
        .where(eq(carts.checkoutInvoicePublicId, invoicePublicId))
        .for("update")
        .limit(1);

      if (!cartRow) {
        return { transitioned: false, cartPublicId: null };
      }

      if (
        input.orderPublicId &&
        cartRow.checkoutOrderPublicId &&
        cartRow.checkoutOrderPublicId !== input.orderPublicId
      ) {
        throw conflict("CART_ORDER_MISMATCH", "Invoice cart record does not match order.");
      }

      if (cartRow.status === "checked_out") {
        return { transitioned: false, cartPublicId: cartRow.publicId };
      }

      if (cartRow.status !== "awaiting_payment") {
        return { transitioned: false, cartPublicId: cartRow.publicId };
      }

      const now = deps.clock.now();
      const effectiveCheckedOutAt = cartRow.checkedOutAt ?? input.paidAt ?? now;

      await tx
        .update(carts)
        .set({
          status: "checked_out",
          checkedOutAt: effectiveCheckedOutAt,
          version: cartRow.version + 1,
          updatedAt: now,
        })
        .where(eq(carts.id, cartRow.id));

      await deps.audit.record(
        {
          category: "business",
          eventName: "cart.checkout_completed",
          action: "transition",
          outcome: "completed",
          actor: { userId: null, role: "system" },
          resource: { type: "cart", publicId: cartRow.publicId },
          attributes: {
            order_public_id: cartRow.checkoutOrderPublicId ?? input.orderPublicId ?? null,
            invoice_public_id: invoicePublicId,
          },
        },
        tx,
      );

      return { transitioned: true, cartPublicId: cartRow.publicId };
    },
  };
}
