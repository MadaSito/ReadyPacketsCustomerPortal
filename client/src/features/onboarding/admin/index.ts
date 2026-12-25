/**
 * Increment 12 D6 — Admin Welcome Wizard builder registration (`client/src/features/onboarding/admin`).
 * Picked up automatically by `client/src/features/onboarding/routes.tsx` via `import.meta.glob`.
 *
 * Owner: recovery ops maintainer.
 */
import { Compass } from "lucide-react";
import { lazy } from "react";
import type { NavItem, RouteDef } from "@/lib/routes";

const OnboardingAdminPage = lazy(() => import("./OnboardingAdminPage"));

export const onboardingAdminRoutes: RouteDef[] = [
  {
    path: "/admin/onboarding",
    title: "Welcome wizard",
    access: "admin",
    capability: "onboarding.manage",
    component: OnboardingAdminPage,
  },
];

export const onboardingAdminNav: NavItem[] = [
  {
    label: "Welcome wizard",
    href: "/admin/onboarding",
    icon: Compass,
    area: "console",
    group: "Operations",
    access: "admin",
    capability: "onboarding.manage",
    order: 21,
  },
];

export { OnboardingAdminPage };
