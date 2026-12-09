/**
 * Narrow typed wrapper for the Increment 17 `assurance.admin.getMfaMethod` and `setMfaMethod` procedures.
 * Keeps client compilation decoupled from the order in which server routers land on the feature branch.
 */
import type { MfaMethod } from "@/lib/mfaMethod";
import type { AdminMfaMethodInfo } from "./components/VerificationMethodDialog";

export type AdminMfaTarget = { customerId: string } | { staffId: string };

interface AdminMfaProcTree {
  assurance?: {
    admin?: {
      getMfaMethod?: { query: (input: AdminMfaTarget) => Promise<AdminMfaMethodInfo> };
      setMfaMethod?: {
        mutate: (input: AdminMfaTarget & { method: MfaMethod }) => Promise<{
          ok: true;
          method: MfaMethod;
          sessionsRevoked: number;
        }>;
      };
    };
  };
}

export async function fetchAdminMfaMethod(client: unknown, target: AdminMfaTarget): Promise<AdminMfaMethodInfo> {
  const proc = (client as AdminMfaProcTree).assurance?.admin?.getMfaMethod;
  if (!proc) throw new Error("assurance.admin.getMfaMethod is not available");
  return proc.query(target);
}

export async function updateAdminMfaMethod(
  client: unknown,
  target: AdminMfaTarget,
  method: MfaMethod,
): Promise<{ ok: true; method: MfaMethod; sessionsRevoked: number }> {
  const proc = (client as AdminMfaProcTree).assurance?.admin?.setMfaMethod;
  if (!proc) throw new Error("assurance.admin.setMfaMethod is not available");
  return proc.mutate({ ...target, method });
}
