/**
 * Increment 21 (R24): the two bulk policy procedures reuse the EXISTING expanded JSON path
 * (single call, valid session + CSRF, 4 MiB + 256 KiB cap). Everything else keeps 256 KiB. SYNTHETIC data.
 */
import { Router } from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AppConfig } from "../../server/config/env.js";
import { createApp } from "../../server/http/app.js";
import { deriveSessionCsrfToken } from "../../server/security/csrf.js";
import { protectedProcedure, publicProcedure, router } from "../../server/trpc/trpc.js";
import { HEADER_CSRF } from "../../shared/sessionTransportHeaders.js";
import { createTestDeps, fakePrincipal, silentLogger } from "../helpers/fakes.js";

vi.mock("../../server/trpc/root.js", () => ({ appRouter: undefined }));
vi.mock("../../server/http/moduleRoutes.js", () => ({ createModuleHttpRouter: vi.fn() }));
vi.mock("../../server/modules/integrations/http.js", () => ({ registerSignedIntegrationWebhooks: vi.fn() }));

const HOST = "my.readypackets.test";
const ORIGIN = `https://${HOST}`;
const TOKEN = "synthetic-session-bulk";
const principal = fakePrincipal({ sessionId: "synthetic-session-id-bulk", role: "admin" });
const csrf = deriveSessionCsrfToken(principal.sessionId, principal.csrfSecret);
const TOKEN_CUSTOMER = "synthetic-session-customer";
const customer = fakePrincipal({ sessionId: "synthetic-session-id-customer", role: "customer" });
const csrfCustomer = deriveSessionCsrfToken(customer.sessionId, customer.csrfSecret);
const TOKEN_PENDING = "synthetic-session-pending";
const pending = fakePrincipal({ sessionId: "synthetic-session-id-pending", role: "admin", state: "remediation", pendingSteps: ["mfa_challenge"] });
const csrfPending = deriveSessionCsrfToken(pending.sessionId, pending.csrfSecret);
const BASE = "/api/trpc/compliance.policies.admin";

function harness() {
  const h = createTestDeps();
  h.services.sessionResolver = { resolve: vi.fn(async ({ token }: { token: string | undefined }) => (
    token === TOKEN ? principal : token === TOKEN_CUSTOMER ? customer : token === TOKEN_PENDING ? pending : null
  )) };
  h.services.platform = { readiness: vi.fn(async () => ({ ready: true, state: "ok" })) } as unknown as typeof h.services.platform;
  h.services.logger = { ...silentLogger };
  const effect = vi.fn();
  const sized = protectedProcedure.input(z.object({ text: z.string() })).mutation(({ input }) => {
    effect();
    return { bytes: Buffer.byteLength(input.text) };
  });
  const trpcRouter = router({
    open: publicProcedure.query(() => "ok"),
    compliance: router({ policies: router({
      publicTerms: publicProcedure.input(z.object({ text: z.string() }).optional()).mutation(() => { effect(); return null; }),
      admin: router({ bulkPreview: sized, bulkCreate: sized, createDocument: sized }),
    }) }),
    orders: router({ admin: router({ workflows: router({ transfer: router({ preview: sized, applyImport: sized }) }) }) }),
  });
  return { h, effect, http: request(createApp(h.services, { trpcRouter, moduleRouter: Router() })) };
}

function cookies(config: AppConfig, bearer: string | undefined, token: string): string {
  return [
    ...(bearer ? [`${config.sessionCookieName}=${encodeURIComponent(bearer)}`] : []),
    `${config.csrfCookieName}=${encodeURIComponent(token)}`,
  ].join("; ");
}

describe("R24 bulk policy request bodies", () => {
  const over256k = { json: { text: "x".repeat(1024 * 1024) } }; // 1 MiB, well over 256 KiB, under the cap

  it("accepts a body above 256 KiB for bulkPreview and bulkCreate only with a valid session and CSRF", async () => {
    const { h, http, effect } = harness();
    for (const name of ["bulkPreview", "bulkCreate"]) {
      const res = await http.post(`${BASE}.${name}`).set("Host", HOST).set("Origin", ORIGIN)
        .set("Cookie", cookies(h.config, TOKEN, csrf)).set(HEADER_CSRF, csrf).send(over256k).expect(200);
      expect(res.body.result.data.json.bytes).toBe(1024 * 1024);
    }
    expect(effect).toHaveBeenCalledTimes(2);
  });

  it("keeps the 256 KiB refusal for every other procedure, including the public terms read", async () => {
    const { h, http, effect } = harness();
    for (const path of [`${BASE}.createDocument`, "/api/trpc/compliance.policies.publicTerms", `${BASE}.bulk%50review`]) {
      await http.post(path).set("Host", HOST).set("Origin", ORIGIN)
        .set("Cookie", cookies(h.config, TOKEN, csrf)).set(HEADER_CSRF, csrf).send(over256k).expect(413);
    }
    expect(effect).not.toHaveBeenCalled();
  });

  it("refuses unauthenticated, bad-CSRF, batched and over-cap bulk calls before any effect", async () => {
    const { h, http, effect } = harness();
    const path = `${BASE}.bulkPreview`;
    const anonCsrf = "synthetic-anon-csrf";
    const anon = await http.post(path).set("Host", HOST).set("Origin", ORIGIN)
      .set("Cookie", cookies(h.config, undefined, anonCsrf)).set(HEADER_CSRF, anonCsrf).send(over256k);
    expect([401, 403]).toContain(anon.status);
    const badCsrf = await http.post(path).set("Host", HOST).set("Origin", ORIGIN)
      .set("Cookie", cookies(h.config, TOKEN, csrf)).set(HEADER_CSRF, `${csrf}x`).send(over256k).expect(403);
    expect(badCsrf.body.error.json.data.safe.reasonCode).toBe("CSRF_INVALID");
    await http.post(`${path}?batch=1`).set("Host", HOST).set("Origin", ORIGIN)
      .set("Cookie", cookies(h.config, TOKEN, csrf)).set(HEADER_CSRF, csrf).send({ 0: over256k }).expect(400);
    const oversized = await http.post(`${BASE}.bulkCreate`).set("Host", HOST).set("Origin", ORIGIN)
      .set("Cookie", cookies(h.config, TOKEN, csrf)).set(HEADER_CSRF, csrf)
      .send({ json: { text: "x".repeat(4 * 1024 * 1024 + 256 * 1024) } }).expect(413);
    expect(oversized.body.error.json.data.safe.reasonCode).toBe("BODY_TOO_LARGE");
    expect(effect).not.toHaveBeenCalled();
  });

  it("refuses a customer session and an MFA-pending session BEFORE buffering, on policy and workflow paths", async () => {
    const { h, http, effect } = harness();
    for (const path of [`${BASE}.bulkPreview`, `${BASE}.bulkCreate`, "/api/trpc/orders.admin.workflows.transfer.preview", "/api/trpc/orders.admin.workflows.transfer.applyImport"]) {
      for (const [token, token_csrf] of [[TOKEN_CUSTOMER, csrfCustomer], [TOKEN_PENDING, csrfPending]] as const) {
        const res = await http.post(path).set("Host", HOST).set("Origin", ORIGIN)
          .set("Cookie", cookies(h.config, token, token_csrf)).set(HEADER_CSRF, token_csrf)
          // Malformed on purpose: a refusal before buffering never reaches the JSON parser.
          .type("application/json").send(`{"json":"${"x".repeat(300 * 1024)}`).expect(403);
        expect(res.body.error.json.data.safe.reasonCode).toBe("CAPABILITY_NOT_GRANTED");
      }
    }
    expect(effect).not.toHaveBeenCalled();
  });
});
