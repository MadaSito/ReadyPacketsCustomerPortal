/** Welcome wizard customer runner (increment 12 D7). Owner: UI foundation maintainer. */
import { lazy } from "react";
import type { RouteDef } from "@/lib/routes";

export const onboardingCustomerRoutes: RouteDef[] = [
  { path: "/welcome", access: "transition", title: "Welcome", component: lazy(() => import("./WelcomePage")) },
  { path: "/signed-out", access: "public", title: "You were signed out", component: lazy(() => import("./SignedOutPage")) },
];
