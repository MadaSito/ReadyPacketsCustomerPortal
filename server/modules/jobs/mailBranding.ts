import path from "node:path";
import { MAIL_BRAND_LOGO_PATHS } from "../../../shared/brand.js";
import { mailBrandingSchema, type MAIL_BRANDING_FALLBACK_REASONS, type MailBranding } from "../../../shared/mailBranding.js";
import { loadAllowlistedBrandPng } from "../../core/brandLogo.js";
import type { Clock, Logger, SettingsStore } from "../../core/types.js";
import { MAIL_LOGO_CID, MailBrandingRenderError, renderBrandedMail, type BrandedLogo } from "../mailTemplates/brandLayout.js";
import { readSetting } from "../platform/settingsRegistry.js";
import { isPlatformSettingsStore } from "../platform/settingsStore.js";
import { MAX_MAIL_INLINE_IMAGE_BYTES, type MailInlineImage } from "./mailPorts.js";
import { MAIL_BRANDING } from "./mailSettings.js";

type BrandingContext = { mailId?: string; correlationId?: string; template: string };
type BrandingDeps = { config: { canonicalOrigin: string }; clock: Clock; logger: Logger };
type Reason = (typeof MAIL_BRANDING_FALLBACK_REASONS)[number];
type BrandingBody = { subject: string; html: string; text: string };

function warn(logger: Logger, context: BrandingContext, reasonCode: Reason): void {
  const { mailId, correlationId, template } = context;
  logger.warn("mail.branding.fallback", { mailId, correlationId, template, reasonCode });
}

export async function readDeliveryMailBranding(deps: { settings: SettingsStore; logger: Logger }, context: BrandingContext) {
  try {
    if (isPlatformSettingsStore(deps.settings)) {
      const saved = await deps.settings.describeOne(MAIL_BRANDING.key);
      if (saved.invalidStored) throw new Error("MAIL_BRANDING_SETTING_INVALID");
      return mailBrandingSchema.parse(saved.value);
    }
    return await readSetting(deps.settings, MAIL_BRANDING);
  } catch {
    warn(deps.logger, context, "MAIL_BRANDING_SETTING_INVALID");
    return null;
  }
}

export function mailBrandLogoPath(headerStyle: MailBranding["headerStyle"]): string {
  return `/${MAIL_BRAND_LOGO_PATHS[headerStyle === "navy" ? "dark" : "light"]}`;
}

const logoCache = new Map<string, Buffer>();
function mailLogoBytes(brandPath: string): Buffer | null {
  const cached = logoCache.get(brandPath);
  if (cached) return cached;
  const bytes = loadAllowlistedBrandPng(brandPath, { maxBytes: MAX_MAIL_INLINE_IMAGE_BYTES });
  if (bytes) logoCache.set(brandPath, bytes);
  return bytes;
}

export function loadMailPreviewLogo(branding: MailBranding): BrandedLogo {
  if (!branding.enabled || branding.logoDelivery === "none") return { mode: "none" };
  const bytes = mailLogoBytes(mailBrandLogoPath(branding.headerStyle));
  return bytes ? { mode: "data", dataUri: `data:image/png;base64,${bytes.toString("base64")}` } : { mode: "none" };
}

export function brandMailContent<T extends BrandingBody>(deps: BrandingDeps, branding: MailBranding | null, content: T, context: BrandingContext):
  T & { inlineImages?: readonly MailInlineImage[] } {
  if (!branding?.enabled) return content;
  try {
    const brandPath = mailBrandLogoPath(branding.headerStyle);
    let logo: BrandedLogo = { mode: "none" };
    let inlineImages: readonly MailInlineImage[] | undefined;
    if (branding.logoDelivery === "embedded") {
      const bytes = mailLogoBytes(brandPath);
      if (bytes) {
        logo = { mode: "embedded" };
        inlineImages = [{ cid: MAIL_LOGO_CID, filename: path.basename(brandPath), contentType: "image/png", content: Buffer.from(bytes) }];
      } else {
        warn(deps.logger, context, "MAIL_BRANDING_LOGO_UNAVAILABLE");
      }
    }
    if (branding.logoDelivery !== "none" && logo.mode !== "embedded") logo = { mode: "linked" };
    const rendered = renderBrandedMail({
      subject: content.subject, html: content.html, text: content.text,
      branding, canonicalOrigin: deps.config.canonicalOrigin, logo, year: deps.clock.now().getUTCFullYear(), mode: "delivery",
    });
    if (Boolean(rendered.embeddedLogo) !== Boolean(inlineImages) ||
      (rendered.embeddedLogo && (rendered.embeddedLogo.cid !== MAIL_LOGO_CID || `/${rendered.embeddedLogo.path}` !== brandPath))) {
      throw new MailBrandingRenderError("MAIL_BRANDING_RENDER_FAILED");
    }
    return { ...content, html: rendered.html, text: rendered.text, ...(inlineImages ? { inlineImages } : {}) };
  } catch (error) {
    warn(deps.logger, context, error instanceof MailBrandingRenderError ? error.reasonCode : "MAIL_BRANDING_RENDER_FAILED");
    return content;
  }
}
