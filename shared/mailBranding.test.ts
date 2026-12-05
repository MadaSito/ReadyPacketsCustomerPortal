import { describe, expect, it } from "vitest";
import { contrastRatio, MAIL_BRANDING_DEFAULT, mailAccentIssue, mailBrandingSchema } from "./mailBranding.js";

describe("mail branding settings", () => {
  it("brands by default and normalizes valid accents", () => {
    expect(mailBrandingSchema.parse(MAIL_BRANDING_DEFAULT)).toEqual(MAIL_BRANDING_DEFAULT);
    expect(mailBrandingSchema.parse({ ...MAIL_BRANDING_DEFAULT, accentColor: "#137568".toLowerCase() }).accentColor).toBe("#137568");
    expect(mailBrandingSchema.parse({ ...MAIL_BRANDING_DEFAULT, accentColor: "#0d1b2a" }).accentColor).toBe("#0D1B2A");
    expect(contrastRatio("#FFFFFF", "#000000")).toBe(21);
    expect(contrastRatio("#137568", "#FFFFFF")).toBeGreaterThanOrEqual(4.5);
  });

  it("flags a low-contrast accent at its field without rounding up", () => {
    expect(mailAccentIssue("#767676")).toBeUndefined();
    expect(mailAccentIssue("#777777")).toMatch(/4\.5:1/);
    expect(mailBrandingSchema.safeParse({ ...MAIL_BRANDING_DEFAULT, accentColor: "#777777" }).error?.issues[0]?.path).toEqual(["accentColor"]);
  });

  it("rejects malformed colours, unsafe line characters and unknown settings", () => {
    for (const accentColor of ["#123", "#137568\n", "red", "#137568; color:red"]) {
      expect(mailBrandingSchema.safeParse({ ...MAIL_BRANDING_DEFAULT, accentColor }).success).toBe(false);
    }
    expect(mailBrandingSchema.safeParse({ ...MAIL_BRANDING_DEFAULT, supportEmail: "support@example.test\n" }).success).toBe(false);
    expect(mailBrandingSchema.safeParse({ ...MAIL_BRANDING_DEFAULT, footerNote: "first\u2028second" }).success).toBe(false);
    expect(mailBrandingSchema.safeParse({ ...MAIL_BRANDING_DEFAULT, footerNote: "x".repeat(301) }).success).toBe(false);
    expect(mailBrandingSchema.safeParse({ ...MAIL_BRANDING_DEFAULT, extra: true }).success).toBe(false);
  });
});
