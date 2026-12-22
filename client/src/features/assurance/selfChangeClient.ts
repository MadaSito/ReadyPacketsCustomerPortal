/**
 * Narrow typed wrapper for the Increment 23 self-service MFA method-change procedures.
 * Keeps client compilation decoupled from the order in which server routers land on the feature branch.
 */
import type { SendEmailCodeResult } from "@/lib/authApi";
import type { MfaMethod } from "@/lib/mfaMethod";

export interface SelfChangeResult {
  ok?: true;
  method?: MfaMethod;
  sessionsRevoked?: number;
}

interface SelfChangeProcTree {
  assurance?: {
    beginMfaMethodChange?: { mutate: (input: { method: MfaMethod }) => Promise<unknown> };
    cancelMfaMethodChange?: { mutate: () => Promise<unknown> };
    commitMfaMethodChange?: { mutate: (input: { code?: string }) => Promise<SelfChangeResult> };
    sendEmailCode?: { mutate: (input: { purpose: "method_change" }) => Promise<SendEmailCodeResult> };
  };
}

export async function beginMfaMethodChange(client: unknown, method: MfaMethod): Promise<unknown> {
  const proc = (client as SelfChangeProcTree).assurance?.beginMfaMethodChange;
  if (!proc) throw new Error("assurance.beginMfaMethodChange is not available");
  return proc.mutate({ method });
}

export async function cancelMfaMethodChange(client: unknown): Promise<unknown> {
  const proc = (client as SelfChangeProcTree).assurance?.cancelMfaMethodChange;
  if (!proc) throw new Error("assurance.cancelMfaMethodChange is not available");
  return proc.mutate();
}

export async function commitMfaMethodChange(client: unknown, code?: string): Promise<SelfChangeResult> {
  const proc = (client as SelfChangeProcTree).assurance?.commitMfaMethodChange;
  if (!proc) throw new Error("assurance.commitMfaMethodChange is not available");
  return proc.mutate(code !== undefined ? { code } : {});
}

export async function sendMethodChangeEmailCode(client: unknown): Promise<SendEmailCodeResult> {
  const proc = (client as SelfChangeProcTree).assurance?.sendEmailCode;
  if (!proc) throw new Error("assurance.sendEmailCode is not available");
  return proc.mutate({ purpose: "method_change" });
}
