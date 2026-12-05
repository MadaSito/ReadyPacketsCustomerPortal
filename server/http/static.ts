import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, extname, relative, resolve, sep } from "node:path";
import express, { type Express, type Request, type Response } from "express";
import { MAIL_BRAND_FONT_PATHS, MAIL_BRAND_LOGO_PATHS } from "../../shared/brand.js";
import { getHttpState } from "./requestState.js";
import { isNavigation } from "./edge.js";

const HASHED_ASSET = /^(?:.+\/)?assets\/[^/]+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/i;
/** Brand artwork carries its package version in the file name (`-v2026101502`); new artwork gets a new name. */
const VERSIONED_BRAND_ASSET = /^brand\/[a-z0-9-]+-v\d{10}\.(?:png|svg|ico)$/;
const MAIL_FONTS: ReadonlySet<string> = new Set(Object.values(MAIL_BRAND_FONT_PATHS));
const MAIL_LOGOS: ReadonlySet<string> = new Set(Object.values(MAIL_BRAND_LOGO_PATHS));
const IMMUTABLE = "public, max-age=31536000, immutable";
const MAIL_ASSET_HEADERS = ["Cache-Control", "Cross-Origin-Resource-Policy", "Access-Control-Allow-Origin"] as const;
const NEVER_SPA = /^\/(?:api|assets|brand|fonts|healthz|readyz|\.well-known)(?:\/|$)/i;
const MAIL_TEMPLATE_EDITOR = "/admin/email-templates/";
const DOTTED_MAIL_KEY = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/u;
const CUSTOM_MAIL_KEY = /^custom\.[a-z][a-z0-9_]{1,63}$/u;

function permitsSpaPath(path: string, isBuiltinMailKey: (key: string) => boolean): boolean {
  if (path === "/index.html") return true;
  let decoded: string;
  try {
    // Decode for classification only. Express's static file resolution continues to use the original request.
    decoded = decodeURIComponent(path);
  } catch {
    return false;
  }
  if (decoded.split("/").some((segment) => segment.startsWith("."))) return false;
  if (!extname(path) && !extname(decoded)) return true;

  // The exact editor route is the only SPA route with a dotted identifier. Use the mail
  // registry rather than accepting arbitrary template-shaped filenames like auth.png.
  if (!path.startsWith(MAIL_TEMPLATE_EDITOR)) return false;
  const key = decoded.slice(MAIL_TEMPLATE_EDITOR.length);
  return key.length <= 100 && DOTTED_MAIL_KEY.test(key) && (CUSTOM_MAIL_KEY.test(key) || isBuiltinMailKey(key));
}

function realOrFuturePath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || absolute === dirname(absolute)) throw error;
    return resolve(realOrFuturePath(dirname(absolute)), basename(absolute));
  }
}

export function assertSeparateStorage(staticDir: string, storageDir: string): void {
  const web = realOrFuturePath(staticDir);
  const privateRoot = realOrFuturePath(storageDir);
  const contains = (parent: string, child: string) => {
    const remainder = relative(parent, child);
    return remainder === "" || (remainder !== ".." && !remainder.startsWith(`..${sep}`));
  };
  if (contains(web, privateRoot) || contains(privateRoot, web)) {
    throw new Error("The public web root must not overlap private storage.");
  }
}

export function registerStatic(
  app: Express, staticDir: string, publicPaths: ReadonlySet<string>,
  isBuiltinMailKey: (key: string) => boolean = () => false,
  prepareShell?: (req: Request, res: Response) => Promise<void>,
): void {
  const root = resolve(staticDir);
  const serve = express.static(root, {
    cacheControl: false,
    index: false,
    redirect: false,
    dotfiles: "ignore",
    setHeaders(res, file) {
      const relative = file.slice(root.length + 1).split(sep).join("/");
      if (relative === "sw.js") res.setHeader("Service-Worker-Allowed", "/");
      if (res.getHeader("Cache-Control") === "no-store") return;
      // Match the exact public URL AND the resolved static file. Encoded or other aliases do not gain grants.
      const canonical = res.req.path === `/${relative}`;
      const mailFont = canonical && MAIL_FONTS.has(relative);
      // Only versioned assets are immutable. The service worker, manifest and legacy font names revalidate.
      if (HASHED_ASSET.test(relative) || VERSIONED_BRAND_ASSET.test(relative) || mailFont) res.setHeader("Cache-Control", IMMUTABLE);
      else res.setHeader("Cache-Control", "no-cache");
      if (mailFont || (canonical && MAIL_LOGOS.has(relative))) {
        res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
        if (mailFont) res.setHeader("Access-Control-Allow-Origin", "*");
      }
    },
  });

  app.use((req, res, next) => {
    // Only the fixed, public offline document may be served raw. The app shell needs a fresh nonce.
    if (req.path === "/offline.html") return serve(req, res, next);
    let decoded: string;
    try {
      decoded = decodeURIComponent(req.path);
    } catch {
      return next();
    }
    if (/\.html?$/i.test(decoded) || NEVER_SPA.test(req.path) && !/^\/(?:assets|brand|fonts)(?:\/|$)/.test(req.path)) {
      return next();
    }
    // send can reject a static response after setHeaders (for example 416 / failed preconditions).
    const urlPath = req.path.slice(1);
    if (!MAIL_FONTS.has(urlPath) && !MAIL_LOGOS.has(urlPath)) return serve(req, res, next);
    const initialHeaders = MAIL_ASSET_HEADERS.map((name) => res.getHeader(name));
    return serve(req, res, (error?: unknown) => {
      if (error && !res.headersSent) MAIL_ASSET_HEADERS.forEach((name, i) => {
        const existing = initialHeaders[i];
        if (existing === undefined) res.removeHeader(name);
        else res.setHeader(name, existing);
      });
      next(error);
    });
  });

  app.use(async (req, res, next) => {
    if (NEVER_SPA.test(req.path) || !isNavigation(req) || !permitsSpaPath(req.path, isBuiltinMailKey)) {
      return next();
    }
    let html: string;
    try {
      html = await readFile(resolve(root, "index.html"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return next();
      throw error;
    }
    const { cspNonce, session } = getHttpState(req);
    await prepareShell?.(req, res);
    if (!session && publicPaths.has(req.path)) res.removeHeader("X-Robots-Tag");
    // The standard Vite build already anchors its own assets at the site root.
    html = html.replaceAll("__CSP_NONCE__", cspNonce);
    res.setHeader("Cache-Control", session ? "no-store" : "no-cache");
    res.type("html").send(html);
  });
}
