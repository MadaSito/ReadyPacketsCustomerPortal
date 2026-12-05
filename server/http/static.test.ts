import { resolve } from "node:path";
import express, { type ErrorRequestHandler } from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { BRAND_ASSETS, MAIL_BRAND_FONT_PATHS, MAIL_BRAND_LOGO_PATHS } from "../../shared/brand.js";
import { registerStatic } from "./static.js";

const origin = "https://webmail.example.test";
const cache = "public, max-age=31536000, immutable";
const font = `/${MAIL_BRAND_FONT_PATHS[400]}`;

function fixture(staticDir = resolve(import.meta.dirname, "../../client/public"), policy = "same-origin", noStore = false) {
  const app = express();
  app.use((_req, res, next) => {
    res.setHeader("Cross-Origin-Resource-Policy", policy);
    if (noStore) res.setHeader("Cache-Control", "no-store");
    next();
  });
  app.get("/api/example", (_req, res) => res.json({ ok: true }));
  registerStatic(app, staticDir, new Set());
  app.use((_req, res) => { res.status(404).end(); });
  app.use(((error: { status?: number }, _req, res, _next) => {
    res.status(error.status ?? 500).end();
  }) satisfies ErrorRequestHandler);
  return request(app);
}

describe("public mail asset headers", () => {
  it.each(Object.values(MAIL_BRAND_FONT_PATHS))("serves the versioned font /%s", async (path) => {
    await fixture().get(`/${path}`).set("Origin", origin).expect(200)
      .expect("Content-Type", "font/woff2").expect("Cache-Control", cache)
      .expect("Access-Control-Allow-Origin", "*").expect("Cross-Origin-Resource-Policy", "cross-origin")
      .expect(({ headers }) => expect(headers["access-control-allow-credentials"]).toBeUndefined());
  });

  it.each(Object.values(MAIL_BRAND_LOGO_PATHS))("allows cross-site no-CORS display of /%s, not CORS reads", async (path) => {
    await fixture().get(`/${path}`).set("Sec-Fetch-Site", "cross-site").set("Sec-Fetch-Mode", "no-cors")
      .set("Sec-Fetch-Dest", "image").expect(200).expect("Content-Type", "image/png")
      .expect("Cache-Control", cache).expect("Cross-Origin-Resource-Policy", "cross-origin")
      .expect(({ headers }) => expect(headers["access-control-allow-origin"]).toBeUndefined());
  });

  it("uses the same asset headers on HEAD and revalidation", async () => {
    const http = fixture();
    const result = await http.head(font).expect(200).expect("Cache-Control", cache)
      .expect("Access-Control-Allow-Origin", "*").expect("Cross-Origin-Resource-Policy", "cross-origin");
    await http.get(font).set("If-None-Match", result.headers.etag as string).expect(304)
      .expect("Cache-Control", cache).expect("Access-Control-Allow-Origin", "*");
  });

  it.each([
    ["/fonts/inter-400.woff2", 200, "no-cache"],
    ["/fonts/LICENSE.txt", 200, "no-cache"],
    [`/fonts/%69nter-${MAIL_BRAND_FONT_PATHS[400].split("inter-")[1]}`, 200, "no-cache"],
    [font.toUpperCase(), 404, undefined],
    ["/fonts/not-mail-v2026101502.woff2", 404, undefined],
    [`/${BRAND_ASSETS.documentLogo.path}`, 200, cache],
    [`/${BRAND_ASSETS.light.horizontal.path}`, 200, cache],
    ["/offline.html", 200, "no-cache"],
    ["/api/example", 200, undefined],
  ] as const)("leaves %s outside the mail asset policy", async (path, status, caching) => {
    await fixture().get(path).set("Origin", origin).expect(status).expect("Cross-Origin-Resource-Policy", "same-origin")
      .expect(({ headers }) => {
        expect(headers["access-control-allow-origin"]).toBeUndefined();
        expect(headers["cache-control"]).toBe(caching);
      });
  });

  it("keeps the existing preview policy on other assets and respects an upstream no-store", async () => {
    await fixture(undefined, "same-site", true).get(font).expect(200).expect("Cache-Control", "no-store")
      .expect("Cross-Origin-Resource-Policy", "same-site")
      .expect(({ headers }) => expect(headers["access-control-allow-origin"]).toBeUndefined());
    await fixture(undefined, "same-site").get("/fonts/inter-400.woff2").expect(200)
      .expect("Cross-Origin-Resource-Policy", "same-site");
  });

  it("does not grant asset headers on preflight, missing-file responses or send errors", async () => {
    const http = fixture();
    const noGrant = ({ headers }: { headers: Record<string, unknown> }) => {
      expect(headers["access-control-allow-origin"]).toBeUndefined();
      expect(headers["cache-control"]).toBeUndefined();
    };
    await http.options(font).set("Origin", origin).set("Access-Control-Request-Method", "GET").expect(404)
      .expect("Cross-Origin-Resource-Policy", "same-origin").expect(noGrant);
    await fixture(resolve(import.meta.dirname, "../../client/public/brand")).get(font).expect(404)
      .expect("Cross-Origin-Resource-Policy", "same-origin").expect(noGrant);
    await http.get(font).set("Range", "bytes=999999999-").expect(416)
      .expect("Cross-Origin-Resource-Policy", "same-origin").expect(noGrant);
    await http.get(font).set("If-Match", '"not-the-etag"').expect(412)
      .expect("Cross-Origin-Resource-Policy", "same-origin").expect(noGrant);
  });
});
