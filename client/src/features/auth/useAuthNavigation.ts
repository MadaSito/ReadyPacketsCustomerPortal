import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useSearch } from "wouter";
import type { UserRole } from "@shared/domain";
import { homeFor, safeNextPath, stepPath } from "@/app/guard";
import { ME_QUERY_KEY, type ClientTransitionStep, type MeResult } from "@/lib/authApi";
import { useRefreshSession } from "@/lib/session";

/** After a step completes: refresh identity.me and go to the next step, the safe `next` path, or home. */
export function useContinueAfterAuth() {
  const [, navigate] = useLocation();
  const search = useSearch();
  const refresh = useRefreshSession();
  const queryClient = useQueryClient();
  return async (nextStep: ClientTransitionStep | null, role?: UserRole) => {
    await refresh();
    const me = queryClient.getQueryData<MeResult>(ME_QUERY_KEY);
    const resolvedStep = nextStep ?? me?.nextStep ?? null;
    if (resolvedStep) {
      // Increment 12 (D2): the refreshed identity.me says whether /welcome hosts the pre-MFA steps.
      const welcomeHostsMfa = me?.welcomeHostsMfa === true && me.user.role === "customer" && me.nextStep === resolvedStep;
      navigate(stepPath(resolvedStep, welcomeHostsMfa), { replace: true });
      return;
    }
    const next = safeNextPath(new URLSearchParams(search).get("next"));
    navigate(next ?? homeFor(role ?? me?.user.role ?? "customer"), { replace: true });
  };
}
