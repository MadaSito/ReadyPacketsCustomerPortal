# Compliance module — Policies, Intake & Billing Evidence API (v1)

Owner: compliance maintainer (`server/modules/compliance/**`, `client/src/features/compliance/routes.tsx`, `client/src/features/compliance/shared.tsx`).
UI split: files maintainer owns `client/src/features/compliance/customer/**`; orders maintainer owns `client/src/features/compliance/admin/**`.
Import types from `server/modules/compliance/index.ts`; reach the instance at call time via `deps.services.compliance`.

## 1. Cross-module service interface (`ComplianceModule`)

All public identifiers exposed across module/API boundaries are 26-char ULIDs (`publicId`). Money is integer minor units + 3-char uppercase ISO 4217 `currency`.

```ts
export type PolicyAudience = "all" | "customer" | "staff";
export type PolicyContentFormat = "plain_text" | "safe_markdown";
export type PolicyAcceptanceMethod = "portal_checkbox" | "registration" | "typed_signature" | "imported_historical";

export interface PublishedPolicyView {
  documentPublicId: string;
  slug: string;
  title: string;
  audience: PolicyAudience;
  requiresAcceptance: boolean;
  requiresTypedSignature: boolean;
  versionPublicId: string;
  versionNumber: number;
  versionLabel: string;
  contentFormat: PolicyContentFormat;
  bodyText: string;
  contentHash: string; // SHA-256 hex of NFC + LF-normalized bodyText
  changeSummary: string | null;
  effectiveAt: Date;
  publishedAt: Date | null;
}

export type InvoiceStatus = "draft" | "issued" | "paid" | "void";
export type PaymentMethod =
  | "bank_transfer"
  | "wire"
  | "ach"
  | "check"
  | "card_manual"
  | "waiver"
  | "provider_online"
  | "imported_historical"
  | "other";

export interface RecordProviderPaymentInput {
  provider: string;
  providerEventId: string;
  providerPaymentId?: string;
  providerReference?: string;
  invoicePublicId?: string;
  orderPublicId?: string;
  kind?: "succeeded" | "failed" | "refunded" | "payment" | "refund";
  amountMinor: number;
  currency: string;
  reasonCode?: string;
  reason?: string;
  occurredAt?: Date;
  receivedAt?: Date;
  refundedAt?: Date;
  tx?: Tx;
}

export interface RecordProviderPaymentResult {
  applied: boolean;
  duplicate: boolean;
  reasonCode?: string;
  recordPublicId?: string;
  invoicePublicId?: string;
  invoiceStatus?: InvoiceStatus;
}

export interface ComplianceModule extends ModuleLifecycle {
  /**
   * Returns published, effective, required policy versions that `userId` has NOT yet accepted on this installation.
   * Empty array means all required policies are accepted.
   */
  requiredAcceptancesFor(userId: number, opts?: { audience?: "customer" | "staff" | "admin"; tx?: DbOrTx }): Promise<PublishedPolicyView[]>;

  /**
   * Convenience gate for order creation: throws DomainError("CONFLICT", "POLICY_ACCEPTANCE_REQUIRED", ...)
   * with `{ pendingCount, slugs }` if `requiredAcceptancesFor(userId)` is non-empty.
   */
  assertRequiredPoliciesAccepted(userId: number, opts?: { audience?: "customer" | "staff" | "admin"; tx?: DbOrTx }): Promise<void>;

  /**
   * Records policy acceptances captured during account registration (inside identity's registration tx if needed).
   * Verifies each version is currently published, effective, audience-eligible, and matches `contentHash`.
   */
  recordRegistrationAcceptances(
    input: {
      userId: number;
      actorRole?: "customer" | "staff" | "admin";
      items: readonly { versionPublicId: string; contentHash: string; signerName?: string }[];
    },
    opts?: { tx?: Tx },
  ): Promise<{ recorded: number }>;

  /**
   * Disabled-scaffold hook for integrations maintainer (verified Stripe webhook receipt).
   * Per integrator security decision, `PROVIDER_LEDGER_BOOKING_ENABLED === false` (compile-time constant):
   * signed provider events are durably deduplicated in `compliance_provider_events` and audited
   * (`invoice.provider_event.scaffold_recorded`, outcome `refused`, reason `PROVIDER_LEDGER_DISABLED_IN_RELEASE`),
   * then acknowledged with `applied: false` and ZERO effect on invoices, payments, or refunds.
   */
  recordProviderPayment(input: RecordProviderPaymentInput): Promise<RecordProviderPaymentResult>;

  /**
   * Read-only snapshot hook for portable ops maintainer.
   * Enumerates safe, non-executable historical evidence for authorized `orderIds` (order publicIds), cursor-paginated by `after`.
   */
  portableEvidence(
    tx: DbOrTx,
    orderIds: readonly string[],
    after: string | null,
    limit: number,
    opts?: { customerPublicIds?: readonly string[] },
  ): Promise<PortableComplianceEvidenceBatch>;

  /**
   * Import hook for portable ops maintainer.
   * Stores historical policy versions/acceptances, intake definitions/submissions, and invoices/payments/refunds with `origin = "import"`
   * and explicit `(importId, sourceInstallationId, sourcePublicId)` provenance. Never fabricates local active consent.
   */
  importPortableEvidence(input: ImportComplianceEvidenceInput, tx: Tx): Promise<ImportComplianceEvidenceResult>;

  /* ---- Increment 04 ports (Cart, Payments, Referrals, Public API v1) ---- */

  /**
   * Server-side tax quote helper for `cart` (recovery ops maintainer).
   * Reads `compliance.invoices.default_tax_rate_bps` (integer 0..5000 bps, default 0) inside `tx` and computes
   * half-up integer minor units on `Math.max(0, subtotalAfterDiscountMinor)`.
   */
  quoteTaxMinor(
    input: {
      subtotalAfterDiscountMinor: number;
      currency: string;
      billingCountry?: string | null;
      billingRegion?: string | null;
    },
    tx?: DbOrTx,
  ): Promise<{ taxRateBps: number; taxMinor: number }>;

  /**
   * Atomic customer-checkout invoice port for `cart` (recovery ops maintainer).
   * Runs inside `cart`'s transaction (`tx`): verifies `principal` owns `orderPublicId`, computes integer line/tax/total
   * math, allocates the sequential invoice number, inserts an `issued` invoice + lines, records durable `invoice.created`
   * and `invoice.issued` events in `tx`, and returns the issued invoice summary ready for `payments.startCheckout`.
   */
  issueCheckoutInvoiceInTx(
    input: {
      principal: SessionPrincipal;
      orderId?: number;
      orderPublicId: string;
      currency: string;
      lines: readonly {
        description: string;
        quantity: number;
        unitAmountMinor: number;
        productKey?: string;
        tierKey?: string;
      }[];
      discountMinor: number;
      taxMinor?: number;
      dueAt?: Date;
      memo?: string;
    },
    tx: Tx,
  ): Promise<{
    invoiceId: number;
    invoicePublicId: string;
    invoiceNumber: string;
    orderId: number;
    orderPublicId: string;
    currency: string;
    subtotalMinor: number;
    discountMinor: number;
    taxMinor: number;
    totalMinor: number;
    issuedAt: Date;
  }>;

  /**
   * Checkout policy-acceptance hook for `cart` (recovery ops maintainer).
   * Records `portal_checkbox` or `typed_signature` acceptances bound to `orderId`/`orderPublicId` inside `tx`.
   */
  recordCheckoutAcceptances(
    input: {
      principal: SessionPrincipal;
      orderId?: number;
      orderPublicId?: string;
      items: readonly { versionPublicId: string; contentHash: string; signerName?: string }[];
    },
    tx: Tx,
  ): Promise<{ recorded: number }>;

  /**
   * Verified online payment booking hook for `payments` (Package K, Decision 12).
   * Called ONLY after BOTH a verified signed webhook AND a matching provider `fetchPayment` check succeed.
   * Idempotent on `idempotencyKey`; records `compliance_invoice_payments` (`method: "provider_online"`), transitions
   * `compliance_invoices.status` to `"paid"` when netPaid >= totalMinor, emits `invoice.payment.recorded` (firing
   * `invoice.paid` in `TRIGGER_CATALOGUE` for automations & outbound webhooks), and invokes `onInvoicePaid` listeners in `tx`.
   */
  bookVerifiedProviderPayment(
    input: {
      invoicePublicId: string;
      provider: "stripe" | "square";
      environment: "test" | "live";
      attemptPublicId: string;
      providerPaymentRef: string;
      amountMinor: number;
      currency: string;
      paidAt: Date;
      idempotencyKey: string;
    },
    tx: Tx,
  ): Promise<{
    paymentPublicId: string;
    invoiceId: number;
    invoicePublicId: string;
    invoiceNumber: string | null;
    invoiceStatus: InvoiceStatus;
    balanceDueMinor: number;
    duplicate: boolean;
  }>;

  /**
   * In-transaction listener registration for `referrals` (SIEM maintainer, Package G).
   * Invoked inside `tx` whenever an invoice transitions from unpaid (`status !== "paid"`) to `"paid"` (both manual
   * staff payment and verified Stripe/Square online payment).
   */
  onInvoicePaid(
    listener: (
      event: {
        invoiceId: number;
        invoicePublicId: string;
        invoiceNumber: string | null;
        orderId: number;
        orderPublicId: string;
        orderReference: string;
        ownerUserId: number;
        totalMinor: number;
        netPaidMinor: number;
        currency: string;
        paymentPublicId: string;
        method: PaymentMethod;
        provider: "stripe" | "square" | null;
        paidAt: Date;
      },
      tx: Tx,
    ) => Promise<void>,
  ): void;
}
```

In `compliance.init()`, the module also registers the `invoices` resource provider on `deps.services.publicApi?.registerProvider("invoices", ...)` (`server/modules/publicApi/ports.ts`).

## 2. Dependencies on other modules (`deps.services.*`, accessed at call time only)

- `services.identity`: `getUser(userId)`, `sessions.assertCurrent(principal, tx)`, `sessions.getState(sessionId, { tx })`
- `services.orders`:
  - `assertCanReadOrder(principal, orderPublicId, { tx })`
  - `assertCanWriteOrder(principal, orderPublicId, { kind: "intake" | "invoice", tx, forUpdate: true })`
  - `listAccessibleOrderIds(principal, { limit, tx })`
  - `getOrderRefById(orderId, tx)`
  - `portableOrders(dbOrTx, { limit: 1, orderIds: [orderId] })` (for `tx`-safe `catalog_item` + `workflow` intake scope matching)
- `services.engagement` (optional/guarded): `notify(..., tx)` on invoice issued/paid or intake returned for changes.

## 3. Capabilities (`shared/capabilities.ts`)

| Capability | Granted to | Step-up required | Purpose |
| --- | --- | --- | --- |
| `policies.manage` | `admin` | Yes | Author drafts, publish immutable policy versions, configure required flags, view acceptance reports |
| `intake.manage` | `admin` | No | Create/edit draft questionnaires, publish immutable questionnaire versions |
| `intake.review` | `staff`, `admin` | No | Review customer intake submissions (`accepted` / `returned_for_changes`) subject to order write-lock |
| `invoices.read_all` | `staff`, `admin` | No | List/read all order invoices and payment/refund evidence |
| `invoices.record_payment` | `staff`, `admin` | Yes | Capability token retained for RBAC compatibility; manual payment & refund routes enforce `invoices.manage` + step-up |
| `invoices.manage` | `staff`, `admin` | Yes | Create/edit draft invoices, issue invoices, void unpaid/fully-refunded invoices, record manual payments & refunds |

## 4. tRPC procedures (`trpc.compliance.*`)

| Procedure | Guard | Summary |
| --- | --- | --- |
| `policies.listPublished` | `publicProcedure` | Active effective published policy documents excluding `staff`-only audience (`{ slug? }` filter; used by `/register` and `/legal`) |
| `policies.myStatus` | `protectedProcedure` | `{ published, pendingRequired, acceptances }` filtered to caller's role audience |
| `policies.accept` | `protectedProcedure` | `{ versionPublicId, contentHash, method?, signerName?, orderPublicId? }` — serialized `FOR SHARE` check of audience, `effectiveAt <= now`, current effective version, and `contentHash`; server derives `method` from `requiresTypedSignature` |
| `policies.admin.listDocuments` | `policies.manage` | All policy documents (`PolicyDocumentAdminSummary[]`) |
| `policies.admin.getDocument` | `policies.manage` | `{ document, versions }` for `{ documentPublicId }` |
| `policies.admin.createDocument` | `policies.manage` (step-up) | `{ slug, title, audience, requiresAcceptance, requiresTypedSignature, versionLabel, contentFormat, bodyText, changeSummary?, effectiveAt? }` -> `{ documentPublicId, draftVersionPublicId, contentHash }` |
| `policies.admin.updateDocument` | `policies.manage` (step-up) | `{ documentPublicId, expectedVersion, title, audience, requiresAcceptance, requiresTypedSignature, active }` -> `{ documentPublicId, version }` |
| `policies.admin.createDraftVersion` | `policies.manage` (step-up) | `{ documentPublicId, versionLabel, contentFormat, bodyText, changeSummary?, effectiveAt? }` -> `{ versionPublicId, versionNumber, contentHash }` |
| `policies.admin.updateDraftVersion` | `policies.manage` (step-up) | `{ versionPublicId, versionLabel, contentFormat, bodyText, changeSummary?, effectiveAt }` -> `{ versionPublicId, contentHash }`; refuses published versions (`POLICY_VERSION_IMMUTABLE`) |
| `policies.admin.deleteDraftVersion` | `policies.manage` (step-up) | `{ versionPublicId }` -> `{ deleted: true }`; durable audit recorded before delete; refuses published versions |
| `policies.admin.publishVersion` | `policies.manage` (step-up) | `{ versionPublicId, effectiveAt? }` -> `{ versionPublicId, contentHash, publishedAt, effectiveAt }` |
| `policies.admin.listAcceptances` | `policies.manage` | `{ documentPublicId?, versionPublicId?, userPublicId?, cursor?, limit? }` -> `{ items, nextCursor }` |
| `intake.listForOrder` | `protectedProcedure` | `{ orderPublicId, orderReference, lockState, items }` for `{ orderPublicId }` (`default`, `catalog_item`, and `workflow` scope; greatest-per-group latest review note SQL join; all submission answers are AES-256-GCM encrypted at rest and field `sensitive: boolean` marks UI display sensitivity) |
| `intake.getSubmission` | `protectedProcedure` | `{ item, revisions, nextCursor }` for `{ orderPublicId, questionnairePublicId, cursor?, limit? }` |
| `intake.saveDraft` | `protectedProcedure` | `{ orderPublicId, questionnairePublicId, answers }` -> `{ submissionPublicId, status, revisionNumber }` |
| `intake.submit` | `protectedProcedure` | `{ orderPublicId, questionnairePublicId, answers }` -> `{ submissionPublicId, status, revisionNumber }` |
| `intake.review` | `staffProcedure` + `intake.review` | `{ submissionPublicId, decision: "accepted" \| "returned_for_changes", reviewNote? }` -> `{ submissionPublicId, status, revisionNumber }` |
| `intake.admin.listQuestionnaires` | `intake.manage` | `QuestionnaireAdminSummary[]` (`scopeKind: "default" \| "catalog_item" \| "workflow"`, `scopeRef`) |
| `intake.admin.getQuestionnaire` | `intake.manage` | `{ questionnaire, versions }` for `{ questionnairePublicId }` |
| `intake.admin.createQuestionnaire` | `intake.manage` | `{ slug, title, description?, scopeKind, scopeRef?, fields }` -> `{ questionnairePublicId, draftVersionPublicId, schemaHash }` |
| `intake.admin.updateQuestionnaire` | `intake.manage` | `{ questionnairePublicId, expectedVersion, title, description?, scopeKind, scopeRef?, active }` -> `{ questionnairePublicId, version }` |
| `intake.admin.saveDraftVersion` | `intake.manage` | `{ questionnairePublicId, versionPublicId?, fields }` -> `{ versionPublicId, versionNumber, schemaHash }`; published versions are immutable |
| `intake.admin.publishVersion` | `intake.manage` | `{ versionPublicId }` -> `{ versionPublicId, schemaHash, publishedAt }` |
| `invoices.listMine` | `protectedProcedure` | `{ status?, cursor?, limit? }` -> `{ items, nextCursor }` (customer-visible `issued`/`paid`/`void` only) |
| `invoices.listForOrder` | `protectedProcedure` | `{ orderPublicId }` -> `{ orderPublicId, orderReference, lockState, onlinePaymentConfigured, items }` (hides `draft` from customers) |
| `invoices.get` | `protectedProcedure` | `{ invoicePublicId }` -> `InvoiceDetailView` (`onlinePaymentConfigured: false`, `onlinePaymentMessage: "Online payment is not configured"`) |
| `invoices.admin.list` | `staffProcedure` (`invoices.read_all`) | `{ status?, orderPublicId?, cursor?, limit? }` -> `{ items, nextCursor }` |
| `invoices.admin.createDraft` | `staffProcedure` + `invoices.manage` (step-up) | `{ orderPublicId, currency, lines, discountMinor, taxMinor, dueAt?, memo? }` -> `{ invoicePublicId, totalMinor, currency }` |
| `invoices.admin.updateDraft` | `staffProcedure` + `invoices.manage` (step-up) | `{ invoicePublicId, expectedVersion, currency, lines, discountMinor, taxMinor, dueAt?, memo? }` -> `{ invoicePublicId, version, totalMinor }` |
| `invoices.admin.issue` | `staffProcedure` + `invoices.manage` (step-up) | `{ invoicePublicId, dueAt? }` -> `{ invoicePublicId, invoiceNumber, status, issuedAt }` |
| `invoices.admin.void` | `staffProcedure` + `invoices.manage` (step-up) | `{ invoicePublicId, reason }` -> `{ invoicePublicId, status: "void", voidedAt }` |
| `invoices.admin.recordManualPayment` | `staffProcedure` + `invoices.manage` (step-up) | `{ invoicePublicId, method, amountMinor, currency, reference, notes?, receivedAt?, idempotencyKey }` -> `{ paymentPublicId, invoiceStatus, balanceDueMinor, duplicate }` |
| `invoices.admin.recordRefund` | `staffProcedure` + `payments.refund` (admin + step-up) | `{ invoicePublicId, paymentPublicId, amountMinor, currency, reasonCode, reference, notes?, refundedAt?, confirmationPhrase: "REFUND ORDER", idempotencyKey }` -> `{ refundPublicId, invoiceStatus, balanceDueMinor, duplicate }` (manual payments only; `provider_online` payments refused with `CONFLICT:PROVIDER_PAYMENT_USE_ORDER_REFUNDS`; serializes against `compliance_invoice_payments` `FOR UPDATE`) |

## 5. Raw HTTP routes (`/api/compliance/...`)

| Route | Guard | Purpose |
| --- | --- | --- |
| `GET /api/compliance/invoices/:invoicePublicId/pdf` | `requireFullSession` + order read scope | Generates clean dependency-free PDF-1.4 invoice document, audits `invoice.downloaded` inside `tx`, and streams via `sendPrivateDownload` (`Content-Disposition: attachment`, `nosniff`, `no-store`) |

## 6. Audit events (all `snake_case` attributes)

- Category `admin` / `business` (in-tx on completion):
  - `policy.document.created`, `policy.document.updated`, `policy.version.draft_saved`, `policy.version.draft_deleted`, `policy.version.published` (`admin`)
  - `policy.acceptance_log.exported` (`admin`, attributes: `row_count`, `truncated`, `max_rows`, `scan_capped`, `filters`)
  - `policy.accepted` (`business`, attributes: `document_public_id`, `version_public_id`, `content_hash`, `method`, `has_order_binding`)
  - `intake.questionnaire.created`, `intake.questionnaire.updated`, `intake.version.draft_saved`, `intake.version.published` (`admin`)
  - `intake.submission.draft_saved`, `intake.submission.submitted`, `intake.submission.reviewed` (`business`)
  - `invoice.created`, `invoice.draft_updated`, `invoice.issued`, `invoice.voided` (`business`)
  - `invoice.payment.recorded`, `invoice.refund.recorded`, `invoice.downloaded` (`business`)
- Category `business` (recorded outside `tx` after rollback on financial refusal):
  - `invoice.payment.refused`, `invoice.refund.refused` (outcome `refused`, `reasonCode`)
- Category `integration`:
  - `invoice.provider_event.scaffold_recorded` (outcome `refused`, `reasonCode: "PROVIDER_LEDGER_DISABLED_IN_RELEASE"`)
- Category `portable_transfer`:
  - `compliance.evidence.imported`
- Category `security` (recorded outside `tx` on capability/step-up/remediation denial):
  - `authz.compliance.denied` (outcome `denied`, severity `WARN`)

## 7. Settings, mail templates & health

- Settings (`server/modules/compliance/settings.ts`, owner `compliance`, group `compliance`):
  - `compliance.invoices.number_prefix`: string (`^[A-Z0-9-]{2,16}$`), default `"RP-INV"`, internal
  - `compliance.invoices.issuer_name`: string (1..160), default `"ReadyPackets"`, public
  - `compliance.invoices.issuer_address`: string (0..400), default `""`, public
  - `compliance.invoices.payment_instructions`: string (0..1000), default `"Contact ReadyPackets billing support for wire/ACH remittance details."`, internal
- Mail templates:
  - `compliance.invoice_issued` (`vars: ["invoiceNumber", "orderReference", "portalPath"]`)
  - `compliance.invoice_paid` (`vars: ["invoiceNumber", "orderReference", "portalPath"]`)
  - `compliance.intake_returned` (`vars: ["orderReference", "questionnaireTitle", "portalPath"]`)
- Health components:
  - `compliance.policies`: `ok` / `not_configured`
  - `compliance.intake`: `ok` / `not_configured`
  - `compliance.invoices`: `ok` (`issuedUnpaidInvoices` count)

## 8. Increment 04 Part B Ports (`policies`, `intake`, `invoices`)

- **Package V — Order Policy Acceptance Gate Port (`server/modules/compliance/policiesService.ts`)**:
  - `compliance.policies.versionForGate(policyPublicId: string, tx?: DbOrTx): Promise<PolicyForGateView | null>` — returns the policy document metadata and its current published effective version (`id`, `publicId`, `versionNumber`, `versionLabel`, `contentFormat`, `bodyText`, `contentHash`, `effectiveAt`, `publishedAt`), or `currentVersion: null` when draft-only or archived (`active === false`).
  - `compliance.policies.versionById(versionId: number, tx?: DbOrTx): Promise<PolicyForGateView | null>` — resolves any historical `policy_versions` row by numeric FK id even after the parent document is archived so signed order-acceptance evidence remains inspectable.
  - `compliance.intake.saveDraft` & `compliance.intake.submit` invoke `deps.services.orders.gates.assertCustomerMayWork({ tx, orderId, actor, action: "intake", statusKey })` fail-closed inside `tx` whenever the caller is a customer.
- **Package U — Order Payment State & Refund Ledger Ports (`server/modules/compliance/invoicesService.ts`)**:
  - `InvoiceSummaryView.paymentState`: `"draft" | "unpaid" | "partially_paid" | "paid" | "partially_refunded" | "refunded" | "void"` alongside `refundedMinor` and `grossPaidMinor`.
  - `compliance.invoices.getOrderPaymentSummaries(orderPublicIds: readonly string[], tx?: DbOrTx)` — batched read port returning `Map<string, { state: "unpaid" | "paid" | "partially_refunded" | "refunded", totalMinor: number, currency: string }>` for `orders` console headers/lists.
  - `compliance.invoices.listOrderPaymentsAndRefunds`, `lockOrderPaymentForRefundInTx`, and `bookSettledRefundInTx` — internal transactional ports consumed by `payments.refunds` to lock captured payments `FOR UPDATE`, book settled provider/manual refunds idempotently, and fire `deps.services.referrals.onInvoiceRefunded(event, { tx })` when an invoice becomes fully refunded.

## 9. Increment 05 Ports & Procedures (`acceptanceLog`, `orderPaymentExposureInTx`, C4 Invoices)

### 9.1 Policy Acceptance Log Centre (`trpc.compliance.policies.admin.acceptanceLog.*` — Package D1)

All procedures under `compliance.policies.admin.acceptanceLog` are read-only evidence views (plus `export` mutation). No acceptance evidence row is ever altered or deleted.

**Authorization rule (Contract §4 & D4)**:
- Router guard runs **before** `.input()` parsing: `staffProcedure.use(requireCapability("policies.acceptances.read"))` on all read queries and `staffProcedure.use(requireCapability("policies.acceptances.export"))` on `export`.
- Unauthenticated -> `UNAUTHENTICATED` (`UNAUTHORIZED` in tRPC, before input validation)
- `customer` session -> `FORBIDDEN` at the `staffProcedure` router guard before input validation (and `NOT_FOUND` + `authz.compliance.denied` at the service defence-in-depth layer if invoked directly or if a staff user was demoted live)
- `staff` / `admin` lacking the required capability (`policies.acceptances.read` on queries; `policies.acceptances.export` on `export`) -> `FORBIDDEN` (`CAPABILITY_NOT_GRANTED`)
- `export` additionally requires fresh step-up (`STEP_UP_REQUIRED` when stale/missing) and re-validates the live actor inside `tx`, recording durable audit event `policy.acceptance_log.exported` (`category: "admin"`, attributes `{ row_count, truncated, max_rows, scan_capped, filters }`).
- **Typed signer name confidentiality**: `list`, `forCustomer`, and `export` DTOs **never** carry `typedSignerName`. Only `detail` returns `typedSignerName: string | null` + `signerNameRedacted: boolean`, decrypting only when the live caller holds `policies.manage`.

```ts
export type AcceptanceLogSource =
  | "registration"
  | "portal_acceptance"
  | "portal_reacceptance"
  | "onboarding"
  | "checkout"
  | "order_gate"
  | "order_phase"
  | "imported_historical";

export type AcceptanceLogMethod = "checkbox" | "typed_signature" | "imported";
export type AcceptanceFreshness = "current" | "superseded";
export type AcceptanceEvidenceKind = "account" | "order_gate";

export interface AcceptanceLogCustomerSummary {
  userPublicId: string;
  name: string;
  email: string;
  customerRef: string | null;
}

export interface AcceptanceLogFilterInput {
  /** Free-text customer filter (matches name token prefix, exact e-mail, or customerRef prefix via identity.findCustomerIds). */
  customerQuery?: string;
  /** Exact customer filter (26-char ULID). */
  customerPublicId?: string;
  policyDocumentPublicId?: string;
  versionPublicId?: string;
  /** Inclusive lower bound on acceptedAt. */
  from?: Date;
  /** Exclusive upper bound on acceptedAt. */
  to?: Date;
  source?: AcceptanceLogSource;
  method?: AcceptanceLogMethod;
  freshness?: AcceptanceFreshness;
  /** Case-insensitive order reference or 26-char orderPublicId filter. */
  orderReference?: string;
}

export interface AcceptanceLogListInput extends AcceptanceLogFilterInput {
  cursor?: string; // opaque keyset cursor encoding (acceptedAt, publicId)
  limit?: number;  // 1..100, default 50
}

/** List & customer-history item — never contains typedSignerName. */
export interface AcceptanceLogItem {
  publicId: string; // 26-char ULID of the evidence row
  evidenceKind: AcceptanceEvidenceKind;
  acceptedAt: Date;
  customer: AcceptanceLogCustomerSummary | null;
  policyDocumentPublicId: string;
  policySlug: string;
  policyTitle: string;
  versionPublicId: string;
  versionNumber: number;
  versionLabel: string;
  contentHash: string;      // full 64-hex SHA-256
  shortContentHash: string; // first 12 hex chars
  source: AcceptanceLogSource;
  method: AcceptanceLogMethod;
  hasTypedSignature: boolean;
  freshness: AcceptanceFreshness;
  supersededByVersionPublicId: string | null;
  supersededByVersionLabel: string | null;
  orderPublicId: string | null;
  orderReference: string | null;
  gateKey: string | null;
  stageKey: string | null;
  phaseName: string | null;
  addressPseudonym: string | null;
  correlationId: string | null;
  origin: "portal" | "import";
  signatureMatch: SignatureMatchStatus;
}

export interface AcceptanceLogDetailView extends AcceptanceLogItem {
  contentFormat: PolicyContentFormat;
  bodyText: string;
  effectiveAt: Date;
  publishedAt: Date | null;
  /** Non-null ONLY when `hasTypedSignature === true` AND live caller holds `policies.manage`. */
  typedSignerName: string | null;
  /** True when `hasTypedSignature === true` and caller lacks `policies.manage`. */
  signerNameRedacted: boolean;
}

export interface AcceptanceFilterOptionsView {
  policies: Array<{
    documentPublicId: string;
    slug: string;
    title: string;
    audience: PolicyAudience;
    active: boolean;
    requiresAcceptance: boolean;
    versions: Array<{
      versionPublicId: string;
      versionNumber: number;
      versionLabel: string;
      publishedAt: Date | null;
      isCurrent: boolean;
    }>;
  }>;
}

export interface PolicyCoverageOutstandingCustomer {
  customer: AcceptanceLogCustomerSummary;
  lastAcceptedVersionPublicId: string | null;
  lastAcceptedVersionNumber: number | null;
  lastAcceptedVersionLabel: string | null;
  lastAcceptedAt: Date | null;
}

export interface PolicyCoverageDocumentView {
  documentPublicId: string;
  slug: string;
  title: string;
  audience: PolicyAudience;
  currentVersionPublicId: string;
  currentVersionNumber: number;
  currentVersionLabel: string;
  publishedAt: Date | null;
  effectiveAt: Date;
  activeCustomerCount: number;
  acceptedCurrentCount: number;
  outstandingCount: number;
  outstandingCustomers: PolicyCoverageOutstandingCustomer[];
  outstandingTruncated: boolean;
}

export interface PolicyCoverageView {
  activeCustomerCount: number;
  policies: PolicyCoverageDocumentView[];
}

export interface PolicyUpdateHistoryItem {
  documentPublicId: string;
  policySlug: string;
  policyTitle: string;
  audience: PolicyAudience;
  versionPublicId: string;
  versionNumber: number;
  versionLabel: string;
  contentHash: string;
  shortContentHash: string;
  changeSummary: string | null;
  publishedAt: Date | null;
  effectiveAt: Date;
  publishedBy: { userPublicId: string; name: string; email: string } | null;
  isCurrent: boolean;
  acceptedCustomerCount: number;
}

export type CustomerPolicyRequirementState =
  | "accepted_current"
  | "update_pending"
  | "not_accepted"
  | "not_required";

export interface CustomerPolicyStatusRow {
  documentPublicId: string;
  slug: string;
  title: string;
  requiresAcceptance: boolean;
  requiresTypedSignature: boolean;
  currentVersionPublicId: string;
  currentVersionNumber: number;
  currentVersionLabel: string;
  currentPublishedAt: Date | null;
  currentEffectiveAt: Date;
  state: CustomerPolicyRequirementState;
  acceptedVersionPublicId: string | null;
  acceptedVersionNumber: number | null;
  acceptedVersionLabel: string | null;
  acceptedAt: Date | null;
}

export interface CustomerPolicyAcceptanceProfileView {
  customer: AcceptanceLogCustomerSummary;
  policies: CustomerPolicyStatusRow[];
  history: AcceptanceLogItem[];
  nextCursor: string | null;
}

export interface PolicyVersionReadView {
  documentPublicId: string;
  policySlug: string;
  policyTitle: string;
  audience: PolicyAudience;
  requiresAcceptance: boolean;
  requiresTypedSignature: boolean;
  versionPublicId: string;
  versionNumber: number;
  versionLabel: string;
  contentFormat: PolicyContentFormat;
  bodyText: string;
  contentHash: string;
  shortContentHash: string;
  changeSummary: string | null;
  effectiveAt: Date;
  publishedAt: Date | null;
  isCurrent: boolean;
}

export interface AcceptanceLogExportResult {
  filename: string;
  contentType: "text/csv; charset=utf-8";
  csv: string;
  rowCount: number;
  truncated: boolean;
  maxRows: number;
}
```

| Procedure | Guard | Input -> Output |
| --- | --- | --- |
| `policies.admin.acceptanceLog.filterOptions` | `staffProcedure` + `policies.acceptances.read` | `void` -> `AcceptanceFilterOptionsView` |
| `policies.admin.acceptanceLog.list` | `staffProcedure` + `policies.acceptances.read` | `AcceptanceLogListInput` -> `{ items: AcceptanceLogItem[], nextCursor: string \| null }` |
| `policies.admin.acceptanceLog.detail` | `staffProcedure` + `policies.acceptances.read` (`policies.manage` for `typedSignerName`) | `{ publicId: string }` -> `AcceptanceLogDetailView` |
| `policies.admin.acceptanceLog.coverage` | `staffProcedure` + `policies.acceptances.read` | `{ documentPublicId?: string, outstandingLimit?: number /* 1..200, default 100 */ }?` -> `PolicyCoverageView` |
| `policies.admin.acceptanceLog.updates` | `staffProcedure` + `policies.acceptances.read` | `{ documentPublicId?: string }?` -> `{ items: PolicyUpdateHistoryItem[] }` |
| `policies.admin.acceptanceLog.forCustomer` | `staffProcedure` + `policies.acceptances.read` | `{ customerPublicId: string, cursor?: string, limit?: number }` -> `CustomerPolicyAcceptanceProfileView` |
| `policies.admin.acceptanceLog.versionText` | `staffProcedure` + `policies.acceptances.read` | `{ versionPublicId: string }` -> `PolicyVersionReadView` |
| `policies.admin.acceptanceLog.export` | `staffProcedure` + `policies.acceptances.export` (admin + step-up) | `AcceptanceLogFilterInput` -> `AcceptanceLogExportResult` |

- **Live session & signer-name confidentiality**:
  - Every `acceptanceLog.*` read verifies a populated live session bound to `(userId, userPublicId, role, authMethod)` alongside live active-user + capability re-validation (`NOT_FOUND` for customers, `FORBIDDEN` + `authz.compliance.denied` for unauthorized staff).
  - Raw `list`, `forCustomer`, and `export` payloads never carry or decrypt `typedSignerName`. On `detail`, `typedSignerName` is decrypted only inside a transaction that calls `identity.sessions.assertCurrent(tx, principal)` and verifies live `policies.manage`.
- **Bounded unified scan & lock-free CSV export**:
  - `list`, `forCustomer`, and `export` bound unified stream refinement to `MAX_UNIFIED_SCAN_ROWS = 10_000` raw evidence rows and `MAX_UNIFIED_SCAN_MS = 3_000` ms per call. When sparse post-refinement filters hit the scan/time budget before filling `limit`, `list`/`forCustomer` emit a frontier continuation `nextCursor` (including 0-item intermediate pages when more raw rows exist) and `export` marks `truncated: true` (`scan_capped: true` in `policy.acceptance_log.exported`).
  - `export` preflights live authorization (`READ`), executes the bounded unified scan outside any `FOR UPDATE` row lock, and re-acquires `FOR UPDATE` + `sessions.assertCurrent(tx, principal)` + fresh step-up inside the final transaction that records `policy.acceptance_log.exported`.

### 9.2 Order Payment Exposure Port (`compliance.orderPaymentExposureInTx` — G-C3-02)

- `compliance.orderPaymentExposureInTx(tx: Tx, orderPublicId: string): Promise<{ grossPaidMinor: number; payableInvoiceOpen: boolean; providerCapturePending: boolean; providerAttemptEver: boolean }>`
- Acquires the order row lock (`FOR UPDATE` via `orders.getOrderRefByPublicId`), then performs sequential non-blocking current reads (`FOR SHARE NOWAIT`) on `compliance_invoices`, `compliance_invoice_payments`, `compliance_invoice_refunds`, and `payment_attempts`, failing closed (redemption stays used) on any lock contention or missing `payments` evidence port without poisoning the caller's outer MariaDB transaction.
- `grossPaidMinor`: sum of `amountMinor` across `succeeded` payment rows across all invoices of the order (partial payments and later-refunded payments keep `grossPaidMinor > 0`).
- `payableInvoiceOpen`: `true` if any non-voided, issued invoice on the order has `balanceDueMinor > 0`. (Zero-total `$0.00` issued invoices derive `status = "paid"`, `balanceDueMinor = 0`, so `payableInvoiceOpen = false`.)
- `providerAttemptEver`: strictly conservative per the lead's G-C3-02 ruling — `true` if **any** `payment_attempts` row has **ever** been created for the order or its invoices, regardless of status (`created`, `redirected`, `paid`, `failed`, `cancelled`, `expired`), or if the `payments` evidence port is unavailable (even when the order has zero invoices) or any lock contention/query error occurs.
- `providerCapturePending`: `true` if any `payment_attempts` row is in `created`, `redirected`, `cancelled`, `paid` (unbooked), or `failed` (with verified webhook), or on lock contention / missing port. `invoices.admin.{create,issue}`, `issueCheckoutInvoiceInTx`, and `payments.startCheckout` also resolve workflow cancel states (`kind === "terminal" && /cancel/.test(key)`) directly from the `FOR UPDATE`-locked `(workflowVersionId, statusKey)` without non-locking re-reads.

### 9.3 Invoice Promo Discount Breakdown (Package C4)

- `InvoiceDetailView` (returned by `compliance.invoices.get`) adds:
  - `bundleDiscountMinor: number` (`discountMinor - promoDiscountMinor` when aligned with the order's discount breakdown; `0` when promo replaced bundle or no bundle applied)
  - `discountLabel: string | null` (order discount label when no promo applied, or `"Bundle discount"` when both bundle and promo applied)
  - `promoDiscountMinor: number` (`0` when no promo code applied)
  - `promoLabel: string | null` (customer-facing promo label from `order.promoLabel`; never the raw code)
- Rendered as separate labelled rows on customer `/invoices/:invoiceId`, console `/admin/invoices/:invoiceId`, and `GET /api/compliance/invoices/:invoicePublicId/pdf`.

---

## 10. Increment 06 — Package M (D5, D11, D12, D14, D15)

### 10.1 D11 Typed-Signature Name Check (`compliance.signature_name_check`)

- Setting `compliance.signature_name_check`: `{ mode: "require" | "warn" | "off" }` (default `"require"`, backward-compatible parse with defaults).
- Shared normalization (`server/modules/compliance/signatureNameCheck.ts`): NFC, collapse whitespace, trim, Unicode case-fold, strip leading/trailing punctuation (`.,'-`). Empty/whitespace-only account names fail closed when `mode === "require"` (`SIGNER_NAME_MISMATCH`).
- Enforced behind both `policies.accept` (`policiesService.ts`) and workflow/order agreement gates (`acceptance.ts`), persisting `"exact" | "first_last" | "mismatch_warn" | "unchecked" | null` on `compliance_policy_acceptances` and `order_policy_acceptances` and surfacing `signatureMatch` in `policies.admin.acceptanceLog.{list,detail,forCustomer,export}` and the Acceptance Log Centre UI (`PolicyAcceptancesPage`).
- Customer surfaces (`PolicyAcceptance.tsx`, `AcceptanceGate.tsx`, and `@/lib/agreementGate/AgreementDialog.tsx`) show only the signed-in user's own account name and link to `/account` for self-service name updates; `SIGNER_NAME_MISMATCH` errors include `details.expectedName` only for the authenticated signer's own user row.

### 10.2 D12 Document Import & D14 Order Agreement (MNDA) Admin Card + Shared Gate

- `CreatePolicyDialog` (`PoliciesAdminPage.tsx`) and `DraftDialog` (`PolicyDetailPage.tsx`) mount `DocumentImportButton` (integrations maintainer) to fill `safe_markdown` draft text without auto-publishing; all client and server surfaces are designed and tested against WCAG 2.2 AA.
- `PoliciesAdminPage.tsx` mounts `#order-agreement` (`OrderAgreementCard`) reading/updating `orders.admin.agreementGate.{get,update}` (orders maintainer) with step-up MFA challenge when disabling an active gate (`expectedEnabled`).
- Shared client agreement gate (`client/src/lib/agreementGate/{index.ts,AgreementDialog.tsx}`) exports `agreementStatus`, `useAgreementStatus`, `extractAgreementRequiredDetails`, and `AgreementDialog` for `cart`, `orders`, and `files`.

### 10.3 D15 Payment Receipts, Refund Notes & Company Billing Profile

- Tables (`server/modules/compliance/schema.ts`): `compliance_payment_receipts` (`RPR-<year>-<6 digits>` via `compliance_sequences`, immutable `snapshotJson`, `settlementKind: "provider_online" | "zero_total" | "waived_below_minimum" | "manual"`, `resendCount`, `lastResentAt`) and `compliance_refund_notes` (`RPRN-<year>-<6 digits>`, immutable `snapshotJson`).
- Settings:
  - Company billing profile (`compliance.invoices.issuer_name`, `issuer_address`, `issuer_contact`, `issuer_tax_id`, `issuer_logo`, `payment_instructions`) via `compliance.invoices.admin.companyProfile.{get,update}` (`invoices.manage`, step-up MFA on `update`).
  - `payments.receipts`: `{ enabled: boolean, emailCustomer: boolean, footerText: string }` (default `{ enabled: true, emailCustomer: true, footerText: "" }`).
- One receipt per settled payment (webhook-confirmed provider capture, `$0.00` settlement, waived sub-minimum settlement, or staff manual payment), idempotent by `(invoiceId, paymentId)` or `(invoiceId, settlementKind)`. Waived amounts (`waivedMinor`) settle invoice balance without inflating `grossPaidMinor` or refundable balances.
- Outbound mail enqueues `mail.send_template` with `templateKey: "payment_receipt"` and the rendered receipt PDF attached; staff `"Send again"` (`compliance.receipts.admin.resend`, `invoices.read_all`) enforces a DB-durable 3-per-hour rolling window in `compliance_sequences`.
- Strict receipt & refund-note ACL (`assertCustomerReceiptAccess`): only the order buyer (`order.customerId === userId`), an active explicit billing grant (`billing` / `billing_viewer` / `payer` / `finance`), or staff with `invoices.read_all` may list, view, or download receipts and refund notes (`/api/compliance/receipts/:receiptPublicId/pdf`, `/api/compliance/refund-notes/:notePublicId/pdf`). Generic order collaborators receive a detail-free `404 NOT_FOUND` on direct ID/PDF routes and `FORBIDDEN` on `listForOrder` (gracefully hidden in `CustomerOrderReceiptsSection`).
- Routes & UI: customer `/invoices` (`"Invoices"` | `"Receipts"` tabs), `/receipts/:receiptId`, Console `/admin/receipts/:receiptId`, Console order billing `"Payment receipts"` section, customer profile `"Receipts"` tab (`CustomerReceiptsTab`), and `CompanyProfileDialog` on `/admin/invoices`.

---

## 11. Increment 07 — Package M (D9 Order/Cart Payment Booking, Customer Pay Online & D12 Receipt Sync Port)

- **Atomic booking side-effects inside `tx` (`server/modules/compliance/invoicesService.ts`)**:
  - Whenever an invoice becomes settled (`bookVerifiedProviderPayment`, `recordManualPayment`, or `settleCheckoutInvoiceInTx` for `zero_total` / `waived_small_total`), `compliance` runs inside the same database transaction:
    1. `services.cart.onInvoicePaidInTx({ invoicePublicId, orderPublicId, paidAt }, tx)` — transitions any `awaiting_payment` cart to `checked_out`.
    2. `services.orders.payments.onInvoicePaidInTx({ orderPublicId, invoicePublicId, paidAt, method: provider ? "stripe" : "manual", amountMinor, currency }, tx)` — sets `orders.payment_state = "paid"` + `paid_at`, completes any stage with `completesOn: "payment"`, and advances the order with history reason `INVOICE_PAID`.
    3. Issues the immutable payment receipt (`RPR-...`) and stages optional Microsoft 365 receipt sync (`services.storageConnections?.stageReceiptPdf({ receiptPublicId, orderPublicId }, tx)`).
    4. Records durable `invoice.payment.recorded` (`outcome: "completed"`, attributes include `order_public_id`, `invoice_public_id`, `method`, `amount_minor`, `currency`, `payment_state: "paid"`), firing the `payment.succeeded` (`D5`) and `invoice.paid` automation triggers.
  - Whenever a refund settles (`bookSettledRefundInTx` or `invoices.admin.recordRefund`), `compliance` updates receipt refund state / issues `RPRN-...`, calls `services.orders.payments.onPaymentEventInTx({ orderPublicId, kind: resultingState, eventRef }, tx)` (`"partially_refunded" | "refunded"`), and ensures durable `payment.refund.succeeded` (`outcome: "completed"`) is recorded for the `payment.refunded` (`D5`) trigger.
- **Customer Invoice `"Pay online"` & Return Banner (`invoicesService.ts`, `client/src/features/compliance/customer/InvoicePages.tsx`)**:
  - `compliance.invoices.get` and `compliance.invoices.listForOrder` populate `onlinePaymentConfigured` from live `services.payments.isOnlineCheckoutEnabled(tx)`.
  - Customer `/invoices` and `/invoices/:invoiceId` render a `"Pay online"` action on issued unpaid invoices (`balanceDueMinor > 0`) when `onlinePaymentConfigured === true`, invoking `trpc.payments.startInvoiceCheckout` with return paths `/invoices/:invoiceId`, and render a read-only return status banner when `?attempt=<ulid>&result=return|cancelled` is present (polling `trpc.payments.checkoutStatus` and linking to `/receipts/:receiptPublicId` once webhook-confirmed).
- **D12 Microsoft 365 Receipt PDF Source Port (`services.compliance.receipts.getFileSyncPdf`)**:
  - `getFileSyncPdf(input: { receiptPublicId: string; orderPublicId: string }, tx: Tx): Promise<Buffer | null>`
  - Verifies the `compliance_payment_receipts` row exists, matches `orderPublicId`, and has `origin === "portal"`, decrypts `pdf_enc` with AAD `compliance_payment_receipts.pdf:<receiptPublicId>`, and returns the immutable PDF `Buffer` (or `null` when missing, mismatched, or imported).
- **D5 Trigger Context Resolvers (`server/modules/compliance/automationTriggers.ts`)**:
  - Registers context resolvers (`order_owner`, `order_assignee`, `order_reference`, `order_status`, `recipient_name`, plus safe scalar fields) for `payment.succeeded`, `payment.failed`, `payment.refunded`, `intake.submitted`, and `intake.reviewed`.

---

## 12. Fix Pack 07.2 — Branded PDFs, Order & Project Prominence, and WinAnsi Encoding

- **Out-of-the-box branded PDFs (`server/modules/compliance/invoicePdf.ts`, `settings.ts`)**:
  - `compliance.invoices.issuer_name` defaults to `"Ready Packets Consulting LLC"` and `compliance.invoices.issuer_logo` defaults to `{ mode: "brand", brandPath: "/brand/readypackets-horizontal-light-600x180-v2026101502.png" }`.
  - `loadAllowlistedBrandLogo` resolves allowlisted brand PNGs across `opts.staticDir`, `process.env.RP_STATIC_DIR`, `dist/public` (production Docker container layout), `client/public` (development/tests), and module-relative paths so brand logos load without admin configuration in both self-hosted containers and local runs.
  - Invoice, Payment Receipt, and Refund Note PDFs render the ReadyPackets brand mark, `"ReadyPackets"` wordmark, `"Your Business, Professionally Packeted!"` tagline, `"Ready Packets Consulting LLC"` legal issuer name, brand-token header/accent/table/totals styling (`#0D1B2A` navy, `#1A7A6E` / `#135E55` teal, `#C9A84C` decorative gold rule) with high-contrast dark text on light fills, and `my.readypackets.com` with `Page X of Y` in the footer on Letter and A4 geometries.
- **Order & Project prominence (`invoicesService.ts`, `receiptsService.ts`, `mail.ts`, client views)**:
  - `InvoiceSummaryView`, `InvoiceDetailView`, `ReceiptSummaryView`, `ReceiptDetailView`, `ReceiptSnapshot`, and `RefundNoteSnapshot` include `projectName?: string | null` resolved from `orders.project_name` without any schema migration.
  - All three PDFs render a prominent `"Order"` + `"Project"` banner near the top of page 1; customer and staff/admin invoice and receipt detail pages render an `"Order & project"` card and list rows show both `Order` and `Project`; `compliance.invoice_issued`, `compliance.invoice_paid`, and `payment_receipt` emails include `Order` and `Project`.
- **WinAnsi encoding & PDF accessibility (`invoicePdf.ts`)**:
  - `sanitizePdfTextToWinAnsi` and `escapePdfText` encode full WinAnsi (`Windows-1252` `0x80..0x9F` and `0xA0..0xFF`, including `·`, `•`, `–`, `—`, curly quotes, `™`, `€`, and accented Latin) as PDF octal escapes and transliterate non-WinAnsi Unicode (arrows, Latin Extended-A/B, math symbols, emoji) to readable ASCII/WinAnsi equivalents without emitting `"?"`.
  - Generated PDFs include `/Lang (en)`, `/ViewerPreferences << /DisplayDocTitle true >>`, `/Info` `/Title` + `/Author`, `/Tabs /S`, `/MarkInfo << /Marked true >>`, and a `/StructTreeRoot` binding the header logo `/XObject` to `/Figure` with `/Alt (ReadyPackets company logo)` alongside real selectable text (`BT ... Tj ET`); PDF/UA conformance is not claimed because Type1 `/Helvetica` lacks embedded CID/`/ToUnicode` font programs and full `/Table` structure trees.
- **Immutability preservation**:
  - Invoices render PDFs on demand (`downloadPdf`), so pre-existing invoices automatically adopt the branded layout and live `projectName` (upgrading legacy default `"ReadyPackets"` `issuerNameSnapshot` values to `"Ready Packets Consulting LLC"` while keeping custom admin legal names).
  - Stored encrypted receipt and refund-note PDFs (`pdf_enc` + `pdf_sha256`) are never rewritten; pre-existing receipts retain their exact original PDF bytes while surfacing `Order` and `Project` on screen and in resent emails via live order fallback.

---

## 13. Increment 10 — D2.6 Phase Policy Acceptance Log, Policy Usage & Retire/Restrict Warnings

- **Acceptance Log Centre `"Order phase"` source (`server/modules/compliance/acceptanceLogService.ts`)**:
  - `AcceptanceLogSource` adds `"order_phase"`. Rows recorded in `order_policy_acceptances` with `stage_key IS NOT NULL` classify as `source = "order_phase"` (both portal and sealed-archive imported phase evidence) and push down `scope: "phase"` (or `scope: "gate"` for `"order_gate"`) to `compliance.acceptance.listEvidence`.
  - `AcceptanceLogItem` and `AcceptanceLogDetailView` expose `stageKey: string | null` and `phaseName: string | null` resolved via `orders.resolveWorkflowStageLabels` from the order's `workflowVersionId` (falling back cleanly to `stageKey`).
  - `policies.admin.acceptanceLog.export` adds `phase_name` immediately after `order_reference` (`ACCEPTANCE_CSV_COLUMNS`), serializing `source = "order_phase"` and applying CSV formula-injection neutralization to `phase_name`.
- **Policy Detail `"Used by workflow phases"` & Retire/Restrict Confirmation Warnings (`server/modules/compliance/policiesService.ts`, `client/src/features/compliance/admin/PolicyDetailPage.tsx`)**:
  - `policies.admin.getDocument` returns `usedByWorkflowPhases: WorkflowPhasePolicyUsage[]` via `orders.listWorkflowPhasePolicyUsages(documentPublicId, tx)`, listing workflow name/link, phase name, `Required` / `Optional` mode, and `Published v<N>` or `Draft` status.
  - Retiring a policy (`Retire policy` confirmation dialog) or restricting an active customer-facing policy in `Policy settings` (unchecking `Active` or changing `Audience` to `Staff and admins`) displays a warning callout listing every published workflow phase that references the policy when `usedByWorkflowPhases` has published entries; administrators can still confirm.
- **Customer-Facing Policy Availability Ports (`server/modules/compliance/policiesService.ts`, `index.ts`)**:
  - `compliance.policies.listPublishedCustomerPolicies(tx?)`: returns active, published (`effectiveAt <= now`), customer-visible (`audience IN ("all", "customer")`) policies as `{ documentPublicId, slug, title, versionPublicId, versionNumber, versionLabel, contentFormat, contentHash, requiresTypedSignature }[]` for the workflow phase editor and phase validation.
  - `compliance.policies.getPublishedCustomerPolicyById(documentPublicId, tx?)`: returns the full `PublishedPolicyView | null` for customer-visible active published policies so phase policy acceptance renders and snapshots the current published version.
- **Accessibility**:
  - All updated Acceptance Log Centre and Policy Detail console surfaces and confirmation dialogs are designed and tested against WCAG 2.2 AA in light and dark themes.

---

## 14. Increment 12 — Welcome Wizard Policy Ports, Custom Acceptances, Decline Evidence & Retire Guard (D3/D5)

- **Schema & Custom Acceptance Isolation (`server/modules/compliance/schema.ts`, `policiesService.ts`, `acceptance.ts`, `policyNotices.ts`, `policyEnforcement.ts`, `acceptanceLogService.ts`)**:
  - `policy_documents.kind` (`"standard" | "custom_acceptance"`, default `"standard"`): `custom_acceptance` documents enforce the service invariant `requiresAcceptance = false && audience === "customer"` (`CONFLICT` / `CUSTOM_ACCEPTANCE_INVARIANT` on any violation; `kind` is immutable).
  - Custom acceptance documents are isolated across `/legal`, `/register`, customer `/policies` (`myStatus.published`, `myStatus.pendingRequired`, and `myStatus.acceptances`), `compliance.policies.accept` / `acceptRemediation` / `recordRegistrationAcceptances` / `recordCheckoutAcceptances`, global `requiredAcceptancesFor`, `versionForGate` / `versionById`, order/phase `currentPolicies`, `policyNotices` (`CUSTOM_ACCEPTANCE_NOTICES_UNSUPPORTED`), `policyEnforcement` (`CUSTOM_ACCEPTANCE_ENFORCEMENT_UNSUPPORTED`), `acceptanceLog.coverage`, and `acceptanceLog.forCustomer.policies`.
  - They remain visible in the Policy Centre (`admin.listDocuments` and `admin.getDocument` expose `kind`, rendered with the `"Custom acceptance"` badge) and in the Acceptance Log (`list`, `detail`, `filterOptions`, `updates`, `versionText`, `forCustomer.history`, and CSV `export`).
  - `policy_acceptances.context` adds `"onboarding"`, which classifies as `AcceptanceLogSource = "onboarding"` (UI label `"Welcome wizard"`, CSV `source = "onboarding"`).
  - `policy_declines` records append-only explicit welcome-wizard policy declines keyed uniquely on `(user_id, policy_version_id, wizard_version)` (`cmp_pol_dec_usr_ver_wiz_uq`). Customer trash `summarize` reports `policyDeclines` when `> 0`, and customer `purge` deletes `policy_declines` rows for `user_id` (`deleted.policyDeclines`).
- **One-Step Custom Acceptance Creation (`compliance.policies.admin.createCustomAcceptance`)**:
  - Input (`createCustomAcceptanceSchema`): `{ title, slug?, versionLabel? = "1.0", contentFormat? = "safe_markdown", bodyText, requiresTypedSignature? = false, changeSummary? }` (`policies.manage` + fresh step-up MFA).
  - Creates the `policy_documents` row (`kind = "custom_acceptance"`, `audience = "customer"`, `requiresAcceptance = false`, `active = true`) and immediately publishes `v1` (`origin = "portal"`, `effectiveAt = publishedAt = now`), recording `policy.document.created` and `policy.version.published` without scheduling global policy notices.
  - Output (`CreateCustomAcceptanceResult`): `{ documentPublicId, slug, title, kind: "custom_acceptance", requiresTypedSignature, versionPublicId, versionNumber: 1, versionLabel, contentFormat, contentHash, effectiveAt, publishedAt }`.
- **Welcome Wizard Service Ports (`services.compliance.policies.*`)**:
  - `listOnboardingPolicyChoices(opts?: { kind?: PolicyDocumentKind; tx?: DbOrTx; lockShared?: boolean }): Promise<OnboardingPolicyChoice[]>` — returns active, customer-visible (`audience IN ("all", "customer")`), effective published policies (`standard` and/or `custom_acceptance`) with effective `requiresTypedSignature` and published version metadata/body.
  - `evaluateUserPolicySet(input: { userId: number; items: readonly EvaluateUserPolicyItemInput[]; tx?: DbOrTx; lockShared?: boolean }): Promise<{ items: EvaluatedUserPolicyItem[]; expectedSignerName: string | null }>` — evaluates current published version availability and satisfaction. Effective signature mode is `"typed_name"` when either the step or policy requires a typed signature; a `"typed_name"` requirement is satisfied only by stored `typed_signature` evidence (never by a checkbox acceptance).
  - `acceptOnboardingInTx(tx, { userId, actorRole: "customer", versionPublicId, contentHash, signatureMode, signerName?, expectedKind? }): Promise<AcceptOnboardingResult>` — locks version + document `FOR SHARE`, verifies `ONBOARDING_POLICY_UNAVAILABLE` vs `POLICY_VERSION_CHANGED`, enforces typed-signature verification, performs an exclusive no-op upsert (`INSERT ... ON DUPLICATE KEY UPDATE id = id`) into `policy_acceptances` (`cmp_pol_acc_usr_ver_orig_uq`, `context = "onboarding"`) followed by `FOR UPDATE` readback comparing the generated `publicId` (avoiding both absent-key gap locks across distinct customers and `S -> X` conversion deadlocks on existing rows; upgrading an existing checkbox row when `typed_name` is required), and audits `policy.accepted` (`attributes.context = "onboarding"`, `attributes.version_number`). The non-wizard `acceptPolicyInTx` helper uses the same exclusive no-op upsert + `publicId` readback pattern.
  - `recordOnboardingSignatureMismatch(actor, versionPublicId, error): Promise<void>` — post-rollback durable `compliance.signature_name.mismatch` helper when `SIGNER_NAME_MISMATCH` rolled back the transaction.
  - `recordOnboardingDeclineInTx(tx, { userId, actorRole: "customer", versionPublicId, contentHash, wizardVersion?, sessionEnded }): Promise<RecordOnboardingDeclineResult>` — locks version + document `FOR SHARE`, checks `ONBOARDING_POLICY_UNAVAILABLE` vs `POLICY_VERSION_CHANGED`, performs an exclusive no-op upsert (`INSERT ... ON DUPLICATE KEY UPDATE id = id`) into `policy_declines` (`cmp_pol_dec_usr_ver_wiz_uq`) followed by `FOR UPDATE` readback comparing the generated `publicId` (returning `{ ..., duplicate: true }` with zero new audit events when the row already existed), and audits `policy.declined` (`category: "security"`, `action: "refuse"`) on fresh insert. A prior decline never blocks a subsequent acceptance.
- **Welcome Wizard Retire / Re-Scope Guard (`policies.admin.updateDocument`, `policies.admin.getDocument`)**:
  - `policies.admin.getDocument` returns `usedByWelcomeWizard: PolicyWelcomeWizardUsageView` via `services.onboarding.getPolicyWizardUsage(documentPublicId, db)`.
  - When `updateDocument` sets `active = false` or `audience = "staff"`, it acquires `services.onboarding.lockHeadForShare(tx)` **before** locking `policy_documents` `FOR UPDATE`, then checks `services.onboarding.getPolicyWizardUsage(doc.publicId, tx)` and throws `CONFLICT` / `POLICY_IN_USE_BY_WELCOME_WIZARD` when `usedByEnabledPublished === true`.
- **Shared Presentational Policy Review Form (`client/src/lib/agreementGate/PolicyStepReviewForm.tsx`)**:
  - Exported from `@/lib/agreementGate` for both the customer `/welcome` runner and the admin builder Preview; performs zero network calls, renders policy text via `SafePolicyText`, supports `"checkbox"` and `"typed_name"` modes with 44 px minimum touch targets from 320 px, and is designed and tested against WCAG 2.2 AA.



## 15. Increment 21: bulk add (R24) and public Terms of Use (R31)

### 15.1 `compliance.policies.admin.bulkPreview` / `bulkCreate` (R24)

- **Gate**: `policies.manage` with a fresh step-up, the same gate as `createDocument`. The router checks it, and the service checks it again live inside the transaction (`assertLiveActorInTx`). A denial records `authz.compliance.denied` after rollback.
- **Transport**: Both procedures use the existing expanded JSON path in `server/http/app.ts` (`WORKFLOW_IMPORT_PROCEDURES`). That path is for single non-batched POSTs only. The session and CSRF are checked before the body is parsed, and the cap is 4 MiB + 256 KiB. Every other procedure keeps the 256 KiB limit.
- **Input** (`bulkPoliciesSchema.ts`): `files[]` (1–50) of `{ fileName, contentFormat ("plain_text" | "safe_markdown"), bodyText }`. The batch can hold at most 3 MB of UTF-8 text in total. The browser converts files with `docconvert`. The server never parses zip, docx or pdf content.
- **Per file**:
  1. The server removes a leading BOM. The body then passes `normalizePolicyBody` and the existing body schema.
  2. The title is the first `# ` heading, otherwise the file name. Titles may not contain C0/C1 controls or bidi or invisible format characters.
  3. The slug comes from the title (ASCII, at most 64 characters) and gets `-2`, `-3`, … when it collides with an existing document or an earlier file in the batch.
  4. `sha256` is the SHA-256 of the normalised body.
- **`bulkPreview`** writes nothing. It returns `items[]` of `{ index, fileName, sha256, title, slug, status ("new" | "slug_exists" | "invalid"), issues[], existingDocument?, defaultAction, allowedActions[] }`. The default action is `create` for new files and `skip` otherwise. `new_version` is offered only on an existing `standard` document.
- **`bulkCreate`** takes `{ files, choices[] }`, where each choice is `{ index, sha256, action ("create" | "new_version" | "skip") }`.
  - The server recomputes everything. A choice whose `sha256` no longer matches its file, or that no longer fits the current policy list, gives `CONFLICT` / `BULK_PREVIEW_STALE` (preview again).
  - An invalid file that is not explicitly skipped gives `VALIDATION` / `BULK_FILE_INVALID` (`details.index`).
  - The commit is all-or-nothing in one transaction. New documents get a DRAFT v1 (`audience = customer`, `requiresAcceptance = false`, label `1.0`), and nothing is published. `new_version` adds a draft labelled `<n>.0` to the existing document.
  - It returns `{ documents[], versions[], skipped[] }`. A re-run of the same batch skips every file by default.
- **Audit** (in the transaction):
  - `policy.document.created` for each new document (same attributes as `createDocument`).
  - `policy.version.draft_saved` for each added version.
  - One `policy.bulk_created` (resource `policy`, safe count `documents`) when at least one document was created.

### 15.2 `compliance.policies.publicTerms` (R31)

- **Access**: public and unauthenticated (`standard_browsing`). It is a query with no input.
- **Rules**: It reads only the document with slug `terms-of-use`, and only when that document is active, `kind = standard` and has audience `all` or `customer`. It uses the latest published portal version with `effectiveAt <= now` (the same rule as `loadActiveEffectivePublishedPolicies`). A future-dated publish never shows early.
- **Result**: `{ title, versionLabel, effectiveAt, bodyText, contentFormat }`, or `null`. It never returns any other document. `/terms` renders the text with `SafePolicyText` and shows its built-in fallback when the result is `null`.

### 15.3 Step-up on every publish (R31, ruling Q5)

`policies.manage` is in `STEP_UP_CAPABILITIES`, so `publishVersion` already needs a fresh step-up at the router and live inside the transaction. No code change was needed. `publishStepUp.test.ts` proves that a stale or missing step-up is refused and audited, and that nothing is published.

### 15.4 Stamped accepted copies (R25-R28, identity maintainer)

- **Flag**: `createDocument` takes an optional `stampAcceptedCopy: boolean` (default `false`). `updateDocument` takes an optional `stampAcceptedCopy`, and omitting it keeps the stored value. `listDocuments` and `getDocument` return `stampAcceptedCopy` (the stored flag) and `stampedByAgreementGate`. `stampedByAgreementGate` is true while `orders.agreement_gate` is enabled on this document, and copies are then made whatever the flag says (S28).
- **Rule**: a copy is written when the flag is on OR the document is the enabled agreement-gate policy at acceptance time. It is written for a NEW portal `policy_acceptances` row and for a typed-signature upgrade of an existing portal row (a new signing event), at both sites: `accept` / registration / checkout through `acceptPolicyInTx`, and the welcome wizard through `acceptOnboardingInTx`. It is written in the same transaction, and if the copy fails, the acceptance (or upgrade) fails. Replays, portable imports and per-order acknowledgements (`order_policy_acceptances`) get no copy (LA4/L11). Nothing is backfilled.
- **Copy**: canonical JSON (keys sorted) with these fields:
  - `bodyText`, `contentFormat`, `title`, `versionLabel`;
  - `legalEntity`: a snapshot of `compliance.invoices.issuer_name`;
  - `signerName`: the cleaned typed name, otherwise the account display name read in the transaction;
  - `acceptedAtUtc`, `displayTimeZone` (a snapshot of `platform.business_time_zone`), `displayedAt`, `method`.

  `displayedAt` looks like `December 20, 2026, 3:49 AM EST (UTC-05:00)`. The abbreviation and offset come from the instant, so America/New_York gives EST or EDT.
- **Several copies per acceptance**: `sequence` 1, 2, ... is assigned in the transaction under the acceptance row lock (unique `(acceptance_id, sequence)`, index `cmp_pol_copy_acc_seq_uq`; migration 0019). A checkbox acceptance later upgraded to a typed signature gets copy 2 with the typed name, the upgrade time and `typed_signature`; copy 1 is never rewritten and stays as history. If no copy existed (stamping was off at the first acceptance, then the document became the gate policy), the upgrade writes copy 1. A replay never adds a copy. Each row also stores the plain `method` it records (not personal data).
- **Storage**: `policy_accepted_copies`, stamp format 1.
  - `copyEnc` uses AES-GCM with AAD `policy_accepted_copies.copy:<publicId>`.
  - `copyMac` = `crypto.pseudonym(json, "compliance.policy_accepted_copy")`.
  - `sourceContentHash` must equal the version's `contentHash`, which is recomputed from the body (`ACCEPTED_COPY_SOURCE_MISMATCH` otherwise).
  - A customer purge sets `copyEnc` NULL and `erasedAt` on ALL copies of the acceptance (purge count `policyAcceptedCopyTexts`) and keeps the other columns. Portable export does not include copies.
- **Reads**:
  - `compliance.policies.myAcceptedCopy({ acceptancePublicId })` (signed in): the caller's own acceptance only, otherwise `NOT_FOUND`.
  - `compliance.policies.admin.acceptanceLog.acceptedCopy({ acceptancePublicId, copyPublicId? })` (`policies.acceptances.read`). Without `copyPublicId` it returns the latest copy; with it, that copy of the same acceptance (otherwise `NOT_FOUND` / `ACCEPTED_COPY_NOT_FOUND`).
  - The customer read always returns the latest copy; its input is strict and takes no `copyPublicId` (`BAD_REQUEST`).
  - Both return `{ acceptancePublicId, state: "available" | "erased" | "none", copyPublicId, sequence, method, superseded, sourceContentHash, createdAt, erasedAt, copy, fingerprint, history }`. `superseded` is true when a later copy exists. `history` lists the other copies of the acceptance, newest first, as `{ copyPublicId, sequence, method, createdAt, erased }`; it is always `[]` for the customer read. `fingerprint` is a SHA-256 of the decrypted JSON computed at read time.
  - The MAC is verified first. A mismatch or a decryption failure gives `CONFLICT` / `ACCEPTED_COPY_INTEGRITY`. First a security audit event `policy.accepted_copy.integrity_failed` is recorded (outcome `failed`, reason code `ACCEPTED_COPY_MAC_MISMATCH` or `ACCEPTED_COPY_DECRYPT_FAILED`, resource = the acceptance public id, `viewer_role`; no copy, no name), then an ops alert (source `compliance`, dedup `accepted_copy:<copyPublicId>`). The copy is never returned or logged.
  - An available copy read is audited as `policy.accepted_copy.viewed` (`viewer_role` customer|staff, `copy_sequence` = the sequence of the copy read).
  - Session responses are `Cache-Control: no-store` (http/app.ts).
  - `myStatus.acceptances[].acceptedCopy` is `"available"`, `"erased"` or `null` (S23), taken from the latest copy (highest sequence).

## Increment 28.6 — order payment settlement (`compliance.invoices.admin.settleOrderPayment`)

- `compliance.invoices.admin.settleOrderPayment` (`invoicesManageProc` — `invoices.manage` + fresh MFA step-up) settles an existing unpaid order that has no active invoice in one transaction, verifying line-item subtotal minus discount equals `orders.totalMinor` (refusing with `ORDER_TOTAL_MISMATCH` otherwise) and quoting tax via `quoteTaxMinor`:
  - `settlement: "invoice_customer"`: creates and issues an invoice for the order and sends the customer the invoice-issued in-app notification and e-mail.
  - `settlement: "paid_outside"`: creates and issues an invoice (suppressing the invoice-issued notice/e-mail with `customer_notice: "suppressed_settled"` on `invoice.issued`) and records a manual offline payment (`method`, optional `reference`) for the full tax-inclusive invoice total, marking the order `paid`.
  - `settlement: "no_charge"`: creates and issues an invoice (suppressing the invoice-issued notice/e-mail with `customer_notice: "suppressed_settled"` on `invoice.issued`) and records a full `waiver` payment for the invoice total, marking the order `paid`.
- Refusals (`ORDER_ALREADY_HAS_INVOICE`, `ORDER_PAYMENT_ALREADY_SETTLED`, `ORDER_NO_BALANCE`, `ORDER_CANCELLED`, `ORDER_HAS_NO_LINE_ITEMS`, `ORDER_TOTAL_MISMATCH`, `ORDER_LOCKED`, `PAYMENT_METHOD_REQUIRED`) roll back the transaction and record `invoice.settlement.refused` with the reason code via `onRefusalAfterRollback`.
- Trusted in-tx helper `invoices.settleOrderPaymentInTx` is shared with `orders.admin.createForCustomer` so creation and settlement share one transaction and one `correlationId`.

