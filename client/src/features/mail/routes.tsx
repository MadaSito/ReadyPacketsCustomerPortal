/**
 * E-mail delivery administration feature (`client/src/features/mail/**`).
 * Owner: SIEM maintainer (Increment 03, Package E).
 */
import { lazy } from "react";
import { MailCheck, Palette } from "lucide-react";
import type { FeatureRoutes } from "@/lib/routes";
import { EMAIL_BRANDING_PATH, EMAIL_DELIVERY_PATH } from "./model";

const guard = { access: "admin", capability: "mail.manage" } as const;

export const mailFeature: FeatureRoutes = {
  routes: [
    {
      ...guard,
      path: EMAIL_DELIVERY_PATH,
      title: "E-mail delivery",
      component: lazy(() => import("./EmailDeliveryPage")),
    },
    {
      ...guard,
      path: EMAIL_BRANDING_PATH,
      title: "E-mail branding",
      component: lazy(() => import("./EmailBrandingPage")),
    },
  ],
  nav: [
    {
      ...guard,
      label: "E-mail delivery",
      href: EMAIL_DELIVERY_PATH,
      icon: MailCheck,
      area: "console",
      group: "Integrations",
      order: 60,
    },
    {
      ...guard,
      label: "E-mail branding",
      href: EMAIL_BRANDING_PATH,
      icon: Palette,
      area: "console",
      group: "Integrations",
      order: 61.5,
    },
  ],
};
