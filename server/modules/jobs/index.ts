import type { ModuleDeps } from "../../container.js";
import { DomainError } from "../../core/errors.js";
import { createJobsAdmin } from "./admin.js";
import { mailEngineFor, type SmtpDeliveryResult } from "./mail.js";
import type { MailTemplate, ModuleLifecycle, Tx } from "../../core/types.js";
import type { EmailCodeMailInput, MailSenderIdentity, MailTemplateStore, MailTransport } from "./mailPorts.js";
import { TRASH_JOB_RETENTION_CLEANUP, TRASH_SCHEDULE_RETENTION_EVERY_HOUR } from "../trash/jobNames.js";
import { createMailTrashGuard, createMailTrashParticipant } from "./mailTrash.js";
import { engineFor, ensureMaintenanceGate } from "./queue.js";
import { registerRefundNotice } from "./refundSupport.js";
import { startWorker, type WorkerHandle } from "./worker.js";

export type { WorkerHandle } from "./worker.js";
export type { OutboxJobDisposition } from "./admin.js";
export type { CustomerAccessStatus } from "./customerMaintenance.js";
export type {
  EmailCodeDeliveryGuard, EmailCodeMailInput, MailInlineImage, MailSenderIdentity, MailTemplateStore, MailTransport, MailTransportKey, MailTransportMessage,
  MailTransportResult, PublishedMailTemplate,
} from "./mailPorts.js";
export { REFUND_NOTICE_TEMPLATE_KEY, REFUND_RECONCILE_JOB, registerRefundReconciliation } from "./refundSupport.js";
export type { RefundReconcileContext, RefundReconciler } from "./refundSupport.js";
export { enqueuePolicyNoticeMail, policyNoticeMailKey, registerPolicyNoticeJobs } from "./policyNoticeJobs.js";
export type { PolicyNoticeBatch, PolicyNoticeBatchInput, PolicyNoticeMailState } from "./policyNoticeJobs.js";
export { enqueuePaymentReceipt } from "./receiptMail.js";
export type { PaymentReceiptMailInput } from "./receiptMail.js";
export type JobsModule = ReturnType<typeof createJobsAdmin> & ModuleLifecycle & {
  startWorker(): Promise<WorkerHandle>;
  registerMailTransport(transport: MailTransport): void;
  registerMailTemplateStore(store: MailTemplateStore): void;
  getBuiltinMailTemplates(): readonly MailTemplate[];
  getMailSenderIdentity(): Promise<MailSenderIdentity | null>;
  getMailReadiness(): Promise<{ ready: boolean }>;
  getEmailCodeMailReadiness(): Promise<{ ready: boolean }>;
  enqueueEmailCode(input: EmailCodeMailInput, tx: Tx): Promise<void>;
  purgeEmailCode(issueId: string, tx: Tx): Promise<void>;
  /** Increment 25 (D8.3): a security-mail route exists now. */
  hasSecurityMailRoute(): Promise<boolean>;
  /** Increment 25 (D8.3): one synchronous notice to an active account with a verified address; no outbox row. */
  sendSecurityNoticeNow(input: { userId: number; subject: string; text: string; html: string; timeoutMs: number }):
    Promise<"accepted" | "not_configured" | "rejected" | "unknown" | "no_address">;
};

export function createJobsModule(deps: ModuleDeps): JobsModule {
  registerRefundNotice(deps.mailer);
  deps.jobs.registerSchedule({
    name: TRASH_SCHEDULE_RETENTION_EVERY_HOUR, type: TRASH_JOB_RETENTION_CLEANUP, everyMs: 60 * 60_000,
  });
  const mailer = mailEngineFor(deps.mailer);
  // Call these ports lazily, after the container has attached peer modules.
  mailer?.registerDelivery({
    findRecipient: (userId) => deps.services.identity.getUser(userId),
    emailCodeGuard: {
      canDeliverEmailCode: (input) => deps.services.assurance.canDeliverEmailCode(input),
      retireEmailCodeDelivery: (input) => deps.services.assurance.retireEmailCodeDelivery(input),
    },
    trashGuard: createMailTrashGuard(deps),
    getLegacySender: async () => {
      const { fromAddress, fromName, replyToAddress } = await deps.services.integrations.smtp.getConfig();
      return fromAddress ? { fromAddress, fromName, ...(replyToAddress ? { replyToAddress } : {}) } : null;
    },
  });
  mailer?.registerMailTransport({
    key: "smtp",
    isReadyForSecurityMail: async () => (await deps.services.integrations.smtp.getReadiness()).ready,
    isConfigured: async () => {
      const { enabled, configured, state } = await deps.services.integrations.smtp.getReadiness();
      // Reject policy-invalid configuration; a historical connectivity failure is not a new send result.
      if (state === "failing" && !configured) throw new Error("MAIL_SMTP_CONFIGURATION_INVALID");
      return enabled && configured;
    },
    send: (message): Promise<SmtpDeliveryResult> => deps.services.integrations.smtp.send(message),
  });
  let worker: WorkerHandle | undefined;
  return {
    ...createJobsAdmin(deps),
    init: () => deps.services.trash.register(createMailTrashParticipant(deps)),
    registerMailTransport: (transport) => { mailer?.registerMailTransport(transport); },
    registerMailTemplateStore: (store) => { mailer?.registerMailTemplateStore(store); },
    getBuiltinMailTemplates: () => mailer?.getBuiltinMailTemplates() ?? [],
    getMailSenderIdentity: async () => await mailer?.getMailSenderIdentity() ?? null,
    getMailReadiness: async () => await mailer?.getMailReadiness(async () => (await deps.services.integrations.smtp.getReadiness()).ready)
      ?? { ready: false },
    getEmailCodeMailReadiness: async () => await mailer?.getEmailCodeMailReadiness() ?? { ready: false },
    enqueueEmailCode: async (input, tx) => {
      if (!mailer) throw new DomainError("UNAVAILABLE", "MAIL_ADMIN_UNAVAILABLE", "E-mail codes are unavailable.");
      await mailer.enqueueEmailCode(input, tx);
    },
    purgeEmailCode: async (issueId, tx) => {
      if (!mailer) throw new DomainError("UNAVAILABLE", "MAIL_ADMIN_UNAVAILABLE", "E-mail codes are unavailable.");
      await mailer.purgeEmailCode(issueId, tx);
    },
    hasSecurityMailRoute: async () => await mailer?.hasSecurityMailRoute() ?? false,
    sendSecurityNoticeNow: async ({ userId, ...message }) => {
      if (!mailer) return "not_configured";
      const recipient = await deps.services.identity.getUser(userId);
      if (!recipient || recipient.status !== "active" || !recipient.emailVerified) return "no_address";
      return mailer.sendSecurityNoticeNow({ to: recipient.email, ...message });
    },
    async startWorker() {
      const engine = engineFor(deps.jobs);
      if (!engine) throw new DomainError("UNAVAILABLE", "JOB_QUEUE_UNAVAILABLE", "The durable job queue is unavailable.");
      await ensureMaintenanceGate(deps);
      return worker ??= startWorker(engine);
    },
  };
}
