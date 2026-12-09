import type { OutboundMail, Tx } from "../../core/types.js";

export type MailTransportKey = "smtp" | "graph";

export const MAX_MAIL_INLINE_IMAGE_BYTES = 64 * 1024;
export interface MailInlineImage {
  cid: string;
  filename: string;
  contentType: "image/png";
  content: Buffer;
}

export interface MailSenderIdentity {
  fromAddress: string;
  fromName: string;
  replyToAddress?: string;
}

export interface MailTransportMessage {
  sender: MailSenderIdentity;
  to: string;
  subject: string;
  text: string;
  html: string;
  attachments?: OutboundMail["attachments"];
  inlineImages?: readonly MailInlineImage[];
  signal: AbortSignal;
  /** Optional live authorization immediately before the single provider submission. */
  beforeHandoff?: () => Promise<boolean>;
}

export interface EmailCodeMailInput {
  issueId: string;
  userId: number;
  name: string;
  code: string;
  minutes: number;
  expiresAt: Date;
}

export interface EmailCodeDeliveryGuard {
  canDeliverEmailCode(input: { issueId: string; userId: number; recipientAddress: string }): Promise<boolean>;
  retireEmailCodeDelivery(input: { issueId: string; userId: number }): Promise<void>;
}

export const EMAIL_CODE_DELIVERY_JOB = "jobs.mail.deliver_email_code";

export interface MailTransportResult {
  outcome: "accepted" | "not_configured" | "rejected" | "unknown";
  retryable?: boolean;
  /** Optional provider-owned fixed classification; never log untrusted detail. */
  safeDetail?: string;
}

export interface MailTransport {
  readonly key: MailTransportKey;
  isConfigured(): Promise<boolean>;
  isReadyForSecurityMail?(): Promise<boolean>;
  send(input: MailTransportMessage): Promise<MailTransportResult>;
}

export interface PublishedMailTemplate {
  readonly key: string;
  readonly vars: readonly string[];
  readonly sensitiveVars?: readonly string[];
  render(vars: OutboundMail["vars"]): { subject: string; text: string; html?: string };
}

export interface MailTemplateStore {
  resolve(key: string, tx?: Tx): Promise<PublishedMailTemplate | null>;
}
