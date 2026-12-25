/**
 * Payments module — Drizzle MySQL tables (Increment 04, Package K).
 * Owner: compliance maintainer.
 *
 * Additive tables only:
 *  - `payment_attempts`: Hosted Stripe Checkout Session / Square Payment Link lifecycle (`created -> redirected -> paid | failed | expired | cancelled`) with compare-and-set `version` and encrypted redirect capability URL.
 *  - `payment_webhook_events`: Deduplicated, signature-verified provider webhook receipts (`provider, external_event_id`) with SHA-256 payload digest for replay vs tamper detection.
 */
import {
  boolean,
  char,
  foreignKey,
  index,
  int,
  mysqlEnum,
  mysqlTable,
  text,
  uniqueIndex,
  varchar,
} from "drizzle-orm/mysql-core";
import { sql } from "drizzle-orm";
import {
  amountMinorColumn,
  createdAtColumn,
  currencyColumn,
  idColumn,
  publicIdColumn,
  refColumn,
  updatedAtColumn,
  utcDateTime,
  versionColumn,
} from "../../db/columns.js";
import { users } from "../identity/schema.js";

export const PAYMENT_PROVIDER_CHOICES = ["none", "stripe", "square"] as const;
export type PaymentProviderChoice = (typeof PAYMENT_PROVIDER_CHOICES)[number];

export const ACTIVE_PAYMENT_PROVIDERS = ["stripe", "square"] as const;
export type ActivePaymentProvider = (typeof ACTIVE_PAYMENT_PROVIDERS)[number];

export const PAYMENT_ENVIRONMENT_MODES = ["test", "live"] as const;
export type PaymentEnvironmentMode = (typeof PAYMENT_ENVIRONMENT_MODES)[number];

export const PAYMENT_ATTEMPT_STATUSES = [
  "created",
  "redirected",
  "paid",
  "failed",
  "expired",
  "cancelled",
] as const;
export type PaymentAttemptStatus = (typeof PAYMENT_ATTEMPT_STATUSES)[number];

export const PAYMENT_WEBHOOK_STATUSES = [
  "processed",
  "ignored",
  "retry_pending",
  "verification_mismatch",
  "awaiting_settlement",
  "attention_required",
] as const;
export type PaymentWebhookStatus = (typeof PAYMENT_WEBHOOK_STATUSES)[number];

export const PAYMENT_WEBHOOK_ENV_HINTS = ["test", "live", "unknown"] as const;
export type PaymentWebhookEnvHint = (typeof PAYMENT_WEBHOOK_ENV_HINTS)[number];

export const PAYMENT_REFUND_STATUSES = [
  "pending",
  "succeeded",
  "failed",
  "unknown",
] as const;
export type PaymentRefundStatus = (typeof PAYMENT_REFUND_STATUSES)[number];

export const PAYMENT_BOOKING_SOURCES = ["webhook", "provider_lookup"] as const;
export type PaymentBookingSource = (typeof PAYMENT_BOOKING_SOURCES)[number];

export const paymentAttempts = mysqlTable(
  "payment_attempts",
  {
    id: idColumn(),
    publicId: publicIdColumn(),
    /** Logical reference to `compliance_invoices.id` (no cross-module FK; verified via `services.compliance`). */
    invoiceId: refColumn("invoice_id").notNull(),
    invoicePublicId: char("invoice_public_id", { length: 26 }).notNull(),
    orderPublicId: char("order_public_id", { length: 26 }).notNull(),
    cartPublicId: char("cart_public_id", { length: 26 }),
    customerUserId: refColumn("customer_user_id").notNull(),
    provider: mysqlEnum("provider", ACTIVE_PAYMENT_PROVIDERS).notNull(),
    environment: mysqlEnum("environment", PAYMENT_ENVIRONMENT_MODES).notNull(),
    status: mysqlEnum("status", PAYMENT_ATTEMPT_STATUSES).notNull().default("created"),
    amountMinor: amountMinorColumn("amount_minor").notNull(),
    currency: currencyColumn("currency").notNull(),
    idempotencyKey: varchar("idempotency_key", { length: 128 }).notNull(),
    successPath: varchar("success_path", { length: 200 }).notNull(),
    cancelPath: varchar("cancel_path", { length: 200 }).notNull(),
    /** Stripe Checkout Session ID (`cs_...`) or Square Payment Link ID. */
    providerRef: varchar("provider_ref", { length: 128 }),
    /** Secondary provider correlation ref (Square `order_id` or Stripe `payment_intent` id). */
    providerOrderRef: varchar("provider_order_ref", { length: 128 }),
    /** Confirmed provider payment/charge id populated once `fetchPayment` verifies payment. */
    providerPaymentRef: varchar("provider_payment_ref", { length: 128 }),
    /** Increment 06 D15: card/network brand reported by provider (never full card number). */
    paymentMethodBrand: varchar("payment_method_brand", { length: 32 }),
    /** Increment 06 D15: last 4 digits reported by provider (never full card number). */
    paymentMethodLast4: varchar("payment_method_last4", { length: 4 }),
    /** AES-256-GCM encrypted hosted checkout URL (`payment_attempts.redirect_url:<publicId>`). */
    redirectUrlEnc: text("redirect_url_enc"),
    /** External event ID of the verified signed webhook when Stripe/Square delivered a webhook for this attempt. */
    verifiedWebhookEventId: varchar("verified_webhook_event_id", { length: 128 }),
    /** Increment 08 D5: authoritative channel that first booked the payment (`webhook` | `provider_lookup`). */
    bookingSource: mysqlEnum("booking_source", PAYMENT_BOOKING_SOURCES),
    /** Resulting `compliance_invoice_payments.public_id` once booked. */
    compliancePaymentPublicId: char("compliance_payment_public_id", { length: 26 }),
    /** Non-secret operator note (e.g. `awaiting_async_settlement` or lookup diagnostic reason). */
    reconciliationNote: varchar("reconciliation_note", { length: 120 }),
    failureReasonCode: varchar("failure_reason_code", { length: 64 }),
    redirectedAt: utcDateTime("redirected_at"),
    expiresAt: utcDateTime("expires_at"),
    paidAt: utcDateTime("paid_at"),
    cancelledAt: utcDateTime("cancelled_at"),
    /** Increment 09 D2.5: set when an open attempt is cancelled because its order moved to trash. */
    trashCancelledAt: utcDateTime("trash_cancelled_at"),
    /** Increment 09 D2.5: set once the outbox job has expired/deleted the upstream provider checkout. */
    providerCancelledAt: utcDateTime("provider_cancelled_at"),
    lastReconciledAt: utcDateTime("last_reconciled_at"),
    /** Increment 08 D5: per-attempt customer confirmation lookup cool-down timestamp. */
    lastCustomerLookupAt: utcDateTime("last_customer_lookup_at"),
    /** Increment 08 D5: set once a lookup-booked attempt without a verified webhook has raised the missing-webhook ops alert. */
    missingWebhookAlertedAt: utcDateTime("missing_webhook_alerted_at"),
    version: versionColumn(),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    foreignKey({
      name: "pmt_att_cust_user_fk",
      columns: [t.customerUserId],
      foreignColumns: [users.id],
    }),
    uniqueIndex("pmt_att_inv_idem_uq").on(t.invoiceId, t.idempotencyKey),
    uniqueIndex("pmt_att_prov_ref_uq").on(t.provider, t.providerRef),
    index("pmt_att_inv_pub_idx").on(t.invoicePublicId, t.id),
    index("pmt_att_ord_pub_idx").on(t.orderPublicId, t.id),
    index("pmt_att_cust_idx").on(t.customerUserId, t.id),
    index("pmt_att_st_exp_idx").on(t.status, t.expiresAt),
    index("pmt_att_prov_ord_idx").on(t.provider, t.providerOrderRef),
    index("pmt_att_bk_wh_idx").on(t.provider, t.environment, t.bookingSource, t.paidAt),
  ],
);

export const paymentWebhookEvents = mysqlTable(
  "payment_webhook_events",
  {
    id: idColumn(),
    publicId: publicIdColumn(),
    provider: mysqlEnum("provider", ACTIVE_PAYMENT_PROVIDERS).notNull(),
    environment: mysqlEnum("environment", PAYMENT_ENVIRONMENT_MODES).notNull(),
    externalEventId: varchar("external_event_id", { length: 128 }).notNull(),
    eventType: varchar("event_type", { length: 96 }).notNull(),
    payloadSha256: char("payload_sha256", { length: 64 }).notNull(),
    attemptId: refColumn("attempt_id"),
    attemptPublicId: char("attempt_public_id", { length: 26 }),
    refundId: refColumn("refund_id"),
    refundPublicId: char("refund_public_id", { length: 26 }),
    providerRef: varchar("provider_ref", { length: 128 }),
    providerOrderRef: varchar("provider_order_ref", { length: 128 }),
    providerPaymentRef: varchar("provider_payment_ref", { length: 128 }),
    providerRefundRef: varchar("provider_refund_ref", { length: 128 }),
    status: mysqlEnum("status", PAYMENT_WEBHOOK_STATUSES).notNull(),
    reasonCode: varchar("reason_code", { length: 64 }),
    /** Safe server-owned error code when post-verify `fetchPayment` / `lookupRefund` fails or requires attention. */
    lastErrorCode: varchar("last_error_code", { length: 64 }),
    /** Bounded verification/reconciliation attempt counter (default 1). */
    attemptCount: int("attempt_count", { unsigned: true }).notNull().default(1),
    occurredAt: utcDateTime("occurred_at").notNull(),
    receivedAt: utcDateTime("received_at").notNull(),
    processedAt: utcDateTime("processed_at"),
  },
  (t) => [
    foreignKey({
      name: "pmt_wh_att_fk",
      columns: [t.attemptId],
      foreignColumns: [paymentAttempts.id],
    }),
    uniqueIndex("pmt_wh_prov_ext_uq").on(t.provider, t.externalEventId),
    index("pmt_wh_st_rec_idx").on(t.status, t.receivedAt),
    index("pmt_wh_att_idx").on(t.attemptId),
    index("pmt_wh_rfd_idx").on(t.refundId),
  ],
);

export const paymentRefunds = mysqlTable(
  "payment_refunds",
  {
    id: idColumn(),
    publicId: publicIdColumn(),
    /** Logical reference to `orders.id` (verified via `services.orders`). */
    orderId: refColumn("order_id").notNull(),
    orderPublicId: char("order_public_id", { length: 26 }).notNull(),
    /** Logical reference to `compliance_invoices.id`. */
    invoiceId: refColumn("invoice_id").notNull(),
    invoicePublicId: char("invoice_public_id", { length: 26 }).notNull(),
    /** Logical reference to `compliance_invoice_payments.id` (locked FOR UPDATE during refundable calculation). */
    compliancePaymentId: refColumn("compliance_payment_id").notNull(),
    compliancePaymentPublicId: char("compliance_payment_public_id", { length: 26 }).notNull(),
    /** Optional FK to `payment_attempts.id` when payment originated from a hosted portal attempt. */
    attemptId: refColumn("attempt_id"),
    provider: mysqlEnum("provider", ACTIVE_PAYMENT_PROVIDERS).notNull(),
    environment: mysqlEnum("environment", PAYMENT_ENVIRONMENT_MODES).notNull(),
    /** Captured provider payment reference (`pi_...`/`ch_...` for Stripe, `payment_id` for Square). */
    providerPaymentRef: varchar("provider_payment_ref", { length: 128 }).notNull(),
    /** Provider refund object identifier (`re_...` for Stripe, `refund.id` for Square) once known. */
    providerRefundRef: varchar("provider_refund_ref", { length: 128 }),
    status: mysqlEnum("status", PAYMENT_REFUND_STATUSES).notNull().default("pending"),
    amountMinor: amountMinorColumn("amount_minor").notNull(),
    currency: currencyColumn("currency").notNull(),
    reasonCode: varchar("reason_code", { length: 64 }).notNull(),
    /** AES-256-GCM encrypted operator refund reason (`payment_refunds.reason:<publicId>`). */
    reasonEnc: text("reason_enc").notNull(),
    sendCustomerNotice: boolean("send_customer_notice").notNull().default(false),
    customerNoticeSentAt: utcDateTime("customer_notice_sent_at"),
    /** Resulting `compliance_invoice_refunds.public_id` once booked into the invoice ledger on `succeeded`. */
    complianceRefundPublicId: char("compliance_refund_public_id", { length: 26 }),
    /** Caller UI idempotency key preventing duplicate refund intents on retries. */
    idempotencyKey: varchar("idempotency_key", { length: 128 }).notNull(),
    /** Deterministic provider idempotency key derived from `publicId` (`rp-refund-<publicId>`). */
    providerIdempotencyKey: varchar("provider_idempotency_key", { length: 64 }).notNull(),
    failureReasonCode: varchar("failure_reason_code", { length: 64 }),
    requestedByUserId: refColumn("requested_by_user_id").notNull(),
    verifiedWebhookEventId: varchar("verified_webhook_event_id", { length: 128 }),
    reconcileJobId: varchar("reconcile_job_id", { length: 64 }),
    settledAt: utcDateTime("settled_at"),
    lastReconciledAt: utcDateTime("last_reconciled_at"),
    version: versionColumn(),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    foreignKey({
      name: "pmt_rfd_att_fk",
      columns: [t.attemptId],
      foreignColumns: [paymentAttempts.id],
    }),
    foreignKey({
      name: "pmt_rfd_req_user_fk",
      columns: [t.requestedByUserId],
      foreignColumns: [users.id],
    }),
    uniqueIndex("pmt_rfd_pmt_idem_uq").on(t.compliancePaymentId, t.idempotencyKey),
    uniqueIndex("pmt_rfd_prov_idem_uq").on(t.providerIdempotencyKey),
    uniqueIndex("pmt_rfd_prov_ref_uq").on(t.provider, t.providerRefundRef),
    index("pmt_rfd_ord_pub_idx").on(t.orderPublicId, t.id),
    index("pmt_rfd_inv_id_idx").on(t.invoiceId, t.id),
    index("pmt_rfd_cmp_pmt_idx").on(t.compliancePaymentId, t.status),
    index("pmt_rfd_st_upd_idx").on(t.status, t.updatedAt),
    index("pmt_rfd_prov_pmt_idx").on(t.provider, t.providerPaymentRef),
  ],
);

export const paymentWebhookRejections = mysqlTable(
  "payment_webhook_rejections",
  {
    id: idColumn(),
    publicId: publicIdColumn(),
    provider: mysqlEnum("provider", ACTIVE_PAYMENT_PROVIDERS).notNull(),
    environmentHint: mysqlEnum("environment_hint", PAYMENT_WEBHOOK_ENV_HINTS).notNull().default("unknown"),
    /** Safe server-owned reason code (`^[A-Z][A-Z0-9_]{0,63}$`); never raw payload, headers, IP, or secrets. */
    reasonCode: varchar("reason_code", { length: 64 }).notNull(),
    httpStatus: int("http_status", { unsigned: true }).notNull(),
    /** Optional observed timestamp skew in seconds when `STRIPE_TIMESTAMP_OUT_OF_RANGE` / `SQUARE_TIMESTAMP_OUT_OF_RANGE`. */
    skewSeconds: int("skew_seconds"),
    receivedAt: utcDateTime("received_at")
      .notNull()
      .default(sql`CURRENT_TIMESTAMP(3)`),
  },
  (t) => [
    index("pmt_wh_rej_rec_idx").on(t.receivedAt, t.id),
    index("pmt_wh_rej_prov_rec_idx").on(t.provider, t.receivedAt, t.id),
  ],
);

export type PaymentAttemptRow = typeof paymentAttempts.$inferSelect;
export type PaymentWebhookEventRow = typeof paymentWebhookEvents.$inferSelect;
export type PaymentRefundRow = typeof paymentRefunds.$inferSelect;
export type PaymentWebhookRejectionRow = typeof paymentWebhookRejections.$inferSelect;
