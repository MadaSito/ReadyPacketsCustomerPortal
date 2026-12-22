import { EMAIL_CODE_MAIL_TEMPLATE } from "../../../shared/emailCodeMail.js";
import type { Mailer, MailTemplate } from "../../core/types.js";
import {
  escapeHtmlText, isMailUrlVariable, parseAllowedTemplateUrl, renderMailTemplateVersion, resolveMailPathVariables,
} from "./sanitizer.js";
import type { MailTemplateCategory, MailTemplateVariableSpec } from "./schema.js";

export interface SystemMailTemplateMetadata {
  templateKey: string;
  name: string;
  description: string;
  category: MailTemplateCategory;
  declaredVars: MailTemplateVariableSpec[];
  defaultSubject: string;
  defaultBodyText: string;
  defaultBodyHtml: string;
}

interface CatalogueSeed {
  name: string;
  description: string;
  category: MailTemplateCategory;
  requiredVars?: readonly string[];
  varLabels?: Readonly<Record<string, string>>;
  sampleValues?: Readonly<Record<string, string>>;
  subjectTemplate?: string;
  textTemplate?: string;
  htmlTemplate?: string;
}

const DEFAULT_VAR_LABELS: Readonly<Record<string, { label: string; sample: string }>> = {
  name: { label: "Recipient name", sample: "Zeus" },
  recipient_name: { label: "Recipient greeting name", sample: "Zeus" },
  link: { label: "Action or portal URL", sample: "https://portal.readypackets.example/orders/01J9EXAMPLE00000000000000" },
  signInLink: { label: "Sign-in URL", sample: "https://portal.readypackets.example/sign-in" },
  resetLink: { label: "Password reset URL", sample: "https://portal.readypackets.example/forgot-password" },
  reference: { label: "Order reference", sample: "RP-A1B2-ZEUGRE-ICEQUE-001" },
  orderReference: { label: "Order reference", sample: "RP-A1B2-ZEUGRE-ICEQUE-001" },
  order_reference: { label: "Order reference", sample: "RP-A1B2-ZEUGRE-ICEQUE-001" },
  projectName: { label: "Project", sample: "Acme Formation Packet" },
  statusLabel: { label: "Order status", sample: "In review" },
  questionnaireTitle: { label: "Questionnaire title", sample: "Entity Onboarding Questionnaire" },
  portalPath: { label: "Portal path", sample: "/orders/01J9EXAMPLE00000000000000" },
  portalUrl: { label: "Portal URL", sample: "https://portal.readypackets.example/policies" },
  invoiceNumber: { label: "Invoice number", sample: "INV-2026-0088" },
  ticketNumber: { label: "Support ticket number", sample: "TKT-2026-0031" },
  eventLabel: { label: "Ticket update summary", sample: "Staff reply posted" },
  title: { label: "Notification title", sample: "Deliverable ready for review" },
  windowLabel: { label: "Maintenance window", sample: "Sunday 02:00–03:00 UTC" },
  summary: { label: "Maintenance summary", sample: "Scheduled database and security maintenance" },
};

/**
 * Increment 17 (R4): built-in templates that are locked in the Template Centre. They always render from the built-in
 * registration (inside the standard branding wrapper, which follows the global branding setting); published
 * overrides are ignored; they cannot be edited, published, restored, previewed with supplied values, test-sent, or
 * picked by automations. Missing built-in -> the jobs module fails closed.
 */
export type MailTemplateLockReason = "security_code";
const LOCKED_MAIL_TEMPLATES: ReadonlyMap<string, MailTemplateLockReason> = new Map([
  [EMAIL_CODE_MAIL_TEMPLATE, "security_code"],
]);
export function mailTemplateLockReason(key: string): MailTemplateLockReason | null {
  return LOCKED_MAIL_TEMPLATES.get(key) ?? null;
}
export function isLockedMailTemplate(key: string): boolean {
  return LOCKED_MAIL_TEMPLATES.has(key);
}

export function getShippedSecurityMailOrigin(key: string, origin: string): string | undefined {
  return key === "auth.verify_email" || key === "auth.invitation" || key === "auth.password_reset"
    || key === "auth.admin_set_password" || key === "auth.account_exists"
    ? new URL(origin).origin : undefined;
}

/** Refresh shipped previews without changing published template contracts or custom samples. */
export function systemOrderReferenceSamples(vars: MailTemplateVariableSpec[]): MailTemplateVariableSpec[] {
  return vars.map((spec) => spec.name === "reference" || spec.name === "orderReference" || spec.name === "order_reference"
    ? { ...spec, sampleValue: DEFAULT_VAR_LABELS[spec.name]!.sample } : spec);
}

const KNOWN_SYSTEM_SEEDS: Readonly<Record<string, CatalogueSeed>> = {
  "referrals.invite_friend": {
    name: "Referral invitation",
    description: "A customer shares their ReadyPackets referral.",
    category: "operations",
    htmlTemplate: '<p>{{senderName}} shared a ReadyPackets referral link with you.</p><p><a href="{{referralLink}}" data-rp-button="primary">Create your account</a></p><p>Referral code: {{referralCode}}</p><p>If you did not expect this invitation, you can ignore it. ReadyPackets will never ask for your password by e-mail.</p>',
  },
  policy_update_notice: {
    name: "Policy update notice",
    description: "Notifies an account holder of a policy update.",
    category: "operations",
    htmlTemplate: '<p>Policy update: <strong>{{policyTitle}}</strong></p><p>{{summary}}</p><p><a href="{{portalUrl}}" data-rp-button="primary">Review updated policy</a></p>',
  },
  policy_enforcement_warning: {
    name: "Policy acceptance warning",
    description: "Reminds an account holder to accept an updated policy.",
    category: "operations",
    htmlTemplate: '<p>Policy: <strong>{{policyTitle}}</strong><br>Deadline: {{deadline}}</p><p>{{warningText}}</p><p><a href="{{portalUrl}}" data-rp-button="primary">Review and accept policy</a></p>',
  },
  payment_receipt: {
    name: "Payment receipt",
    description: "Sent to the verified order owner. Order and project details are added automatically when available.",
    category: "orders",
    requiredVars: ["receiptNumber"],
    textTemplate: "Thank you for your payment. Your ReadyPackets payment receipt number is {{receiptNumber}}.",
  },
  "auth.verify_email": {
    name: "Registration & e-mail verification",
    description: "Sent when a new account registers and must confirm control of its e-mail address.",
    category: "auth",
    requiredVars: ["link"],
    subjectTemplate: "Confirm your ReadyPackets e-mail address",
    textTemplate:
      "Hello {{name}},\n\nConfirm your e-mail address to finish setting up your ReadyPackets account:\n\n{{link}}\n\nThis link works once and expires in 24 hours.\n\nIf you did not expect this message, you can ignore it. ReadyPackets will never ask for your password by e-mail.",
    htmlTemplate:
      '<p>Hello {{name}},</p><p>Confirm your e-mail address to finish setting up your ReadyPackets account:</p><p><a href="{{link}}" data-rp-button="primary" rel="noopener noreferrer">Confirm e-mail address</a></p><p>This link works once and expires in 24 hours.</p><p>If you did not expect this message, you can ignore it. ReadyPackets will never ask for your password by e-mail.</p>',
  },
  "auth.account_exists": {
    name: "Existing account registration notice",
    description: "Sent privately when someone attempts registration with an already-registered e-mail address.",
    category: "auth",
    requiredVars: ["signInLink", "resetLink"],
    subjectTemplate: "Someone tried to create a ReadyPackets account with your e-mail",
    textTemplate:
      "An account already exists for this e-mail address. Sign in here:\n\n{{signInLink}}\n\nForgot your password? Reset it here:\n\n{{resetLink}}\n\nIf you did not expect this message, you can ignore it. ReadyPackets will never ask for your password by e-mail.",
    htmlTemplate:
      '<p>An account already exists for this e-mail address.</p><p><a href="{{signInLink}}" data-rp-button="primary" rel="noopener noreferrer">Sign in to ReadyPackets</a></p><p>Forgot your password? <a href="{{resetLink}}" rel="noopener noreferrer">Reset your password</a>.</p><p>If you did not expect this message, you can ignore it. ReadyPackets will never ask for your password by e-mail.</p>',
  },
  "auth.password_reset": {
    name: "Password reset",
    description: "Delivers a single-use 30-minute password reset link.",
    category: "auth",
    requiredVars: ["link"],
    subjectTemplate: "Reset your ReadyPackets password",
    textTemplate:
      "Use this link to choose a new password:\n\n{{link}}\n\nThis link works once and expires in 30 minutes. All signed-in sessions will be signed out.\n\nIf you did not expect this message, you can ignore it. ReadyPackets will never ask for your password by e-mail.",
    htmlTemplate:
      '<p>Use this link to choose a new password:</p><p><a href="{{link}}" data-rp-button="primary" rel="noopener noreferrer">Reset password</a></p><p>This link works once and expires in 30 minutes. All signed-in sessions will be signed out.</p><p>If you did not expect this message, you can ignore it. ReadyPackets will never ask for your password by e-mail.</p>',
  },
  "auth.invitation": {
    name: "Account invitation & activation",
    description: "Invites a user to activate their ReadyPackets portal account and enrol two-step verification.",
    category: "auth",
    requiredVars: ["link"],
    subjectTemplate: "You have been invited to ReadyPackets",
    textTemplate:
      "Hello {{name}},\n\nAn account has been created for you on the ReadyPackets portal. Activate it and choose your password here:\n\n{{link}}\n\nThis link works once and expires in 72 hours. You will set up two-step verification after activation.\n\nIf you did not expect this message, you can ignore it. ReadyPackets will never ask for your password by e-mail.",
    htmlTemplate:
      '<p>Hello {{name}},</p><p>An account has been created for you on the ReadyPackets portal. Activate it and choose your password below:</p><p><a href="{{link}}" data-rp-button="primary" rel="noopener noreferrer">Activate account</a></p><p>This link works once and expires in 72 hours. You will set up two-step verification after activation.</p><p>If you did not expect this message, you can ignore it. ReadyPackets will never ask for your password by e-mail.</p>',
  },
  "auth.admin_set_password": {
    name: "Administrator-initiated password reset",
    description: "Sent when an administrator resets a user's password and issues a one-time setup link.",
    category: "auth",
    requiredVars: ["link"],
    subjectTemplate: "Set a new ReadyPackets password",
    textTemplate:
      "An administrator has reset your password. Choose a new password here:\n\n{{link}}\n\nThis link works once and expires in 24 hours. Your previous password no longer works.\n\nIf you did not expect this message, you can ignore it. ReadyPackets will never ask for your password by e-mail.",
    htmlTemplate:
      '<p>An administrator has reset your password. Choose a new password below:</p><p><a href="{{link}}" data-rp-button="primary" rel="noopener noreferrer">Choose new password</a></p><p>This link works once and expires in 24 hours. Your previous password no longer works.</p>',
  },
  [EMAIL_CODE_MAIL_TEMPLATE]: {
    name: "Sign-in verification code (locked)",
    description:
      "One-time sign-in and step-up code for accounts set to e-mail codes. Security mail: always sent from the built-in text; it cannot be customised, previewed with real values or test-sent.",
    category: "auth",
    requiredVars: ["name", "code", "minutes"],
    varLabels: { name: "Recipient name", code: "One-time code", minutes: "Minutes until it expires" },
    // Never a digit string: a code-shaped sample must not appear in a catalogue view, preview or snapshot.
    sampleValues: { name: "Zeus", code: "[one-time code]", minutes: "10" },
    subjectTemplate: "Your ReadyPackets sign-in code",
    textTemplate:
      "Hello {{name}},\n\nYour ReadyPackets verification code is: {{code}}\n\nIt expires in {{minutes}} minutes and works once.\n\nIf you did not try to sign in, change your password.\n\nReadyPackets staff will never ask for this code.",
    htmlTemplate:
      "<p>Hello {{name}},</p><p>Your ReadyPackets verification code is:</p><p><strong>{{code}}</strong></p><p>It expires in {{minutes}} minutes and works once.</p><p><strong>If you did not try to sign in, change your password.</strong></p><p>ReadyPackets staff will never ask for this code.</p>",
  },
  "auth.password_changed": {
    name: "Password changed confirmation",
    description: "Security confirmation sent immediately after an account password is changed.",
    category: "auth",
    requiredVars: [],
    subjectTemplate: "Your ReadyPackets password was changed",
    textTemplate:
      "The password for your ReadyPackets account was just changed and other sessions were signed out. If this was not you, reset your password immediately and contact support.\n\nIf you did not expect this message, you can ignore it. ReadyPackets will never ask for your password by e-mail.",
    htmlTemplate:
      "<p>The password for your ReadyPackets account was just changed and other sessions were signed out.</p><p><strong>If this was not you, reset your password immediately and contact support.</strong></p>",
  },
  "auth.mfa_method_chosen": {
    name: "Two-step verification set up",
    description: "Security notice sent when a customer's first sign-in records the verification method they chose.",
    category: "auth",
    requiredVars: ["method"],
    sampleValues: { method: "an authenticator app" },
    subjectTemplate: "Two-step verification is set up for your ReadyPackets account",
    textTemplate:
      "Two-step verification is now set up for your account: {{method}}. If this was not you, reset your password and contact support.\n\nIf you did not expect this message, you can ignore it. ReadyPackets will never ask for your password by e-mail.",
    htmlTemplate:
      "<p>Two-step verification is now set up for your account: {{method}}.</p><p><strong>If this was not you, reset your password and contact support.</strong></p>",
  },
  "auth.mfa_method_changed": {
    name: "Verification method changed",
    description: "Security notice sent when a customer changes how they verify their sign-in.",
    category: "auth",
    requiredVars: ["method", "removed"],
    sampleValues: { method: "e-mail codes", removed: " Your authenticator app, passkeys and recovery codes were removed." },
    subjectTemplate: "You changed how you verify your ReadyPackets sign-in",
    textTemplate:
      "You changed how you verify your sign-in. You now use {{method}}.{{removed}} If this was not you, reset your password and contact support.\n\nIf you did not expect this message, you can ignore it. ReadyPackets will never ask for your password by e-mail.",
    htmlTemplate:
      "<p>You changed how you verify your sign-in. You now use {{method}}.{{removed}}</p><p><strong>If this was not you, reset your password and contact support.</strong></p>",
  },
  "orders.confirmed": {
    name: "Order confirmation",
    description: "Confirms that a new order has been placed and provides a portal link.",
    category: "orders",
    requiredVars: ["reference", "link"],
    subjectTemplate: "Order {{reference}} received",
    textTemplate:
      "Thank you. Your ReadyPackets order {{reference}} has been received.\n\nSign in to track progress and complete any intake items: {{link}}",
    htmlTemplate:
      '<p>Thank you. Your ReadyPackets order <strong>{{reference}}</strong> has been received.</p><p><a href="{{link}}" data-rp-button="primary" rel="noopener noreferrer">View order</a></p>',
  },
  "orders.phase_update": {
    name: "Order phase update",
    description: "A neutral notification for the customer to sign in and review their order.",
    category: "orders",
    requiredVars: ["reference", "link"],
    subjectTemplate: "An update to your ReadyPackets order",
    textTemplate: "There is an update to order {{reference}}.\n\nSign in to review your order:\n{{link}}",
    htmlTemplate: '<p>There is an update to order <strong>{{reference}}</strong>.</p><p><a href="{{link}}" data-rp-button="primary" rel="noopener noreferrer">Review your order</a></p>',
  },
  "orders.status_changed": {
    name: "Order status change",
    description: "Notifies an order owner when their order moves to a new customer-visible workflow status.",
    category: "orders",
    requiredVars: ["reference", "statusLabel", "link"],
    subjectTemplate: "Order {{reference}}: {{statusLabel}}",
    textTemplate:
      'The status of your ReadyPackets order {{reference}} is now "{{statusLabel}}".\n\nSign in to view the details: {{link}}\n\nYou are receiving this message because you own or have access to this order.',
    htmlTemplate:
      '<p>The status of your ReadyPackets order <strong>{{reference}}</strong> is now <strong>{{statusLabel}}</strong>.</p><p><a href="{{link}}" data-rp-button="primary" rel="noopener noreferrer">View order details</a></p><p>You are receiving this message because you own or have access to this order.</p>',
  },
  "orders.share_invited": {
    name: "Order share invitation",
    description: "Sent when an order owner shares access to an order with another user.",
    category: "orders",
    requiredVars: ["reference", "link"],
    subjectTemplate: "You have been invited to order {{reference}}",
    textTemplate:
      "A ReadyPackets customer has shared order {{reference}} with you.\n\nSign in with this e-mail address to accept or decline: {{link}}\n\nIf you were not expecting this invitation you can ignore this message.",
    htmlTemplate:
      '<p>A ReadyPackets customer has shared order <strong>{{reference}}</strong> with you.</p><p><a href="{{link}}" data-rp-button="primary" rel="noopener noreferrer">Review shared order</a></p><p>If you were not expecting this invitation you can ignore this message.</p>',
  },
  "compliance.intake_returned": {
    name: "Intake questionnaire returned for updates",
    description: "Alerts an order owner when staff request updates on an intake questionnaire.",
    category: "compliance",
    requiredVars: ["orderReference", "questionnaireTitle", "portalPath"],
    subjectTemplate: "Action needed: {{questionnaireTitle}} for order {{orderReference}}",
    textTemplate:
      'Your intake submission "{{questionnaireTitle}}" for order {{orderReference}} was returned for updates.\n\nSign in to review staff feedback and submit an updated response: {{portalPath}}\n\nYou are receiving this message because you own or manage this order.',
    htmlTemplate:
      '<p>Your intake submission <strong>{{questionnaireTitle}}</strong> for order <strong>{{orderReference}}</strong> was returned for updates.</p><p><a href="{{portalPath}}" data-rp-button="primary" rel="noopener noreferrer">Review intake feedback</a></p>',
  },
  "compliance.invoice_issued": {
    name: "Invoice issued",
    description: "Notifies an order owner when an invoice is issued and ready in the portal.",
    category: "compliance",
    requiredVars: ["invoiceNumber", "orderReference", "portalPath"],
    subjectTemplate: "Invoice {{invoiceNumber}} issued for order {{orderReference}}",
    textTemplate:
      "Order: {{orderReference}}\nProject: {{projectName}}\n\nInvoice {{invoiceNumber}} has been issued for your ReadyPackets order.\n\nSign in to view or download your invoice PDF: {{portalPath}}\n\nYou are receiving this message because you own this order.",
    htmlTemplate:
      '<p>Order: <strong>{{orderReference}}</strong><br>Project: <strong>{{projectName}}</strong></p><p>Invoice <strong>{{invoiceNumber}}</strong> has been issued for your ReadyPackets order.</p><p><a href="{{portalPath}}" data-rp-button="primary" rel="noopener noreferrer">View invoice</a></p>',
  },
  "compliance.invoice_paid": {
    name: "Invoice receipt (payment recorded)",
    description: "Confirms that payment has been recorded against an invoice.",
    category: "compliance",
    requiredVars: ["invoiceNumber", "orderReference", "portalPath"],
    subjectTemplate: "Payment recorded for invoice {{invoiceNumber}}",
    textTemplate:
      "Order: {{orderReference}}\nProject: {{projectName}}\n\nPayment has been recorded in full for invoice {{invoiceNumber}}.\n\nSign in to download your updated receipt/invoice PDF: {{portalPath}}",
    htmlTemplate:
      '<p>Order: <strong>{{orderReference}}</strong><br>Project: <strong>{{projectName}}</strong></p><p>Payment has been recorded in full for invoice <strong>{{invoiceNumber}}</strong>.</p><p><a href="{{portalPath}}" data-rp-button="primary" rel="noopener noreferrer">Download receipt</a></p>',
  },
  "engagement.order_message_received": {
    name: "Order message notification",
    description: "Alerts a participant that a new message was posted on an order without exposing message text.",
    category: "engagement",
    requiredVars: ["orderReference", "link"],
    subjectTemplate: "You have a new message on order {{orderReference}}",
    textTemplate:
      "You have a new message regarding ReadyPackets order {{orderReference}}.\n\nFor your privacy and security, message content is never included in e-mail notifications.\nSign in to your portal to read and reply: {{link}}",
    htmlTemplate:
      '<p>You have a new message regarding ReadyPackets order <strong>{{orderReference}}</strong>.</p><p>For your privacy and security, message content is never included in e-mail notifications.</p><p><a href="{{link}}" data-rp-button="primary" rel="noopener noreferrer">Read and reply in portal</a></p>',
  },
  "engagement.ticket_updated": {
    name: "Support ticket reply / update",
    description: "Notifies a user of a reply or status change on a support ticket without leaking ticket content.",
    category: "engagement",
    requiredVars: ["ticketNumber", "eventLabel", "link"],
    subjectTemplate: "Support ticket {{ticketNumber}}: {{eventLabel}}",
    textTemplate:
      "There is a new update ({{eventLabel}}) on ReadyPackets support ticket {{ticketNumber}}.\n\nFor your privacy and security, ticket content is never included in e-mail notifications.\nSign in to your portal to view the update: {{link}}",
    htmlTemplate:
      '<p>There is a new update (<strong>{{eventLabel}}</strong>) on ReadyPackets support ticket <strong>{{ticketNumber}}</strong>.</p><p>For your privacy and security, ticket content is never included in e-mail notifications.</p><p><a href="{{link}}" data-rp-button="primary" rel="noopener noreferrer">View support ticket</a></p>',
  },
  "engagement.notification": {
    name: "General portal notification",
    description: "Generic notification e-mail paired with in-app portal alerts.",
    category: "engagement",
    requiredVars: ["title", "link"],
    subjectTemplate: "ReadyPackets notification: {{title}}",
    textTemplate: "{{title}}\n\nSign in to your ReadyPackets portal for details: {{link}}",
    htmlTemplate:
      '<p><strong>{{title}}</strong></p><p><a href="{{link}}" data-rp-button="primary" rel="noopener noreferrer">Open portal</a></p>',
  },
  "platform.maintenance_window": {
    name: "Maintenance window notice",
    description: "Operational notice informing recipients of an upcoming or active maintenance window.",
    category: "operations",
    requiredVars: ["windowLabel", "summary"],
    subjectTemplate: "Scheduled maintenance: {{windowLabel}}",
    textTemplate:
      "ReadyPackets scheduled maintenance window: {{windowLabel}}.\n\nSummary: {{summary}}\n\nPortal link: {{link}}",
    htmlTemplate:
      "<p>ReadyPackets scheduled maintenance window: <strong>{{windowLabel}}</strong>.</p><p>{{summary}}</p><p>Visit <a href=\"{{link}}\" rel=\"noopener noreferrer\">your portal</a> for status updates.</p>",
  },
};

/**
 * Registers shipped system templates (`orders.confirmed`, `platform.maintenance_window`) that do
 * not belong to an earlier module's direct call site so every shipped template in Contract §2.D
 * is backed by a real `mailer.registerTemplate(...)` definition.
 */
export function registerAdditionalShippedMailTemplates(mailer: Mailer, existingKeys: ReadonlySet<string>): void {
  if (!existingKeys.has("orders.confirmed")) {
    mailer.registerTemplate({
      key: "orders.confirmed",
      vars: ["reference", "link"],
      subject: (v) => `Order ${String(v.reference ?? "")} received`,
      text: (v) =>
        [
          `Thank you. Your ReadyPackets order ${String(v.reference ?? "")} has been received.`,
          "",
          `Sign in to track progress and complete any intake items: ${String(v.link ?? "")}`,
        ].join("\n"),
    });
  }
  if (!existingKeys.has("platform.maintenance_window")) {
    mailer.registerTemplate({
      key: "platform.maintenance_window",
      vars: ["windowLabel", "summary", "link"],
      subject: (v) => `Scheduled maintenance: ${String(v.windowLabel ?? "")}`,
      text: (v) =>
        [
          `ReadyPackets scheduled maintenance window: ${String(v.windowLabel ?? "")}.`,
          "",
          `Summary: ${String(v.summary ?? "")}`,
          "",
          `Portal link: ${String(v.link ?? "")}`,
        ].join("\n"),
    });
  }
}

function inferCategory(key: string): MailTemplateCategory {
  if (key.startsWith("auth.")) return "auth";
  if (key.startsWith("orders.")) return "orders";
  if (key.startsWith("compliance.")) return "compliance";
  if (key.startsWith("engagement.")) return "engagement";
  return "operations";
}

function humanizeKey(key: string): string {
  const tail = key.includes(".") ? key.split(".").slice(1).join(" ") : key;
  return tail
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function buildSystemTemplateMetadata(builtin: MailTemplate): SystemMailTemplateMetadata {
  const seed = KNOWN_SYSTEM_SEEDS[builtin.key];
  const sensitiveSet = new Set(builtin.sensitiveVars ?? []);
  const requiredSet = new Set<string>([
    ...sensitiveSet,
    ...(seed?.requiredVars ?? builtin.vars.filter((key) => builtin.key !== "automations.generic_notice" || key !== "portalUrl")),
  ]);

  const declaredVars: MailTemplateVariableSpec[] = builtin.vars.map((varName) => {
    const known = DEFAULT_VAR_LABELS[varName];
    return {
      name: varName,
      label: seed?.varLabels?.[varName] ?? known?.label ?? humanizeKey(varName),
      required: requiredSet.has(varName) && builtin.vars.includes(varName),
      ...(sensitiveSet.has(varName) ? { sensitive: true } : {}),
      sampleValue:
        seed?.sampleValues?.[varName] ??
        known?.sample ??
        (isMailUrlVariable(varName)
          ? "https://portal.readypackets.example"
          : `Sample ${varName}`),
    };
  });

  // Synthesize placeholder map (`{{var}}`) for any dynamically-registered built-in template not in KNOWN_SYSTEM_SEEDS
  const placeholderVars: Record<string, string> = {};
  for (const v of builtin.vars) {
    placeholderVars[v] = `{{${v}}}`;
  }

  const defaultSubject = seed?.subjectTemplate ?? builtin.subject(placeholderVars);
  const defaultBodyText = seed?.textTemplate ?? builtin.text(placeholderVars);
  const defaultBodyHtml =
    seed?.htmlTemplate ??
    defaultBodyText
      .split(/\n{2,}/)
      .map((para) => `<p>${escapeHtmlText(para).replace(/\{\{([a-zA-Z][a-zA-Z0-9_]{0,63})\}\}/g, (hole, name: string) =>
        builtin.vars.includes(name) && isMailUrlVariable(name)
          ? `<a href="${hole}" data-rp-button="primary">Open in ReadyPackets</a>`
          : hole).replace(/\n/g, "<br>")}</p>`)
      .join("");

  return {
    templateKey: builtin.key,
    name: seed?.name ?? humanizeKey(builtin.key),
    description: seed?.description ?? `Built-in system template (${builtin.key}).`,
    category: seed?.category ?? inferCategory(builtin.key),
    declaredVars,
    defaultSubject,
    defaultBodyText,
    defaultBodyHtml,
  };
}

/** Live built-ins keep their original subject and text; delivery and catalogue share labelled HTML. */
export function renderShippedMail(
  builtin: MailTemplate,
  metadata: SystemMailTemplateMetadata,
  input: Readonly<Record<string, string | number | boolean>>,
  canonicalOrigin: string,
) {
  const vars = resolveMailPathVariables(input, canonicalOrigin);
  const subject = builtin.subject(vars);
  const lockedOrigin = getShippedSecurityMailOrigin(builtin.key, canonicalOrigin);
  // Preserve conditional copy (such as optional order context) while keeping provenance.
  const placeholders = Object.fromEntries(Object.entries(vars).map(([key, value]) =>
    [key, typeof value === "string" && !value.trim() ? value : `{{${key}}}`]));
  const bodyTextTemplate = builtin.text(placeholders);
  const render = (useHtml: boolean) => {
    const { html, text } = renderMailTemplateVersion({
      format: useHtml ? "html" : "text", subjectTemplate: "ReadyPackets", bodyTextTemplate,
      bodyHtmlTemplate: useHtml ? metadata.defaultBodyHtml : null, declaredVars: builtin.vars, vars, canonicalOrigin, lockedOrigin,
    });
    return { subject, text, html };
  };
  if (!builtin.vars.some(isMailUrlVariable)) return render(false);

  // An optional link might be absent, or a developer may be on a local HTTP origin.
  // In that case do not emit a broken button. The text fallback autolinks only allowed HTTPS.
  if (!builtin.vars.filter(isMailUrlVariable).every((key) => vars[key] === "[REDACTED]"
    || (typeof vars[key] === "string" && parseAllowedTemplateUrl(vars[key], { allowMailto: false })))) {
    if (lockedOrigin && new URL(lockedOrigin).protocol === "https:") {
      throw new Error("SECURITY_MAIL_LINK_INVALID");
    }
    return render(false);
  }
  return render(true);
}
