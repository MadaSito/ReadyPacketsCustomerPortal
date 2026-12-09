/**
 * Increment 17 (R4): the pre-handoff guard on the SMTP mail adapter.
 *
 * The guard runs after endpoint preparation (DNS pinning, TLS options, transport creation) and immediately before
 * the single `sendMail`. A refusal, a throw, an abort or a deadline that passed during preparation stops the send
 * with no submission and no retry; provider health is untouched. Synthetic data only; no code values appear here.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Logger, SessionPrincipal, Tx } from "../../core/types.js";
import { createTestDeps, fakePrincipal, withTestRequest, type TestHarness } from "../../../tests/helpers/fakes.js";
import { createTestDb, type TestDb } from "../../../tests/helpers/testDb.js";
import { createSettingsStore } from "../platform/settingsStore.js";
import { platformSettings } from "../platform/schema.js";
import { flagKey } from "../platform/settingsRegistry.js";
import { createIntegrationsModule, type IntegrationsModule } from "./index.js";
import { INTEGRATIONS_SMTP_FLAG } from "./settings.js";
import { integrationEgressAllowlist, integrationProviderChecks, integrationWebhookEvents } from "./schema.js";
import { SMTP_HANDOFF_REFUSED, type SmtpSendInput } from "./smtp.js";

const RECIPIENT = "zeus.greene@example.test";
const SENTINEL_BODY = "SYNTHETIC-HANDOFF-BODY-MARKER";

describe("increment 17 — SMTP adapter pre-handoff guard (R4)", () => {
  let tdb: TestDb;
  let h: TestHarness;
  let mod: IntegrationsModule;
  let events: string[];
  let submissions: number;
  let onDnsLookup: (() => void) | null;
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
    events = [];
    submissions = 0;
    onDnsLookup = null;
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
    mod = createIntegrationsModule(h.deps, {
      egress: {
        dnsLookup: async () => {
          events.push("dns");
          onDnsLookup?.();
          return [{ address: "93.184.216.34", family: 4 }];
        },
      },
      smtpTransportFactory: () => {
        events.push("transport");
        return {
          sendMail: async (msg) => {
            submissions += 1;
            events.push("submit");
            return { accepted: [msg.to], rejected: [] };
          },
          close: () => { events.push("close"); },
        };
      },
    });
    h.services.integrations = mod;
    const now = h.clock.now();
    const admin = fakePrincipal({
      userId: 1, role: "admin", state: "full", pendingSteps: [], authenticatedAt: now, mfaVerifiedAt: now, stepUpAt: now,
    });
    await withTestRequest(() => mod.smtp.updateConfig(admin, {
      enabled: true, host: "smtp.public-mail.example", port: 587, tlsMode: "starttls", username: "synthetic-user",
      password: "synthetic-smtp-password-0001", fromAddress: "portal-sender@example.test", fromName: "ReadyPackets",
    }), admin);
    events = [];
  });

  const message = (beforeHandoff?: () => Promise<boolean>, signal = new AbortController().signal): SmtpSendInput => ({
    to: RECIPIENT,
    subject: "Your ReadyPackets sign-in code",
    text: SENTINEL_BODY,
    html: `<p>${SENTINEL_BODY}</p>`,
    signal,
    ...(beforeHandoff ? { beforeHandoff } : {}),
  });

  const providerChecks = () => tdb.db.select().from(integrationProviderChecks);

  it("guard allows: runs once after endpoint preparation, immediately before the single submission", async () => {
    let calls = 0;
    const result = await mod.smtp.send(message(async () => {
      calls += 1;
      events.push("guard");
      return true;
    }));
    expect(result).toEqual({ outcome: "accepted" });
    expect(calls).toBe(1);
    expect(submissions).toBe(1);
    expect(events).toEqual(["dns", "transport", "guard", "submit", "close"]);
  });

  it("guard refuses: no submission, content-free refusal, provider health untouched, transport closed", async () => {
    const result = await mod.smtp.send(message(async () => false));
    expect(result).toEqual({ outcome: "rejected", retryable: false, safeDetail: SMTP_HANDOFF_REFUSED });
    expect(submissions).toBe(0);
    expect(events).toContain("close");
    expect(await providerChecks()).toHaveLength(0);
    const logged = logLines.join("\n");
    expect(logged).not.toContain(SENTINEL_BODY);
    expect(logged).not.toContain(RECIPIENT);
  });

  it("guard throws: treated as a refusal, the thrown detail is not surfaced", async () => {
    const result = await mod.smtp.send(message(async () => {
      throw new Error("guard-internal-detail");
    }));
    expect(result).toEqual({ outcome: "rejected", retryable: false, safeDetail: SMTP_HANDOFF_REFUSED });
    expect(submissions).toBe(0);
    expect(logLines.join("\n")).not.toContain("guard-internal-detail");
  });

  it("a non-boolean truthy guard answer is not consent", async () => {
    const result = await mod.smtp.send(message((async () => 1) as unknown as () => Promise<boolean>));
    expect(result).toMatchObject({ outcome: "rejected", safeDetail: SMTP_HANDOFF_REFUSED });
    expect(submissions).toBe(0);
  });

  it("deadline passed during preparation: the guard sees the later time and refuses before submission", async () => {
    const deadline = h.clock.now().getTime() + 1_000;
    onDnsLookup = () => h.clock.advance(5_000);
    const result = await mod.smtp.send(message(async () => h.clock.now().getTime() < deadline));
    expect(events[0]).toBe("dns");
    expect(result).toMatchObject({ outcome: "rejected", retryable: false, safeDetail: SMTP_HANDOFF_REFUSED });
    expect(submissions).toBe(0);
  });

  it("abort during the guard check stops the send even if the guard answers true", async () => {
    const controller = new AbortController();
    const result = await mod.smtp.send(message(async () => {
      controller.abort();
      return true;
    }, controller.signal));
    expect(result).toMatchObject({ outcome: "rejected", retryable: false, safeDetail: SMTP_HANDOFF_REFUSED });
    expect(submissions).toBe(0);
  });

  it("not configured: the guard is never consulted and nothing is submitted", async () => {
    await h.deps.settings.set(flagKey(INTEGRATIONS_SMTP_FLAG.flag), false);
    let calls = 0;
    const result = await mod.smtp.send(message(async () => { calls += 1; return true; }));
    expect(result).toEqual({ outcome: "not_configured" });
    expect(calls).toBe(0);
    expect(submissions).toBe(0);
  });

  it("mail without a guard is unchanged", async () => {
    expect(await mod.smtp.send(message())).toEqual({ outcome: "accepted" });
    expect(submissions).toBe(1);
  });
});
