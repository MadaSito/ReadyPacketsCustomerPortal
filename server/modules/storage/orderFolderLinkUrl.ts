/**
 * Increment 19 (R9, DL1): validates the provider-reported address of an order folder before staff may open it.
 * Pure and side-effect free. Returns the validated `URL.href`, never a string built from parts, or null to refuse.
 * Never log either input: both hold the customer ID or name in the path.
 */
import { parseSiteUrl, sharePointTenantOf } from "./adapters/graphDriveUrls.js";

export const FOLDER_LINK_URL_MAX = 2048;
const SP_SUFFIX = ".sharepoint.com";

export interface FolderLinkUrlInput {
  itemWebUrl: string;
  driveWebUrl: string;
  kind: "sharepoint" | "onedrive";
  /** The SharePoint connection's configured site address ("" or unset when none). */
  siteUrl?: string | null;
}

// Raw checks before WHATWG parsing, which would silently turn "\" into "/" and resolve dot segments.
// eslint-disable-next-line no-control-regex
const RAW_FORBIDDEN = /[\u0000-\u0020\u007f\\]/u;
const RAW_DOT_SEGMENT = /\/(?:\.|%2e){1,2}(?=\/|$|[?#])/iu;
const ENCODED_FORBIDDEN = /%(?:2f|5c|[01][0-9a-f]|7f)/iu;

function parseHttps(raw: string): URL | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > FOLDER_LINK_URL_MAX) return null;
  if (RAW_FORBIDDEN.test(raw) || RAW_DOT_SEGMENT.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.port !== "" && url.port !== "443")) return null;
  if (url.hash || url.search || raw.includes("#") || raw.includes("?")) return null;
  return url;
}

/** Decoded, lower-cased path segments; null when any segment is unsafe (DL1). */
function segmentsOf(url: URL, allowTrailingSlash: boolean): string[] | null {
  const raw = url.pathname.split("/").slice(1);
  if (allowTrailingSlash && raw.length > 0 && raw.at(-1) === "") raw.pop();
  const out: string[] = [];
  for (const segment of raw) {
    if (segment === "" || segment.includes("\\") || ENCODED_FORBIDDEN.test(segment)) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (decoded === "" || decoded === "." || decoded === ".." || /[\\/]/u.test(decoded)) return null;
    out.push(decoded.toLowerCase());
  }
  return out;
}

export function validateFolderLinkUrl(input: FolderLinkUrlInput): string | null {
  const item = parseHttps(input.itemWebUrl);
  const drive = parseHttps(input.driveWebUrl);
  if (!item || !drive) return null;
  const host = item.hostname.toLowerCase();
  // Exact host equality with the drive's own address is the primary check.
  if (host !== drive.hostname.toLowerCase() || !host.endsWith(SP_SUFFIX) || !sharePointTenantOf(host)) return null;
  const personal = host.slice(0, -SP_SUFFIX.length).endsWith("-my");
  if (input.kind === "onedrive" ? !personal : personal) return null;
  if (input.kind === "sharepoint" && input.siteUrl) {
    const site = parseSiteUrl(input.siteUrl);
    if (!site || site.hostname !== host) return null;
  }
  const driveSegments = segmentsOf(drive, true);
  const itemSegments = segmentsOf(item, false);
  if (!driveSegments || !itemSegments || itemSegments.length <= driveSegments.length) return null;
  if (!driveSegments.every((segment, i) => itemSegments[i] === segment)) return null;
  return item.href.length <= FOLDER_LINK_URL_MAX ? item.href : null;
}
