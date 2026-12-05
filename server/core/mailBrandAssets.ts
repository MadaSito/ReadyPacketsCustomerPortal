import { resolve } from "node:path";
import { MAIL_BRAND_LOGO_PATHS } from "../../shared/brand.js";
import { loadAllowlistedBrandPng } from "./brandLogo.js";
import type { Logger } from "./types.js";

/** Once at web startup, check exactly the root that serves linked mail assets; never gate readiness. */
export function warnIfMailBrandLogosUnavailable(logger: Pick<Logger, "warn">, staticDir: string): void {
  const root = resolve(staticDir);
  const logosAvailable = Object.values(MAIL_BRAND_LOGO_PATHS).every(
    (asset) => loadAllowlistedBrandPng(`/${asset}`, { staticDir: root }) !== null,
  );
  if (!logosAvailable) logger.warn("mail.branding.assets_unavailable", { reasonCode: "MAIL_BRANDING_LOGO_UNAVAILABLE" });
}
