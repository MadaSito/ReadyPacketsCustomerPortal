/**
 * Welcome wizard (increment 12). Shell owned by the integrator (the lead): the admin builder
 * (`./admin`, recovery ops maintainer) and the customer runner (`./customer`, UI foundation maintainer)
 * register themselves through their own index file, so the two owners never edit the same file.
 */
import type { FeatureRoutes, NavItem, RouteDef } from "@/lib/routes";

interface OnboardingAdminModule {
  onboardingAdminRoutes?: RouteDef[];
  onboardingAdminNav?: NavItem[];
}

interface OnboardingCustomerModule {
  onboardingCustomerRoutes?: RouteDef[];
}

const adminModules = import.meta.glob<OnboardingAdminModule>("./admin/index.{ts,tsx}", { eager: true });
const customerModules = import.meta.glob<OnboardingCustomerModule>("./customer/index.{ts,tsx}", { eager: true });

const adminMod = Object.values(adminModules)[0];
const customerMod = Object.values(customerModules)[0];

export const routes: RouteDef[] = [
  ...(customerMod?.onboardingCustomerRoutes ?? []),
  ...(adminMod?.onboardingAdminRoutes ?? []),
];

export const nav: NavItem[] = [...(adminMod?.onboardingAdminNav ?? [])];

export const onboardingFeature: FeatureRoutes = { routes, nav };
