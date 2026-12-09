/**
 * Increment 17 (R4): the pre-handoff guard on the Microsoft Graph mail adapter.
 *
 * The jobs module passes a one-shot `beforeHandoff` callback for the e-mail code message. The Graph adapter must run
 * it after token acquisition and egress policy/DNS preparation and immediately before the single `sendMail` POST.
 * Any refusal (false, a throw, an abort or a deadline that passed during preparation) stops the send with no wire
 * write, and a 401 (token eviction) never replays the POST. Synthetic data only; no code values appear here.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Logger, SessionPrincipal, Tx } from "../../../core/types.js";
import { createTestDeps, fakePrincipal, withTestRequest, type TestHarness } from "../../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../../tests/helpers/testDb.js";
import type { MailTransport, MailTransportMessage } from "../../jobs/mailPorts.js";
import "../../jobs/mailSettings.js";
import { createSettingsStore } from "../../platform/settingsStore.js";
import { platformSettings } from "../../platform/schema.js";
import { createIntegrationsModule, type EgressFetchResponse } from "../index.js";
import { integrationEgressAllowlist, integrationProviderChecks, integrationWebhookEvents } from "../schema.js";
import { GRAPH_HANDOFF_REFUSED } from "./service.js";

const TENANT_GUID = "11111111-2222-4333-8444-555555555555";
const CLIENT_GUID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const SYNTHETIC_CLIENT_SECRET = "synthetic-graph-client-credential-ABC1";
const SYNTHETIC_BEARER = "synthetic.bearer.token-value";
const SENDER = "portal-sender@example.test";
const RECIPIENT = "zeus.greene@example.test";
const SENTINEL_BODY = "SYNTHETIC-HANDOFF-BODY-MARKER";

type MailBehaviour = "202" | "401";

describe("increment 17 — Graph adapter pre-handoff guard (R4)", () => {
  let tdb: TestDb;
  let h: TestHarness;
  let transport: MailTransport;
  let behaviour: MailBehaviour;
  let events: string[];
  let tokenRequests: number;
  let mailPosts: number;
  let onTokenIssued: (() => void) | null;
  let logLines: string[];

  const captureLogger = (): Logger => {
    const write = (level: string) => (...args: unknown[]) => { logLines.push(`${level}:${JSON.stringify(args)}`); };
    const logger: Logger = { debug: write("debug"), info: write("info"), warn: write("warn"), error: write("error"), child: () => logger };
    return logger;
  };

  beforeAll(async () => {
    tdb = await createTestDb({
      schema: { platformSettings, integrationEgressAllowlist, integrationProviderChecks, integrationWebhookEvents },
    });
  });

  afterAll(async () => {
    await tdb.cleanup();
  });

  beforeEach(async () => {
    await tdb.db.delete(integrationEgressAllowlist);
    await tdb.db.delete(integrationProviderChecks);
    await tdb.db.delete(integrationWebhookEvents);
    await tdb.db.delete(platformSettings);
    behaviour = "202";
    events = [];
    tokenRequests = 0;
    mailPosts = 0;
    onTokenIssued = null;
    logLines = [];

    h = createTestDeps({ db: tdb.db });
    h.deps.logger = captureLogger();
    const settings = createSettingsStore({
      db: tdb.db, clock: h.clock, logger: h.deps.logger, crypto: h.deps.crypto, audit: h.audit,
    });
    h.deps.settings = settings;
    h.services.settings = settings;
    (h.services as unknown as { identity: unknown }).identity = {
      getUser: async (userId: number) => ({
        id: userId, publicId: "01JADMINUSER00000000000001", role: "admin", status: "active",
        email: "admin-self@example.test", name: "Zeus Greene", customerRef: null, emailVerified: true,
        authSource: "local", mustChangePassword: false, hasPassword: true, createdAt: h.clock.now(), version: 1,
      }),
      sessions: { assertCurrent: async (p: SessionPrincipal, _tx?: Tx) => p },
    };

    const dns = new Map([
      ["login.microsoftonline.com", [{ address: "40.126.32.10", family: 4 as const }]],
      ["graph.microsoft.com", [{ address: "20.190.159.2", family: 4 as const }]],
    ]);
    const mod = createIntegrationsModule(h.deps, {
      egress: {
        dnsLookup: async (host) => {
          events.push(`dns:${host}`);
          const hit = dns.get(host);
          if (!hit) throw new Error("ENOTFOUND");
          return hit;
        },
        httpsRequester: async (_pinned, url): Promise<EgressFetchResponse> => {
          if (url.hostname === "login.microsoftonline.com") {
            tokenRequests += 1;
            events.push("token");
            onTokenIssued?.();
            return {
              status: 200,
              headers: { "content-type": "application/json" },
              body: Buffer.from(JSON.stringify({ token_type: "Bearer", expires_in: 3600, access_token: SYNTHETIC_BEARER })),
            };
          }
          if (url.pathname.endsWith("/sendMail")) {
            mailPosts += 1;
            events.push("post");
            if (behaviour === "401") {
              return { status: 401, headers: {}, body: Buffer.from(JSON.stringify({ error: { code: "InvalidAuthenticationToken" } })) };
            }
            return { status: 202, headers: {}, body: Buffer.alloc(0) };
          }
          return { status: 200, headers: {}, body: Buffer.from("{}") };
        },
      },
    });
    h.services.integrations = mod;
    let registered: MailTransport | null = null;
    (h.services as unknown as { jobAdmin: unknown }).jobAdmin = {
      registerMailTransport(t: MailTransport) { registered = t; },
      async getMailSenderIdentity() { return { fromAddress: SENDER, fromName: "ReadyPackets" }; },
    };
    mod.init();
    await h.deps.settings.set("jobs.mail.sender", { fromAddress: SENDER, fromName: "ReadyPackets", replyToAddress: "" });
    const now = h.clock.now();
    const admin = fakePrincipal({
      userId: 1, role: "admin", state: "full", pendingSteps: [], mfaVerifiedAt: now, stepUpAt: now,
    });
    await withTestRequest(() => mod.graphAdmin.updateConfig(admin, {
      enabled: true, tenantId: TENANT_GUID, clientId: CLIENT_GUID, clientSecret: SYNTHETIC_CLIENT_SECRET,
      senderMailbox: SENDER, enableEgressPreset: true,
    }), admin);
    transport = registered!;
    expect(transport.key).toBe("graph");
    events = [];
  });

  const message = (beforeHandoff?: () => Promise<boolean>, signal = new AbortController().signal): MailTransportMessage => ({
    sender: { fromAddress: SENDER, fromName: "ReadyPackets" },
    to: RECIPIENT,
    subject: "Your ReadyPackets sign-in code",
    text: SENTINEL_BODY,
    html: `<p>${SENTINEL_BODY}</p>`,
    signal,
    ...(beforeHandoff ? { beforeHandoff } : {}),
  });

  const loggedText = () => logLines.join("\n");

  it("guard allows: runs once after token and DNS preparation, immediately before the single POST", async () => {
    let calls = 0;
    const result = await transport.send(message(async () => {
      calls += 1;
      events.push("guard");
      return true;
    }));
    expect(result).toMatchObject({ outcome: "accepted" });
    expect(calls).toBe(1);
    expect(mailPosts).toBe(1);
    const guardAt = events.indexOf("guard");
    expect(events.indexOf("token")).toBeLessThan(guardAt);
    expect(events.lastIndexOf("dns:graph.microsoft.com")).toBeLessThan(guardAt);
    expect(events[guardAt + 1]).toBe("post");
  });

  it("guard refuses: no POST, content-free refusal, provider health untouched", async () => {
    const result = await transport.send(message(async () => false));
    expect(result).toEqual({ outcome: "rejected", retryable: false, safeDetail: GRAPH_HANDOFF_REFUSED });
    expect(mailPosts).toBe(0);
    expect(await tdb.db.select().from(integrationProviderChecks)).toHaveLength(0);
    expect(loggedText()).not.toContain(SENTINEL_BODY);
    expect(loggedText()).not.toContain(RECIPIENT);
  });

  it("guard throws: treated as a refusal, no POST, the thrown detail is not surfaced", async () => {
    const result = await transport.send(message(async () => {
      throw new Error("guard-internal-detail");
    }));
    expect(result).toEqual({ outcome: "rejected", retryable: false, safeDetail: GRAPH_HANDOFF_REFUSED });
    expect(mailPosts).toBe(0);
    expect(JSON.stringify(result)).not.toContain("guard-internal-detail");
    expect(loggedText()).not.toContain("guard-internal-detail");
  });

  it("a non-boolean truthy guard answer is not consent", async () => {
    const result = await transport.send(message((async () => "yes") as unknown as () => Promise<boolean>));
    expect(result).toMatchObject({ outcome: "rejected", safeDetail: GRAPH_HANDOFF_REFUSED });
    expect(mailPosts).toBe(0);
  });

  it("deadline passed during preparation: the guard sees the later time and refuses before the POST", async () => {
    const deadline = h.clock.now().getTime() + 1_000;
    // Token acquisition is slow: the clock moves past the deadline while the adapter prepares.
    onTokenIssued = () => h.clock.advance(5_000);
    const result = await transport.send(message(async () => h.clock.now().getTime() < deadline));
    expect(tokenRequests).toBe(1);
    expect(result).toMatchObject({ outcome: "rejected", retryable: false, safeDetail: GRAPH_HANDOFF_REFUSED });
    expect(mailPosts).toBe(0);
  });

  it("abort during the guard check stops the send even if the guard answers true", async () => {
    const controller = new AbortController();
    const result = await transport.send(message(async () => {
      controller.abort();
      return true;
    }, controller.signal));
    expect(result).toMatchObject({ outcome: "rejected", retryable: false });
    expect(mailPosts).toBe(0);
  });

  it("401 then token refresh does not replay the POST: one guard call, one POST, never accepted", async () => {
    behaviour = "401";
    let calls = 0;
    const result = await transport.send(message(async () => {
      calls += 1;
      return true;
    }));
    expect(result.outcome).not.toBe("accepted");
    expect(result).toMatchObject({ outcome: "rejected", retryable: false });
    expect(calls).toBe(1);
    expect(mailPosts).toBe(1);
    expect(tokenRequests).toBe(1);

    // The cached token was evicted. A later, separate send mints a new token, but the jobs module's one-shot
    // callback for the earlier message refuses, so the earlier message is never submitted again.
    behaviour = "202";
    let reused = false;
    const oneShot = async () => {
      if (reused) return false;
      reused = true;
      return true;
    };
    expect(await transport.send(message(oneShot))).toMatchObject({ outcome: "accepted" });
    expect(await transport.send(message(oneShot))).toMatchObject({ outcome: "rejected", safeDetail: GRAPH_HANDOFF_REFUSED });
    expect(tokenRequests).toBe(2);
    expect(mailPosts).toBe(2);
  });

  it("mail without a guard is unchanged", async () => {
    expect(await transport.send(message())).toMatchObject({ outcome: "accepted" });
    expect(mailPosts).toBe(1);
  });
});
