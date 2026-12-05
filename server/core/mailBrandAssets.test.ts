import { accessSync, constants, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MAIL_BRAND_FONT_PATHS, MAIL_BRAND_LOGO_PATHS } from "../../shared/brand.js";
import { loadAllowlistedBrandPng } from "./brandLogo.js";
import { warnIfMailBrandLogosUnavailable } from "./mailBrandAssets.js";

const publicRoot = resolve(import.meta.dirname, "../../client/public");

describe("mail brand assets in the source public layout", () => {
  it.each(Object.values(MAIL_BRAND_LOGO_PATHS))("loads the allowed 500x150 PNG %s from the explicit root", (asset) => {
    const bytes = loadAllowlistedBrandPng(`/${asset}`, { staticDir: publicRoot });
    expect(bytes?.equals(readFileSync(resolve(publicRoot, asset)))).toBe(true);
    expect(bytes?.readUInt32BE(16)).toBe(500);
    expect(bytes?.readUInt32BE(20)).toBe(150);
  });

  it.each(Object.entries(MAIL_BRAND_FONT_PATHS))("packages unchanged Inter WOFF2 for weight %s", (weight, asset) => {
    const bytes = readFileSync(resolve(publicRoot, asset));
    expect(bytes.toString("ascii", 0, 4)).toBe("wOF2");
    expect(bytes.equals(readFileSync(resolve(publicRoot, `fonts/inter-${weight}.woff2`)))).toBe(true);
    expect(() => accessSync(resolve(publicRoot, "fonts/LICENSE.txt"), constants.R_OK)).not.toThrow();
  });

  it("uses the configured default loader root when provided", () => {
    vi.stubEnv("RP_STATIC_DIR", publicRoot);
    try {
      expect(loadAllowlistedBrandPng(`/${MAIL_BRAND_LOGO_PATHS.dark}`)).not.toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("warns just once, without private paths or read errors, and does not fall back from the web root", () => {
    const warn = vi.fn();
    warnIfMailBrandLogosUnavailable({ warn }, publicRoot);
    expect(warn).not.toHaveBeenCalled();
    const missingRoot = resolve(publicRoot, "fonts");
    expect(loadAllowlistedBrandPng(`/${MAIL_BRAND_LOGO_PATHS.light}`, { staticDir: missingRoot })).toBeNull();
    expect(() => warnIfMailBrandLogosUnavailable({ warn }, missingRoot)).not.toThrow();
    expect(warn).toHaveBeenCalledExactlyOnceWith("mail.branding.assets_unavailable", {
      reasonCode: "MAIL_BRANDING_LOGO_UNAVAILABLE",
    });
  });
});
