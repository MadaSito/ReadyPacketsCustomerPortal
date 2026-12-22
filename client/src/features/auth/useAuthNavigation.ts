import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useSearch } from "wouter";
import type { TransitionStep, UserRole } from "@shared/domain";
import { homeFor, safeNextPath, stepPath } from "@/app/guard";
import { ME_QUERY_KEY, useAuthApi, type MeResult } from "@/lib/authApi";
import { isUnauthenticated } from "@/lib/session";

/**
 * After a step completes: fetch fresh identity.me (updating the shared ME_QUERY_KEY cache in one request)
 * and go to the next step, the safe `next` path, or home.
 * - A 401/UNAUTHENTICATED answer follows the global path to `/sign-in` without entering a Retry state.
 * - Other refresh errors (network, 5xx, rate limit) throw so callers show an inline Retry state rather than
 *   routing on stale cached session state or a client-side guess.
 * - When a caller supplies a server-returned `nextStep`, that stays the primary routing source.
 */
export function useContinueAfterAuth() {
  const api = useAuthApi();
  const [, navigate] = useLocation();
  const search = useSearch();
  const queryClient = useQueryClient();
  return async (nextStep: TransitionStep | null, role?: UserRole) => {
    let me: MeResult;
    try {
      me = await queryClient.fetchQuery({
        queryKey: ME_QUERY_KEY,
        queryFn: () => api.me(),
        staleTime: 0,
        retry: false,
      });
    } catch (err) {
      if (isUnauthenticated(err)) {
        navigate("/sign-in", { replace: true });
        return;
      }
      throw err;
    }
    const resolvedStep = nextStep ?? me.nextStep ?? null;
    if (resolvedStep) {
      // Increment 12 (D2): the refreshed identity.me says whether /welcome hosts the pre-MFA steps.
      const welcomeHostsMfa = me.welcomeHostsMfa === true && me.user.role === "customer" && me.nextStep === resolvedStep;
      navigate(stepPath(resolvedStep, welcomeHostsMfa), { replace: true });
      return;
    }
    const next = safeNextPath(new URLSearchParams(search).get("next"));
    navigate(next ?? homeFor(role ?? me.user.role), { replace: true });
  };
}
