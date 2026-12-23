/**
 * Increment 24 (R1): the workflow export is limited under the "expensive" class through the HTTP layer, using the
 * real orders router's procedure meta. SYNTHETIC data.
 */
import { Router } from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../../server/config/env.js";
import { createApp } from "../../server/http/app.js";
import { ordersRouter } from "../../server/modules/orders/router.js";
import { deriveSessionCsrfToken } from "../../server/security/csrf.js";
import { router } from "../../server/trpc/trpc.js";
import { HEADER_CSRF } from "../../shared/sessionTransportHeaders.js";
import { createTestDeps, fakePrincipal, silentLogger } from "../helpers/fakes.js";

vi.mock("../../server/trpc/root.js", () => ({ appRouter: undefined }));
vi.mock("../../server/http/moduleRoutes.js", () => ({ createModuleHttpRouter: vi.fn() }));
vi.mock("../../server/modules/integrations/http.js", () => ({ registerSignedIntegrationWebhooks: vi.fn() }));

const HOST = "my.readypackets.test";
const ORIGIN = `https://${HOST}`;
const TOKEN = "synthetic-session-workflow-export";
const EXPORT = "/api/trpc/orders.admin.workflows.transfer.export";
const STATUS = "/api/trpc/orders.admin.workflows.transfer.status";

function harness() {
  const h = createTestDeps();
  const principal = fakePrincipal({ sessionId: "synthetic-session-id-workflow-export", role: "admin", stepUpAt: h.clock.now() });
  const csrf = deriveSessionCsrfToken(principal.sessionId, principal.csrfSecret);
  h.services.sessionResolver = { resolve: vi.fn(async ({ token }: { token: string | undefined }) => (token === TOKEN ? principal : null)) };
  h.services.platform = { readiness: vi.fn(async () => ({ ready: true, state: "ok" })) } as unknown as typeof h.services.platform;
  h.services.logger = { ...silentLogger };
  const exportPackage = vi.fn(async () => ({ packageText: "{}", fileName: "workflows.json", workflowCount: 0 }));
  const status = vi.fn(async () => ({ enabled: true }));
  h.services.orders = { workflowTransfer: { exportPackage, status } } as unknown as typeof h.services.orders;
  const trpcRouter = router({ orders: ordersRouter });
  return { h, csrf, exportPackage, status, http: request(createApp(h.services, { trpcRouter, moduleRouter: Router() })) };
}

function cookies(config: AppConfig, csrf: string): string {
  return [`${config.sessionCookieName}=${encodeURIComponent(TOKEN)}`, `${config.csrfCookieName}=${encodeURIComponent(csrf)}`].join("; ");
}

describe("workflow export rate limit (increment 24, R1)", () => {
  it("orders.admin.workflows.transfer.export is consumed under the expensive class", async () => {
    const { h, csrf, http, exportPackage } = harness();
    await http.post(EXPORT).set("Host", HOST).set("Origin", ORIGIN).set("Cookie", cookies(h.config, csrf)).set(HEADER_CSRF, csrf)
      .send({ json: { selection: { all: true } } });
    expect(h.rateLimiter.calls.map((c) => c.category)).toContain("expensive");
    expect(exportPackage).toHaveBeenCalledTimes(1);
  });

  it("refuses the export with 429 RATE_LIMITED when the expensive class is exhausted, before the service runs; an api-class sibling is unaffected", async () => {
    const { h, csrf, http, exportPackage, status } = harness();
    h.rateLimiter.blocked.add("expensive");
    const refused = await http.post(EXPORT).set("Host", HOST).set("Origin", ORIGIN).set("Cookie", cookies(h.config, csrf)).set(HEADER_CSRF, csrf)
      .send({ json: { selection: { all: true } } }).expect(429);
    expect(refused.body.error.json.data.safe.reasonCode).toBe("RATE_LIMITED");
    expect(exportPackage).not.toHaveBeenCalled();
    await http.get(STATUS).set("Host", HOST).set("Origin", ORIGIN).set("Cookie", cookies(h.config, csrf)).set(HEADER_CSRF, csrf).expect(200);
    expect(status).toHaveBeenCalledTimes(1);
  });
});
