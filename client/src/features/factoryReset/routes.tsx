/**
 * Factory reset feature routes and console navigation (Increment 25).
 * Admin-only routes; server enforces `platform.factory_reset` capability and interactive local MFA session.
 */
import { lazy } from "react";
import { RotateCcw } from "lucide-react";
import type { FeatureRoutes } from "@/lib/routes";

export const factoryResetFeature: FeatureRoutes = {
  routes: [
    {
      access: "admin",
      path: "/admin/factory-reset",
      title: "Factory reset",
      component: lazy(() => import("./pages/FactoryResetPage")),
    },
    {
      access: "admin",
      path: "/admin/factory-reset/report/:runId",
      title: "Factory reset report",
      component: lazy(() => import("./pages/FactoryResetReportPage")),
    },
  ],
  nav: [
    {
      access: "admin",
      label: "Factory reset",
      href: "/admin/factory-reset",
      icon: RotateCcw,
      area: "console",
      group: "Platform",
      order: 89,
    },
  ],
};
