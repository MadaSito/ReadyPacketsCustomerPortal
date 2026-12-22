/**
 * Increment 25 (D10.6, M1 part 3, A1, B5, B10.4–5): the entry-point manifest is complete and the gate decision is
 * exact. Pure tests: no database, no network. SYNTHETIC data only.
 */
import { describe, expect, it } from "vitest";
import { effectiveMfaMethod, MFA_METHODS } from "../../../shared/mfaMethod.js";
import { TRANSITION_STEPS, type TransitionStep } from "../../../shared/domain.js";
import { createModuleHttpRouter } from "../../http/moduleRoutes.js";
import { appRouter } from "../../trpc/root.js";
import {
  APP_READ_ONLY_PATHS,
  FACTORY_RESET_PROCEDURES,
  KNOWN_WRITER_GETS,
  MODULE_ROUTES,
  NAMED_REFUSED,
  TRPC_ALWAYS,
  TRPC_FULL_SESSION_ONLY,
  TRPC_READS,
  TRPC_SIGN_IN_STEPS,
  decideBatch,
  decideHttp,
  decideProcedure,
  matchModuleRoute,
  type GateSession,
} from "./entryPoints.js";

type Layer = { route?: { path: string; methods: Record<string, boolean> }; handle?: { stack?: Layer[] }; rawPath?: string };

/** Registration-only stand-in: module route registration must not touch services, but some read config lazily. */
const inert = (): unknown =>
  new Proxy(function inertService() {}, {
    get: (_t, key) => (key === "then" ? undefined : key === Symbol.toPrimitive ? () => "inert" : inert()),
    apply: () => inert(),
  });

function liveModuleRoutes(): string[] {
  const api = createModuleHttpRouter(inert() as never) as unknown as { stack: Layer[] };
  const out: string[] = [];
  const walk = (stack: Layer[], prefix: string) => {
    for (const layer of stack) {
      if (layer.route) {
        for (const method of Object.keys(layer.route.methods)) out.push(`${method.toUpperCase()} ${prefix}${layer.route.path}`);
      } else if (layer.handle?.stack) {
        walk(layer.handle.stack, prefix + (layer.rawPath ?? ""));
      }
    }
  };
  walk(api.stack, "");
  return out.sort();
}

const procedures = appRouter._def.procedures as unknown as Record<string, { _def: { type: "query" | "mutation" | "subscription" } }>;
const typeOf = (path: string) => procedures[path]?._def.type;
/** Checkpoint 1: the runner procedures are not mounted until the reviewer's read; remove this list when they are. */
const NOT_YET_MOUNTED = ["factoryReset.start", "factoryReset.continue", "factoryReset.abandon"];

const full: GateSession = { state: "full", pendingSteps: [] };
const step = (first: TransitionStep, ...rest: TransitionStep[]): GateSession => ({ state: "remediation", pendingSteps: [first, ...rest] });
const everySession: (GateSession | null)[] = [null, full, ...TRANSITION_STEPS.map((s) => step(s))];

describe("Express route manifest (B5.1)", () => {
  it("lists exactly the module raw routes that are mounted", () => {
    const declared = MODULE_ROUTES.map((r) => `${r.method} ${r.path}`).sort();
    expect(liveModuleRoutes()).toEqual(declared);
  });

  it("never classifies a known writer GET as read-only (L-C)", () => {
    for (const path of KNOWN_WRITER_GETS) {
      const entry = MODULE_ROUTES.find((r) => r.method === "GET" && r.path === path);
      expect(entry, path).toBeDefined();
      expect(entry!.effect, path).toBe("writer");
    }
  });

  it("refuses writer routes whatever their method and admits read-only ones", () => {
    expect(decideHttp("GET", "/api/identity/sso/start")).toBe(false);
    expect(decideHttp("GET", "/api/identity/sso/callback")).toBe(false);
    expect(decideHttp("GET", "/api/storage/oauth/callback/sharepoint")).toBe(false);
    expect(decideHttp("GET", "/api/files/playback/01J0000000000000000000000A")).toBe(false);
    expect(decideHttp("GET", "/api/files/orders/01J0000000000000000000000A/01J0000000000000000000000B/document")).toBe(false);
    expect(decideHttp("POST", "/api/files/upload/01J0000000000000000000000A")).toBe(false);
    expect(decideHttp("GET", "/api/identity/saml/metadata")).toBe(true);
    expect(decideHttp("HEAD", "/api/identity/saml/metadata")).toBe(true);
    expect(decideHttp("GET", "/api/storage/oauth/redirect-uri/sharepoint")).toBe(true);
    expect(matchModuleRoute("GET", "/api/storage/oauth/redirect-uri/a/b")).toBeUndefined();
  });

  it("refuses the isolated routers, the SAML ACS, signed webhooks, mail preview and unknown API paths", () => {
    for (const [method, path] of [
      ["GET", "/api/v1/orders"], ["POST", "/api/v1/orders"], ["POST", "/api/webhooks/inbound/x"],
      ["POST", "/api/payments/webhooks/stripe"], ["GET", "/api/payments/return/x"], ["POST", "/api/identity/saml/acs"],
      ["POST", "/api/integrations/webhooks/stripe"], ["GET", "/api/mail/preview/" + "a".repeat(32)],
      ["GET", "/api/unknown"], ["GET", "/api"],
    ] as const) {
      expect(decideHttp(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("admits probes and the static shell, never a non-GET outside /api", () => {
    for (const path of ["/healthz", "/readyz", "/robots.txt", "/", "/assets/app.js", "/admin/factory-reset"]) {
      expect(decideHttp("GET", path), path).toBe(true);
      expect(decideHttp("HEAD", path), path).toBe(true);
      expect(decideHttp("POST", path), path).toBe(false);
    }
    for (const path of APP_READ_ONLY_PATHS) {
      expect(decideHttp("GET", path)).toBe(true);
      expect(decideHttp("POST", path)).toBe(false);
    }
  });
});

describe("tRPC allowlist (A1, B5.4–B5.8)", () => {
  it("names only procedures that exist, with the expected kind", () => {
    const named = [...TRPC_ALWAYS, ...TRPC_FULL_SESSION_ONLY, ...Object.keys(TRPC_SIGN_IN_STEPS), ...TRPC_READS, ...NAMED_REFUSED]
      .filter((p) => !NOT_YET_MOUNTED.includes(p));
    for (const p of NOT_YET_MOUNTED) expect(typeOf(p), `${p} is mounted: drop it from NOT_YET_MOUNTED`).toBeUndefined();
    expect(named.filter((p) => typeOf(p) === undefined)).toEqual([]);
    for (const p of TRPC_READS) expect(typeOf(p), p).toBe("query");
    for (const p of [...TRPC_FULL_SESSION_ONLY, ...Object.keys(TRPC_SIGN_IN_STEPS), "identity.signIn", "identity.signOut"]) {
      expect(typeOf(p), p).toBe("mutation");
    }
  });

  it("is exactly nine factory-reset paths, no wildcard", () => {
    expect(FACTORY_RESET_PROCEDURES).toHaveLength(9);
    expect(decideProcedure("factoryReset.somethingElse", full)).toBe(false);
    expect(decideProcedure("factoryReset", full)).toBe(false);
  });

  it("refuses every procedure not on the list, in every session state", () => {
    const allowedSomewhere = new Set([...TRPC_ALWAYS, ...TRPC_FULL_SESSION_ONLY, ...Object.keys(TRPC_SIGN_IN_STEPS), ...TRPC_READS]);
    const leaks: string[] = [];
    for (const path of Object.keys(procedures)) {
      if (allowedSomewhere.has(path)) continue;
      for (const session of everySession) if (decideProcedure(path, session)) leaks.push(path);
    }
    expect(leaks).toEqual([]);
  });

  it("refuses the named elective changes in every session state (A1, B10.5)", () => {
    for (const path of NAMED_REFUSED) {
      for (const session of everySession) expect(decideProcedure(path, session), `${path} ${JSON.stringify(session)}`).toBe(false);
    }
  });

  it("admits a sign-in step only as the server-set first step of a session that is not full", () => {
    for (const [path, required] of Object.entries(TRPC_SIGN_IN_STEPS)) {
      expect(decideProcedure(path, step(required)), path).toBe(true);
      expect(decideProcedure(path, full), `${path} from a full session`).toBe(false);
      expect(decideProcedure(path, null), `${path} without a session`).toBe(false);
      const other = TRANSITION_STEPS.find((s) => s !== required)!;
      expect(decideProcedure(path, step(other, required)), `${path} when not first`).toBe(false);
    }
  });

  it("allows forced enrolment only (B5.8): never from a full session", () => {
    expect(decideProcedure("assurance.beginTotpEnrollment", step("enroll_mfa"))).toBe(true);
    expect(decideProcedure("assurance.beginTotpEnrollment", full)).toBe(false);
    expect(decideProcedure("assurance.confirmTotpEnrollment", step("acknowledge_recovery_codes"))).toBe(false);
  });

  it("allows step-up only from a full session", () => {
    expect(decideProcedure("assurance.stepUp", full)).toBe(true);
    expect(decideProcedure("assurance.stepUp", step("mfa_challenge"))).toBe(false);
    expect(decideProcedure("assurance.stepUp", null)).toBe(false);
  });

  it("refuses a whole batch when one path is refused (B5.5)", () => {
    expect(decideBatch(["identity.me", "factoryReset.current"], full)).toEqual({ allow: true });
    expect(decideBatch(["identity.me", "orders.admin.list"], full)).toEqual({ allow: false, path: "orders.admin.list" });
    expect(decideBatch([], full)).toEqual({ allow: false });
  });
});

describe("premise of removing sendEmailCode from the allowlist (lead, B10.4)", () => {
  it("an administrator-role account never has the e-mail method in effect, whatever is stored", () => {
    for (const mfaMethod of MFA_METHODS) {
      for (const authSource of ["local", "saml", "entra"] as const) {
        expect(effectiveMfaMethod({ role: "admin", authSource, mfaMethod })).toBe("authenticator");
      }
    }
  });
});
