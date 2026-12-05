import { z } from "zod";

const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const CONTROL = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const isHexColor = (hex: string): boolean => hex.length === 7 && HEX_COLOR.test(hex);

function luminance(hex: string): number {
  const linear = (offset: number) => {
    const channel = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5);
}

/** WCAG contrast for two six-digit hexadecimal colours. Invalid inputs return NaN. */
export function contrastRatio(hexA: string, hexB: string): number {
  if (!isHexColor(hexA) || !isHexColor(hexB)) return Number.NaN;
  const a = luminance(hexA);
  const b = luminance(hexB);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

export function mailAccentIssue(hex: string): string | undefined {
  if (!isHexColor(hex)) return "Enter a six-digit hex colour, such as #137568.";
  if (contrastRatio(hex, "#FFFFFF") < 4.5) return "Choose a colour with at least 4.5:1 contrast against white.";
}

export const mailBrandingSchema = z.strictObject({
  enabled: z.boolean(),
  headerStyle: z.enum(["navy", "light"]),
  logoDelivery: z.enum(["linked", "embedded", "none"]),
  accentColor: z.string().transform((value, ctx) => {
    const message = mailAccentIssue(value);
    if (message) {
      ctx.addIssue({ code: "custom", message });
      return z.NEVER;
    }
    return value.toUpperCase();
  }),
  fontFamily: z.enum(["brand", "system"]),
  loadWebFont: z.boolean(),
  showTagline: z.boolean(),
  showPortalLink: z.boolean(),
  supportEmail: z.union([z.literal(""), z.email().max(254).refine((value) => !CONTROL.test(value))]),
  footerNote: z.string().max(300).refine((value) => !CONTROL.test(value), "Enter a single line without control characters."),
});

export type MailBranding = z.infer<typeof mailBrandingSchema>;

export const MAIL_BRANDING_FALLBACK_REASONS = [
  "MAIL_BRANDING_RENDER_FAILED",
  "MAIL_BRANDING_TOO_LARGE",
  "MAIL_BRANDING_LOGO_UNAVAILABLE",
  "MAIL_BRANDING_SETTING_INVALID",
] as const;

export const MAIL_BRANDING_DEFAULT = {
  enabled: true,
  headerStyle: "navy",
  logoDelivery: "linked",
  accentColor: "#137568",
  fontFamily: "brand",
  loadWebFont: true,
  showTagline: true,
  showPortalLink: true,
  supportEmail: "",
  footerNote: "",
} as const satisfies MailBranding;
