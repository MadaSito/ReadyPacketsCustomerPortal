import type { RequestHandler } from "express";
import type { Services } from "../../container.js";
import { DomainError } from "../../core/errors.js";
import { requireHttpCapability } from "../../http/requestState.js";
import { MAIL_PREVIEW_PATH, isMailPreviewId } from "./mailPreviewStore.js";

const CSP = "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
const EXPIRED = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Preview expired</title></head><body><p>Preview expired. Refresh the preview to try again.</p></body></html>';
const AUTH_DENIALS = new Set(["UNAUTHENTICATED", "FORBIDDEN", "STEP_UP_REQUIRED", "REMEDIATION_REQUIRED"]);

export function createMailPreviewHandler(services: Pick<Services, "clock" | "jobAdmin">): RequestHandler {
  return async (req, res, next) => {
    const id = req.originalUrl.slice(MAIL_PREVIEW_PATH.length + 1);
    if (req.method !== "GET" || !isMailPreviewId(id)) return next();
    let html: string | null;
    try {
      const principal = requireHttpCapability(req, "mail.manage", services.clock.now());
      html = await services.jobAdmin.readMailBrandingPreview(principal, id);
    } catch (error) {
      if (!(error instanceof DomainError) || !AUTH_DENIALS.has(error.code)) throw error;
      html = null;
    }
    res.set({
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": CSP,
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "SAMEORIGIN",
      "Referrer-Policy": "no-referrer",
    });
    res.status(html === null ? 404 : 200).end(html ?? EXPIRED);
  };
}
