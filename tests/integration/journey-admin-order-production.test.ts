/**
 * Increment 28.6 Item A — Real-DB integration journey for:
 *  - A1: Admin order creation payment choice (`decide_later` default, `invoice_customer`, `paid_outside`, `no_charge`),
 *        all-or-nothing capability enforcement, and shared correlation id across order + invoice + payment audit events.
 *  - A2: Existing unpaid order settlement via `compliance.invoices.admin.settleOrderPayment` + server-owned flags.
 *  - A3: `paymentState === "not_required"` passes P101 payment check in both workflow shapes (with and without payment phase).
 *  - A4: Administrator step-up check override (`integrations.production.order.startWithOverride`) for `PAYMENT_NOT_CONFIRMED`
 *        (P101) and `PHASE1_INTAKE_NOT_LOCKED` (P201), encrypted reason (admin-only visibility), non-overridable checks,
 *        refusal when nothing fails (`OVERRIDE_NOT_NEEDED`), and durable audit events without reason text leakage.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { auditEvents } from "../../server/modules/audit/schema.js";
import { complianceInvoicePayments, complianceInvoices } from "../../server/modules/compliance/schema.js";
import { INVOICE_DEFAULT_TAX_RATE_BPS } from "../../server/modules/compliance/settings.js";
import { engagementNotifications } from "../../server/modules/engagement/schema.js";
import { integrationProductionDispatches } from "../../server/modules/integrations/schema.js";
import { mailOutbox } from "../../server/modules/jobs/schema.js";
import { orders } from "../../server/modules/orders/schema.js";
import {
  Browser,
  STRONG_PASSWORD,
  bootstrapAdmin,
  createSystem,
  enrolTotp,
  registerCustomer,
  stepUp,
  type ReadyAdmin,
  type ReadyCustomer,
  type System,
} from "./harness.js";

let sys: System;
let admin: ReadyAdmin;
let staffBrowser: Browser;
let customer: ReadyCustomer;
let customerPublicId: string;
let pricedProductId: string;
let freeProductId: string;

const key = (tag: string) => `inc28_6_${tag}_${Math.random().toString(36).slice(2, 12)}`.padEnd(20, "x");

async function seedStaffUser(email: string): Promise<Browser> {
  const { identity } = sys.container.services;
  await sys.t.db.transaction((tx) =>
    identity.provisionLocalAccount(
      { email, name: "Sam Staff", role: "staff", password: STRONG_PASSWORD, mustChangePassword: false },
      { tx, reason: "demo_seed" },
    ),
  );
  const browser = sys.browser();
  Browser.ok(await browser.mutate("identity.signIn", { email, password: STRONG_PASSWORD }));
  await enrolTotp(sys, browser);
  return browser;
}

beforeAll(async () => {
  sys = await createSystem();
  admin = await bootstrapAdmin(sys, "inc286a.admin@example.test");
  staffBrowser = await seedStaffUser("inc286a.staff@example.test");
  customer = await registerCustomer(sys, "inc286a.customer@example.test", "Zeus Greene");
  const me = Browser.ok(await customer.browser.query<{ user: { publicId: string } }>("identity.me"));
  customerPublicId = me.user.publicId;

  Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret));

  const group = Browser.ok(
    await admin.browser.mutate<{ publicId: string }>("orders.admin.catalog.createGroup", {
      name: "Packet 100 (synthetic)",
      description: "Synthetic test packets.",
      sortOrder: 0,
      active: true,
      packetNumber: 1,
    }),
  );
  const priced = Browser.ok(
    await admin.browser.mutate<{ publicId: string }>("orders.admin.catalog.createProduct", {
      groupId: group.publicId,
      productKey: "packet-1-std-28-6",
      sortOrder: 0,
      active: true,
      name: "Packet 1 Standard",
      description: "Synthetic priced packet.",
      features: ["Synthetic"],
      priceMinor: 25000,
      currency: "USD",
      packetNumber: 1,
      tier: "Standard",
    }),
  );
  pricedProductId = priced.publicId;

  const free = Browser.ok(
    await admin.browser.mutate<{ publicId: string }>("orders.admin.catalog.createProduct", {
      groupId: group.publicId,
      productKey: "packet-1-free-28-6",
      sortOrder: 1,
      active: true,
      name: "Packet 1 Complimentary",
      description: "Synthetic complimentary packet.",
      features: ["Synthetic"],
      priceMinor: 0,
      currency: "USD",
      packetNumber: 1,
      tier: "Basic",
    }),
  );
  freeProductId = free.publicId;

  Browser.ok(
    await admin.browser.mutate("integrations.production.settings.update", {
      enabled: true,
      p101Url: "https://pipeline.example.test/webhooks/p101",
      p201Url: "https://pipeline.example.test/webhooks/p201",
      authHeaderName: "Authorization",
      authHeaderValue: "Bearer synthetic-test-token",
      signingEnabled: false,
      canonVersion: "v1.0",
      runMode: "live",
    }),
  );
}, 120_000);

afterAll(async () => sys?.close());

describe("Increment 28.6 Item A — admin order payment choices, settlement, A3 not_required, A4 override", () => {
  it("A1 + A2: decide_later default leaves order unpaid with needsSettlement=true; settleOrderPayment settles it and refuses duplicates", async () => {
    const created = Browser.ok(
      await admin.browser.mutate<{ publicId: string; reference: string }>("orders.admin.createForCustomer", {
        customerPublicId: customerPublicId,
        projectName: "Decide Later Order",
        items: [{ productPublicId: pricedProductId, quantity: 1 }],
        idempotencyKey: key("decide_later"),
      }),
    );

    const detail = Browser.ok(
      await admin.browser.query<{
        console: { paymentSettlement: { needsSettlement: boolean; existingInvoicePublicId: string | null } };
      }>("orders.admin.get", { orderId: created.publicId }),
    );
    expect(detail.console.paymentSettlement.needsSettlement).toBe(true);
    expect(detail.console.paymentSettlement.existingInvoicePublicId).toBeNull();

    const previewBefore = Browser.ok(
      await admin.browser.query<{
        paymentSettlement: { needsSettlement: boolean; existingInvoicePublicId: string | null; canSettle: boolean };
        p101: { eligible: boolean; validationErrors: { code: string }[]; canOverride: boolean };
      }>("integrations.production.order.preview", { orderPublicId: created.publicId }),
    );
    expect(previewBefore.paymentSettlement.needsSettlement).toBe(true);
    expect(previewBefore.paymentSettlement.canSettle).toBe(true);
    expect(previewBefore.p101.eligible).toBe(false);
    expect(previewBefore.p101.validationErrors.map((e) => e.code)).toContain("PAYMENT_NOT_CONFIRMED");
    expect(previewBefore.p101.canOverride).toBe(true);

    // Settle via A2 shared server function (paid_outside).
    const settled = Browser.ok(
      await admin.browser.mutate<{ invoicePublicId: string; invoiceNumber: string; paymentState: string }>(
        "compliance.invoices.admin.settleOrderPayment",
        {
          orderPublicId: created.publicId,
          settlement: "paid_outside",
          method: "check",
          reference: "CHK-286",
          idempotencyKey: key("settle_chk"),
        },
      ),
    );
    expect(settled.paymentState).toBe("paid");
    expect(settled.invoiceNumber).toBeTruthy();

    // Calling settleOrderPayment again is refused.
    const dup = await admin.browser.mutate("compliance.invoices.admin.settleOrderPayment", {
      orderPublicId: created.publicId,
      settlement: "no_charge",
      idempotencyKey: key("settle_dup"),
    });
    expect(dup.error).toBeTruthy();

    // Now P101 is eligible without override.
    const previewAfter = Browser.ok(
      await admin.browser.query<{
        paymentSettlement: { needsSettlement: boolean };
        p101: { eligible: boolean; canOverride: boolean };
      }>("integrations.production.order.preview", { orderPublicId: created.publicId }),
    );
    expect(previewAfter.paymentSettlement.needsSettlement).toBe(false);
    expect(previewAfter.p101.eligible).toBe(true);
    expect(previewAfter.p101.canOverride).toBe(false);
  });

  it("A1: invoice_customer, paid_outside, and no_charge work in one transaction with a shared correlationId; staff without invoices.manage is refused with nothing half-created", async () => {
    const beforeCount = (await sys.t.db.select({ id: orders.id }).from(orders)).length;
    const denied = await staffBrowser.mutate("orders.admin.createForCustomer", {
      customerPublicId: customerPublicId,
      projectName: "Staff Should Not Create Half Order",
      items: [{ productPublicId: pricedProductId, quantity: 1 }],
      idempotencyKey: key("staff_denied"),
      paymentChoice: "paid_outside",
      paymentMethod: "cash",
    });
    expect(denied.error).toBeTruthy();
    const afterCount = (await sys.t.db.select({ id: orders.id }).from(orders)).length;
    expect(afterCount).toBe(beforeCount);

    const invoiced = Browser.ok(
      await admin.browser.mutate<{ publicId: string; invoicePublicId?: string; invoiceNumber?: string }>(
        "orders.admin.createForCustomer",
        {
          customerPublicId: customerPublicId,
          projectName: "Invoiced Order",
          items: [{ productPublicId: pricedProductId, quantity: 1 }],
          idempotencyKey: key("invoice_cust"),
          paymentChoice: "invoice_customer",
        },
      ),
    );
    expect(invoiced.invoicePublicId).toBeTruthy();
    const invPreview = Browser.ok(
      await admin.browser.query<{
        paymentSettlement: { needsSettlement: boolean; existingInvoicePublicId: string | null };
      }>("integrations.production.order.preview", { orderPublicId: invoiced.publicId }),
    );
    expect(invPreview.paymentSettlement.needsSettlement).toBe(false);
    expect(invPreview.paymentSettlement.existingInvoicePublicId).toBe(invoiced.invoicePublicId);

    const paidOutside = Browser.ok(
      await admin.browser.mutate<{ publicId: string; invoicePublicId?: string }>(
        "orders.admin.createForCustomer",
        {
          customerPublicId: customerPublicId,
          projectName: "Paid Outside Order",
          items: [{ productPublicId: pricedProductId, quantity: 1 }],
          idempotencyKey: key("paid_out"),
          paymentChoice: "paid_outside",
          paymentMethod: "bank_transfer",
          paymentReference: "WIRE-286",
        },
      ),
    );
    const [paidRow] = await sys.t.db
      .select({ paymentState: orders.paymentState })
      .from(orders)
      .where(eq(orders.publicId, paidOutside.publicId))
      .limit(1);
    expect(paidRow?.paymentState).toBe("paid");

    const [orderCreatedAudit] = await sys.t.db
      .select({ correlationId: auditEvents.correlationId })
      .from(auditEvents)
      .where(and(eq(auditEvents.resourcePublicId, paidOutside.publicId), eq(auditEvents.eventName, "order.created")))
      .limit(1);
    expect(orderCreatedAudit?.correlationId).toBeTruthy();
    const correlated = await sys.t.db
      .select({ eventName: auditEvents.eventName })
      .from(auditEvents)
      .where(eq(auditEvents.correlationId, orderCreatedAudit!.correlationId!));
    const names = correlated.map((e) => e.eventName);
    expect(names).toContain("order.created");
    expect(names).toContain("invoice.created");
    expect(names).toContain("invoice.issued");
    expect(names).toContain("invoice.payment.recorded");

    const waived = Browser.ok(
      await admin.browser.mutate<{ publicId: string; invoicePublicId?: string }>(
        "orders.admin.createForCustomer",
        {
          customerPublicId: customerPublicId,
          projectName: "No Charge Order",
          items: [{ productPublicId: pricedProductId, quantity: 1 }],
          idempotencyKey: key("no_charge"),
          paymentChoice: "no_charge",
        },
      ),
    );
    const [waivedRow] = await sys.t.db
      .select({ paymentState: orders.paymentState })
      .from(orders)
      .where(eq(orders.publicId, waived.publicId))
      .limit(1);
    expect(waivedRow?.paymentState).toBe("paid");
  });

  it("A3: $0 order (paymentState === not_required) passes P101 payment check in both workflow shapes (including before a payment phase)", async () => {
    const freeOrder = Browser.ok(
      await admin.browser.mutate<{ publicId: string }>("orders.admin.createForCustomer", {
        customerPublicId: customerPublicId,
        projectName: "Zero Total Order",
        items: [{ productPublicId: freeProductId, quantity: 1 }],
        idempotencyKey: key("free_order"),
      }),
    );

    const [row] = await sys.t.db
      .select({ paymentState: orders.paymentState })
      .from(orders)
      .where(eq(orders.publicId, freeOrder.publicId))
      .limit(1);
    expect(row?.paymentState).toBe("not_required");

    const preview = Browser.ok(
      await admin.browser.query<{
        p101: { eligible: boolean; validationErrors: { code: string }[] };
      }>("integrations.production.order.preview", { orderPublicId: freeOrder.publicId }),
    );
    expect(preview.p101.validationErrors.map((e) => e.code)).not.toContain("PAYMENT_NOT_CONFIRMED");
    expect(preview.p101.eligible).toBe(true);
  });

  it("A4: P101 & P201 override allowlist, encrypted reason (admin-only), OVERRIDE_NOT_NEEDED refusal, non-overridable checks, and safe audit", async () => {
    Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret));
    const unpaid = Browser.ok(
      await admin.browser.mutate<{ publicId: string }>("orders.admin.createForCustomer", {
        customerPublicId: customerPublicId,
        projectName: "Override Test Order",
        items: [{ productPublicId: pricedProductId, quantity: 1 }],
        idempotencyKey: key("override_order"),
      }),
    );

    const secretReason = "VIP enterprise contract approved by finance lead — invoice follows";

    const staffTry = await staffBrowser.mutate("integrations.production.order.startWithOverride", {
      orderPublicId: unpaid.publicId,
      phase: "P101",
      confirmation: "OVERRIDE",
      reason: secretReason,
    });
    expect(staffTry.error).toBeTruthy();

    const p201Early = await admin.browser.mutate("integrations.production.order.startWithOverride", {
      orderPublicId: unpaid.publicId,
      phase: "P201",
      confirmation: "OVERRIDE",
      reason: secretReason,
      phase1ArtifactsConfirmed: true,
    });
    expect(p201Early.error).toBeTruthy();

    const p101Run = Browser.ok(
      await admin.browser.mutate<{
        publicId: string;
        override: { checks: { code: string; label: string }[]; reason: string | null } | null;
      }>("integrations.production.order.startWithOverride", {
        orderPublicId: unpaid.publicId,
        phase: "P101",
        confirmation: "OVERRIDE",
        reason: secretReason,
      }),
    );
    expect(p101Run.override?.checks).toEqual([
      { code: "PAYMENT_NOT_CONFIRMED", label: "Payment not confirmed" },
    ]);
    expect(p101Run.override?.reason).toBe(secretReason);

    const [dbRow] = await sys.t.db
      .select({
        overrideReasonEnc: integrationProductionDispatches.overrideReasonEnc,
        overrideChecks: integrationProductionDispatches.overrideChecks,
      })
      .from(integrationProductionDispatches)
      .where(eq(integrationProductionDispatches.publicId, p101Run.publicId))
      .limit(1);
    expect(dbRow?.overrideReasonEnc).toBeTruthy();
    expect(dbRow?.overrideReasonEnc).not.toContain(secretReason);

    const adminHistory = Browser.ok(
      await admin.browser.query<{ items: { publicId: string; override: { reason: string | null } | null }[] }>(
        "integrations.production.order.history",
        { orderPublicId: unpaid.publicId },
      ),
    );
    expect(adminHistory.items[0]?.override?.reason).toBe(secretReason);

    const staffHistory = Browser.ok(
      await staffBrowser.query<{
        items: { publicId: string; override: { reason: string | null; checks: { label: string }[] } | null }[];
      }>("integrations.production.order.history", { orderPublicId: unpaid.publicId }),
    );
    expect(staffHistory.items[0]?.override?.checks[0]?.label).toBe("Payment not confirmed");
    expect(staffHistory.items[0]?.override?.reason).toBeNull();

    const auditRows = await sys.t.db
      .select({ eventName: auditEvents.eventName, attributes: auditEvents.attributes })
      .from(auditEvents)
      .where(eq(auditEvents.resourcePublicId, p101Run.publicId));
    const startedAudit = auditRows.find((r) => r.eventName === "integration.production.override_started");
    expect(startedAudit).toBeTruthy();
    expect(JSON.stringify(startedAudit?.attributes)).toContain("PAYMENT_NOT_CONFIRMED");
    expect(JSON.stringify(startedAudit?.attributes)).not.toContain(secretReason);

    await sys.t.db
      .update(integrationProductionDispatches)
      .set({ state: "delivered", deliveredAt: new Date() })
      .where(eq(integrationProductionDispatches.publicId, p101Run.publicId));

    const p201Unconfirmed = await admin.browser.mutate("integrations.production.order.startWithOverride", {
      orderPublicId: unpaid.publicId,
      phase: "P201",
      confirmation: "OVERRIDE",
      reason: "Intake verified offline by lead engineer",
      phase1ArtifactsConfirmed: false,
    });
    expect(p201Unconfirmed.error).toBeTruthy();

    const p201Run = Browser.ok(
      await admin.browser.mutate<{
        publicId: string;
        override: { checks: { code: string; label: string }[] } | null;
      }>("integrations.production.order.startWithOverride", {
        orderPublicId: unpaid.publicId,
        phase: "P201",
        confirmation: "OVERRIDE",
        reason: "Intake verified offline by lead engineer",
        phase1ArtifactsConfirmed: true,
      }),
    );
    expect(p201Run.override?.checks).toEqual([
      { code: "PHASE1_INTAKE_NOT_LOCKED", label: "Phase 1 intake not locked" },
    ]);

    const freeOrder = Browser.ok(
      await admin.browser.mutate<{ publicId: string }>("orders.admin.createForCustomer", {
        customerPublicId: customerPublicId,
        projectName: "No Override Needed Order",
        items: [{ productPublicId: freeProductId, quantity: 1 }],
        idempotencyKey: key("no_override_needed"),
      }),
    );
    const notNeeded = await admin.browser.mutate("integrations.production.order.startWithOverride", {
      orderPublicId: freeOrder.publicId,
      phase: "P101",
      confirmation: "OVERRIDE",
      reason: "Should be refused because nothing failed",
    });
    expect(notNeeded.error).toBeTruthy();
    const refusalAudits = await sys.t.db
      .select({ eventName: auditEvents.eventName, reasonCode: auditEvents.reasonCode })
      .from(auditEvents)
      .where(eq(auditEvents.resourcePublicId, freeOrder.publicId));
    expect(
      refusalAudits.some(
        (r) => r.eventName === "integration.production.override_refused" && r.reasonCode === "OVERRIDE_NOT_NEEDED",
      ),
    ).toBe(true);
  });

  it("A3 (second workflow shape): $0 order also passes P101 payment check on a workflow without a payment phase", async () => {
    const draft = Browser.ok(
      await admin.browser.mutate<{ publicId: string; version: number }>("orders.admin.workflows.drafts.create", {
        from: "standard",
        workflowKey: "no_payment_phase",
        name: "No Payment Phase Workflow",
      }),
    );
    Browser.ok(
      await admin.browser.mutate("orders.admin.workflows.drafts.publish", {
        draftId: draft.publicId,
        expectedVersion: draft.version ?? 1,
        makeDefault: true,
        changeNote: "Test workflow without payment phase",
      }),
    );

    const freeOrder = Browser.ok(
      await admin.browser.mutate<{ publicId: string }>("orders.admin.createForCustomer", {
        customerPublicId: customerPublicId,
        projectName: "Zero Total No Payment Phase",
        items: [{ productPublicId: freeProductId, quantity: 1 }],
        idempotencyKey: key("free_no_pay_phase"),
      }),
    );

    const preview = Browser.ok(
      await admin.browser.query<{
        p101: { eligible: boolean; validationErrors: { code: string }[] };
      }>("integrations.production.order.preview", { orderPublicId: freeOrder.publicId }),
    );
    expect(preview.p101.validationErrors.map((e) => e.code)).not.toContain("PAYMENT_NOT_CONFIRMED");
    expect(preview.p101.eligible).toBe(true);
  });

  it("C4: invoice_customer queues invoice-issued notice and e-mail; paid_outside and no_charge suppress both and audit customer_notice", async () => {
    Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret));

    const invoiced = Browser.ok(
      await admin.browser.mutate<{ publicId: string }>("orders.admin.createForCustomer", {
        customerPublicId,
        projectName: "C4 Invoiced Order",
        items: [{ productPublicId: pricedProductId, quantity: 1 }],
        paymentChoice: "invoice_customer",
        idempotencyKey: key("c4_invoiced"),
      }),
    );
    const paidOutside = Browser.ok(
      await admin.browser.mutate<{ publicId: string }>("orders.admin.createForCustomer", {
        customerPublicId,
        projectName: "C4 Paid Outside Order",
        items: [{ productPublicId: pricedProductId, quantity: 1 }],
        paymentChoice: "paid_outside",
        paymentMethod: "check",
        paymentReference: "CHK-C4",
        idempotencyKey: key("c4_paid_outside"),
      }),
    );
    const waived = Browser.ok(
      await admin.browser.mutate<{ publicId: string }>("orders.admin.createForCustomer", {
        customerPublicId,
        projectName: "C4 No Charge Order",
        items: [{ productPublicId: pricedProductId, quantity: 1 }],
        paymentChoice: "no_charge",
        idempotencyKey: key("c4_no_charge"),
      }),
    );

    const lookupNoticeState = async (orderPublicId: string) => {
      const [inv] = await sys.t.db
        .select({ id: complianceInvoices.id, publicId: complianceInvoices.publicId, orderId: complianceInvoices.orderId })
        .from(complianceInvoices)
        .where(eq(complianceInvoices.orderPublicId, orderPublicId))
        .limit(1);
      expect(inv).toBeTruthy();

      const mails = await sys.t.db
        .select({ template: mailOutbox.template })
        .from(mailOutbox)
        .where(eq(mailOutbox.orderId, inv!.orderId));

      const notifs = await sys.t.db
        .select({ kind: engagementNotifications.kind, link: engagementNotifications.link })
        .from(engagementNotifications)
        .where(eq(engagementNotifications.link, `/invoices/${inv!.publicId}`));

      const audits = await sys.t.db
        .select({ eventName: auditEvents.eventName, attributes: auditEvents.attributes })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.resourcePublicId, inv!.publicId),
            eq(auditEvents.eventName, "invoice.issued"),
          ),
        );

      const countMail = (tpl: string) => mails.filter((m) => m.template === tpl).length;
      const countNotif = (kind: string) => notifs.filter((n) => n.kind === kind).length;

      return {
        issuedMailCount: countMail("compliance.invoice_issued"),
        issuedNotifCount: countNotif("order.invoice_issued"),
        paidMailCount: countMail("compliance.invoice_paid"),
        paidNotifCount: countNotif("order.invoice_paid"),
        receiptMailCount: countMail("payment_receipt"),
        issuedAuditAttrs: (audits[0]?.attributes ?? {}) as Record<string, unknown>,
      };
    };

    const invState = await lookupNoticeState(invoiced.publicId);
    expect(invState.issuedMailCount).toBe(1);
    expect(invState.issuedNotifCount).toBe(1);
    expect(invState.paidMailCount).toBe(0);
    expect(invState.paidNotifCount).toBe(0);
    expect(invState.receiptMailCount).toBe(0);
    expect(invState.issuedAuditAttrs.customer_notice).toBeUndefined();

    const paidState = await lookupNoticeState(paidOutside.publicId);
    expect(paidState.issuedMailCount).toBe(0);
    expect(paidState.issuedNotifCount).toBe(0);
    expect(paidState.paidMailCount).toBe(1);
    expect(paidState.paidNotifCount).toBe(1);
    expect(paidState.receiptMailCount).toBe(1);
    expect(paidState.issuedAuditAttrs.customer_notice).toBe("suppressed_settled");

    const waiverState = await lookupNoticeState(waived.publicId);
    expect(waiverState.issuedMailCount).toBe(0);
    expect(waiverState.issuedNotifCount).toBe(0);
    expect(waiverState.paidMailCount).toBe(0);
    expect(waiverState.paidNotifCount).toBe(0);
    expect(waiverState.receiptMailCount).toBe(1);
    expect(waiverState.issuedAuditAttrs.customer_notice).toBe("suppressed_settled");
  });

  it("C5 + C6: settlement quotes default tax rate, refuses ORDER_TOTAL_MISMATCH, and audits invoice.settlement.refused", async () => {
    Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret));

    // Configure non-zero default tax rate (8.25% = 825 bps)
    await sys.container.services.settings.set(INVOICE_DEFAULT_TAX_RATE_BPS.key, 825);
    try {
      const unpaid = Browser.ok(
        await admin.browser.mutate<{ publicId: string }>("orders.admin.createForCustomer", {
          customerPublicId,
          projectName: "C5 Taxed Settlement Order",
          items: [{ productPublicId: pricedProductId, quantity: 1 }],
          paymentChoice: "decide_later",
          idempotencyKey: key("c5_taxed"),
        }),
      );

      const settled = Browser.ok(
        await admin.browser.mutate<{ invoicePublicId: string; paymentState: string }>(
          "compliance.invoices.admin.settleOrderPayment",
          {
            orderPublicId: unpaid.publicId,
            settlement: "paid_outside",
            method: "bank_transfer",
            reference: "WIRE-TAX-825",
            idempotencyKey: key("c5_taxed_settle"),
          },
        ),
      );
      expect(settled.paymentState).toBe("paid");

      const [inv] = await sys.t.db
        .select({
          id: complianceInvoices.id,
          subtotalMinor: complianceInvoices.subtotalMinor,
          taxMinor: complianceInvoices.taxMinor,
          totalMinor: complianceInvoices.totalMinor,
        })
        .from(complianceInvoices)
        .where(eq(complianceInvoices.publicId, settled.invoicePublicId))
        .limit(1);
      expect(inv?.subtotalMinor).toBe(25_000);
      const expectedTax = Math.round((25_000 * 825) / 10_000);
      expect(inv?.taxMinor).toBe(expectedTax);
      expect(inv?.totalMinor).toBe(25_000 + expectedTax);

      const [payment] = await sys.t.db
        .select({ amountMinor: complianceInvoicePayments.amountMinor })
        .from(complianceInvoicePayments)
        .where(eq(complianceInvoicePayments.invoiceId, inv!.id))
        .limit(1);
      expect(payment?.amountMinor).toBe(25_000 + expectedTax);

      // C6: settling an already-settled order refuses and records invoice.settlement.refused with reasonCode
      const secondTry = await admin.browser.mutate("compliance.invoices.admin.settleOrderPayment", {
        orderPublicId: unpaid.publicId,
        settlement: "invoice_customer",
        idempotencyKey: key("c6_already_settled"),
      });
      expect(secondTry.error).toBeTruthy();

      const settledRefusals = await sys.t.db
        .select({
          eventName: auditEvents.eventName,
          reasonCode: auditEvents.reasonCode,
          attributes: auditEvents.attributes,
        })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.resourcePublicId, unpaid.publicId),
            eq(auditEvents.eventName, "invoice.settlement.refused"),
          ),
        );
      expect(
        settledRefusals.some(
          (r) =>
            r.reasonCode === "ORDER_PAYMENT_ALREADY_SETTLED" &&
            (r.attributes as Record<string, unknown>).reason_code === "ORDER_PAYMENT_ALREADY_SETTLED",
        ),
      ).toBe(true);

      // C5 + C6: corrupted line-item / order total mismatch refuses with ORDER_TOTAL_MISMATCH, creates no invoice, and audits refusal
      const mismatchOrder = Browser.ok(
        await admin.browser.mutate<{ publicId: string }>("orders.admin.createForCustomer", {
          customerPublicId,
          projectName: "C5 Total Mismatch Order",
          items: [{ productPublicId: pricedProductId, quantity: 1 }],
          paymentChoice: "decide_later",
          idempotencyKey: key("c5_mismatch"),
        }),
      );
      await sys.t.db
        .update(orders)
        .set({ totalMinor: 12_345 })
        .where(eq(orders.publicId, mismatchOrder.publicId));

      const mismatchRes = await admin.browser.mutate("compliance.invoices.admin.settleOrderPayment", {
        orderPublicId: mismatchOrder.publicId,
        settlement: "invoice_customer",
        idempotencyKey: key("c5_mismatch_settle"),
      });
      expect(mismatchRes.error).toBeTruthy();

      const mismatchInvoices = await sys.t.db
        .select({ id: complianceInvoices.id })
        .from(complianceInvoices)
        .where(eq(complianceInvoices.orderPublicId, mismatchOrder.publicId));
      expect(mismatchInvoices).toHaveLength(0);

      const mismatchAudits = await sys.t.db
        .select({ eventName: auditEvents.eventName, reasonCode: auditEvents.reasonCode })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.resourcePublicId, mismatchOrder.publicId),
            eq(auditEvents.eventName, "invoice.settlement.refused"),
          ),
        );
      expect(mismatchAudits.some((r) => r.reasonCode === "ORDER_TOTAL_MISMATCH")).toBe(true);
    } finally {
      await sys.container.services.settings.set(INVOICE_DEFAULT_TAX_RATE_BPS.key, 0);
    }
  });

  it("C1: stale step-up returns STEP_UP_REQUIRED on both createForCustomer (non-decide_later) and settleOrderPayment and creates nothing", async () => {
    // First create an unpaid order while step-up is fresh
    Browser.ok(await stepUp(sys, admin.browser, admin.password, admin.secret));
    const unpaid = Browser.ok(
      await admin.browser.mutate<{ publicId: string }>("orders.admin.createForCustomer", {
        customerPublicId,
        projectName: "C1 Stale StepUp Target",
        items: [{ productPublicId: pricedProductId, quantity: 1 }],
        paymentChoice: "decide_later",
        idempotencyKey: key("c1_target"),
      }),
    );

    // Advance clock past STEP_UP_MAX_AGE_MS (10 minutes) while keeping the session alive
    sys.clock.advance(11 * 60 * 1000);

    const beforeOrders = await sys.t.db.select({ id: orders.id }).from(orders);
    const beforeInvoices = await sys.t.db.select({ id: complianceInvoices.id }).from(complianceInvoices);

    const createStale = await admin.browser.mutate("orders.admin.createForCustomer", {
      customerPublicId,
      projectName: "C1 Should Not Exist",
      items: [{ productPublicId: pricedProductId, quantity: 1 }],
      paymentChoice: "invoice_customer",
      idempotencyKey: key("c1_stale_create"),
    });
    expect(createStale.error).toBeTruthy();
    expect(JSON.stringify(createStale.error)).toContain("STEP_UP_REQUIRED");

    const settleStale = await admin.browser.mutate("compliance.invoices.admin.settleOrderPayment", {
      orderPublicId: unpaid.publicId,
      settlement: "no_charge",
      idempotencyKey: key("c1_stale_settle"),
    });
    expect(settleStale.error).toBeTruthy();
    expect(JSON.stringify(settleStale.error)).toContain("STEP_UP_REQUIRED");

    const afterOrders = await sys.t.db.select({ id: orders.id }).from(orders);
    const afterInvoices = await sys.t.db.select({ id: complianceInvoices.id }).from(complianceInvoices);
    expect(afterOrders).toHaveLength(beforeOrders.length);
    expect(afterInvoices).toHaveLength(beforeInvoices.length);
  });
});
