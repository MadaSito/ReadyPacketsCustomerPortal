/**
 * Increment 25 (D10.2, lead's conditions on app.ts): the central gate in the HTTP stack. Fails closed, sits where the
 * contract says, leaves probes and the static shell alone. Fake services, no database. SYNTHETIC data only.
 */
import { Router } from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../../config/env.js";
import { createApp, type AppOptions } from "../../http/app.js";
import { deriveSessionCsrfToken } from "../../security/csrf.js";
import { protectedProcedure, publicProcedure, router } from "../../trpc/trpc.js";
import { HEADER_CSRF } from "../../../shared/sessionTransportHeaders.js";
import { createTestDeps, fakePrincipal, silentLogger } from "../../../tests/helpers/fakes.js";

vi.mock("../../trpc/root.js", () => ({ appRouter: undefined }));
vi.mock("../../http/moduleRoutes.js", () => ({ createModuleHttpRouter: vi.fn() }));
vi.mock("../integrations/http.js", () => ({ registerSignedIntegrationWebhooks: vi.fn() }));

const HOST = "my.readypackets.test";
const ORIGIN = `https://${HOST}`;
const TOKEN_ADMIN = "synthetic-session-admin";
const admin = fakePrincipal({ sessionId: "synthetic-session-id-admin", role: "admin" });
const csrf = deriveSessionCsrfToken(admin.sessionId, admin.csrfSecret);

function harness(held: () => Promise<boolean>, options: AppOptions = {}, config: Partial<AppConfig> = {}) {
  const h = createTestDeps({ config });
  h.services.sessionResolver = { resolve: vi.fn(async ({ token }: { token: string | undefined }) => (token === TOKEN_ADMIN ? admin : null)) };
  h.services.platform = { readiness: vi.fn(async () => ({ ready: true, state: "ok" })) } as unknown as typeof h.services.platform;
  h.services.logger = { ...silentLogger };
  const isHeld = vi.fn(held);
  h.services.factoryReset = { gate: { isHeld, heldRun: vi.fn(async () => null) } } as unknown as typeof h.services.factoryReset;
  const effect = vi.fn();
  const trpcRouter = router({
    open: publicProcedure.query(() => "open"),
    update: protectedProcedure.mutation(() => { effect(); return "updated"; }),
    identity: router({ me: protectedProcedure.query(() => "me") }),
  });
  const moduleRouter = Router();
  moduleRouter.post("/mutate", (_req, res) => { effect(); res.status(204).end(); });
  moduleRouter.get("/identity/saml/metadata", (_req, res) => { res.json({ ok: true }); });
  moduleRouter.get("/identity/sso/start", (_req, res) => { effect(); res.json({ ok: true }); });
  const app = createApp(h.services, { trpcRouter, moduleRouter, ...options });
  const cookie = [`${h.config.sessionCookieName}=${encodeURIComponent(TOKEN_ADMIN)}`, `${h.config.csrfCookieName}=${encodeURIComponent(csrf)}`].join("; ");
  const http = request(app);
  const authed = (r: request.Test) => r.set("Host", HOST).set("Origin", ORIGIN).set("Cookie", cookie).set(HEADER_CSRF, csrf);
  return { app, http, authed, effect, isHeld };
}


describe("factory reset gate in the HTTP stack", () => {
  it("passes writers while not held", async () => {
    const t = harness(async () => false);
    await t.authed(t.http.post("/api/mutate")).send({}).expect(204);
    expect(t.effect).toHaveBeenCalledTimes(1);
  });

  it("refuses a module writer, a writer GET and the public API with 503 FACTORY_RESET_IN_PROGRESS while held", async () => {
    const t = harness(async () => true);
    const post = await t.authed(t.http.post("/api/mutate")).send({});
    expect(post.status).toBe(503);
    expect(JSON.stringify(post.body)).toContain("FACTORY_RESET_IN_PROGRESS");
    expect((await t.authed(t.http.get("/api/identity/sso/start"))).status).toBe(503);
    expect((await t.http.get("/api/v1/orders").set("Host", HOST)).status).toBe(503);
    const webhook = await t.http.post("/api/payments/webhooks/stripe").set("Host", HOST).set("Content-Type", "application/json").send("{}");
    expect(webhook.status).toBe(503);
    expect(t.effect).not.toHaveBeenCalled();
    // D10.2 / lead's ruling 4(3): the non-tRPC refusals carry Retry-After for webhook senders and API clients.
    expect(webhook.headers["retry-after"]).toBe("600");
    expect(post.headers["retry-after"]).toBe("600");
  });

  it("sends Retry-After on the fail-closed refusal too", async () => {
    const t = harness(async () => { throw new Error("synthetic read failure"); });
    const res = await t.http.post("/api/payments/webhooks/stripe").set("Host", HOST).set("Content-Type", "application/json").send("{}");
    expect(res.status).toBe(503);
    expect(res.headers["retry-after"]).toBe("30");
  });

  it("admits a read-only route while held", async () => {
    const t = harness(async () => true);
    await t.authed(t.http.get("/api/identity/saml/metadata")).expect(200);
  });

  it("refuses tRPC procedures that are not allowlisted, and whole batches, while held", async () => {
    const t = harness(async () => true);
    const mutation = await t.authed(t.http.post("/api/trpc/update")).send({});
    expect(mutation.status).toBe(503);
    expect(JSON.stringify(mutation.body)).toContain("FACTORY_RESET_IN_PROGRESS");
    const query = await t.authed(t.http.get("/api/trpc/open"));
    expect(query.status).toBe(503);
    const batch = await t.authed(t.http.get("/api/trpc/identity.me,open?batch=1&input=%7B%7D"));
    expect(JSON.stringify(batch.body)).toContain("FACTORY_RESET_IN_PROGRESS");
    expect(t.effect).not.toHaveBeenCalled();
  });

  it("admits an allowlisted read without reading the run table", async () => {
    const t = harness(async () => true);
    await t.authed(t.http.get("/api/trpc/identity.me")).expect(200);
    expect(t.isHeld).not.toHaveBeenCalled();
  });

  it("fails closed: refuses when the run state cannot be read", async () => {
    const t = harness(async () => { throw new Error("synthetic database outage"); });
    const res = await t.authed(t.http.post("/api/mutate")).send({});
    expect(res.status).toBe(503);
    expect(JSON.stringify(res.body)).toContain("FACTORY_RESET_GATE_UNAVAILABLE");
    expect(JSON.stringify(res.body)).not.toContain("synthetic database outage");
    expect(t.effect).not.toHaveBeenCalled();
  });

  it("never hides the probes: /healthz and /readyz answer without reading the run table", async () => {
    const t = harness(async () => { throw new Error("synthetic database outage"); });
    await t.http.get("/healthz").set("Host", HOST).expect(200);
    const ready = await t.http.get("/readyz").set("Host", HOST);
    expect(ready.status).toBe(200);
    expect(ready.body).toEqual({ ready: true });
    expect(t.isHeld).not.toHaveBeenCalled();
  });

  it("keeps the middleware order the contract specifies (D10.2)", () => {
    const { app } = harness(async () => false);
    const stack = (app as unknown as { router: { stack: { name: string; handle: { toString(): string } }[] } }).router.stack;
    const at = (name: string) => stack.findIndex((layer) => layer.name === name);
    const http = at("factoryResetHttpGate");
    const trpc = at("factoryResetTrpcGate");
    expect(http).toBeGreaterThan(0);
    expect(trpc).toBeGreaterThan(http);
    // Directly after the admission/protection checks and directly before the isolated routers.
    expect(stack[http - 1]!.handle.toString()).toContain("protection.inspect");
    expect(stack[http + 1]!.name).toBe("router");
    // Directly after session resolution, before CSRF and before any tRPC or module dispatch.
    expect(stack[trpc - 1]!.handle.toString()).toContain("sessionResolver.resolve");
    const firstDispatch = stack.findIndex((layer, i) => i > trpc && layer.name === "router");
    const csrfCheck = stack.findIndex((layer) => layer.handle.toString().includes("CSRF_INVALID") && layer.handle.toString().includes("SAFE_METHODS"));
    expect(csrfCheck).toBeGreaterThan(trpc);
    expect(firstDispatch === -1 || firstDispatch > trpc).toBe(true);
    // No writer is mounted between the start of the stack and the HTTP gate.
    for (const layer of stack.slice(0, http)) expect(layer.name).not.toBe("router");
  });
});
