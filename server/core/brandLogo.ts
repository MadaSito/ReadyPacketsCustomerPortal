import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { BRAND_ASSETS, MAIL_BRAND_LOGO_PATHS } from "../../shared/brand.js";

const ALLOWLIST = new Set([
  `/${BRAND_ASSETS.documentLogo.path}`,
  `/${BRAND_ASSETS.light.horizontalPng300.path}`,
  ...Object.values(MAIL_BRAND_LOGO_PATHS).map((file) => `/${file}`),
]);
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_BYTES = 256 * 1024;
type Options = { staticDir?: string | null | undefined; maxBytes?: number };

/** Explicit static directories are authoritative; inference is only for native/source/build discovery. */
function publicDirectories(explicit?: string | null): Iterable<string> {
  if (explicit) return [path.resolve(explicit)];
  return new Set([
    process.env.RP_STATIC_DIR, "dist/public", "client/public",
    path.resolve(import.meta.dirname, "../public"),
    path.resolve(import.meta.dirname, "../../public"),
    path.resolve(import.meta.dirname, "../../client/public"),
  ].filter((dir): dir is string => Boolean(dir?.trim())).map((dir) => path.resolve(dir)));
}

export function* readAllowlistedBrandPngs(brandPath: string | null | undefined, opts?: Options): Generator<Buffer> {
  if (!brandPath || !ALLOWLIST.has(brandPath)) return;
  const maxBytes = Math.min(opts?.maxBytes ?? MAX_BYTES, MAX_BYTES);
  for (const publicDir of publicDirectories(opts?.staticDir)) {
    let bytes: Buffer | undefined;
    try {
      const fd = openSync(path.join(publicDir, "brand", path.basename(brandPath)),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size < 33 || stat.size > maxBytes) continue;
        const buffer = Buffer.alloc(stat.size);
        let length = 0;
        while (length < buffer.length) {
          const read = readSync(fd, buffer, length, buffer.length - length, null);
          if (read === 0) break;
          length += read;
        }
        if (length === buffer.length && buffer.subarray(0, 8).equals(PNG_SIGNATURE)
          && buffer.readUInt32BE(8) === 13 && buffer.toString("ascii", 12, 16) === "IHDR") bytes = buffer;
      } finally {
        closeSync(fd);
      }
    } catch { /* Continue looking in the other trusted static roots. */ }
    if (bytes) yield bytes;
  }
}

export function loadAllowlistedBrandPng(brandPath: string | null | undefined, opts?: Options): Buffer | null {
  for (const bytes of readAllowlistedBrandPngs(brandPath, opts)) return bytes;
  return null;
}
