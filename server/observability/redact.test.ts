/**
 * Redaction corpus + log-injection tests for the operational logger. All values are synthetic and
 * assembled at runtime so no credential-shaped literal is committed.
 */
import { afterEach, describe, expect, it } from "vitest";
import { resolveResponse } from "@trpc/server/http";
import { z } from "zod";
import { newRequestContext, runWithRequestContext } from "../core/requestContext.js";
import { buildLogLine, createLogger, MAX_LINE_BYTES, setLogSink, type LoggerConfig } from "./logger.js";
import { buildEnvelope, projectForExternal, sanitiseAttribute } from "../modules/audit/envelope.js";
import { projectAuditEnvelopeForSiem } from "../modules/siem/projection.js";
import { publicProcedure, router } from "../trpc/trpc.js";
import { isSensitiveCodeValue, neutraliseControl, redact, safeString, scanValue, SENSITIVE_KEY } from "./redact.js";

const cfg: LoggerConfig = { logLevel: "info", serviceName: "readypackets-test", releaseRef: "test", deploymentProfile: "production" };
const repeat = (s: string, n: number) => Array.from({ length: n }, () => s).join("");
const fakeJwt = ["eyJ" + "hbGciOiJIUzI1NiJ9", "eyJ" + "zdWIiOiJ0ZXN0In0", "c2lnbmF0dXJlLXRlc3Q"].join(".");
const fakePem = "-----BEGIN " + "PRIVATE KEY-----\nTUlJQ2V4YW1wbGU=\n-----END " + "PRIVATE KEY-----";
const fakeCard = ["4111", "1111", "1111", "1111"].join(" "); // Luhn-valid test PAN
const fakeToken = repeat("Ab3_", 12);

const VALUE_CORPUS: { name: string; input: string; leak: string }[] = [
  { name: "jwt", input: `token in text ${fakeJwt} end`, leak: fakeJwt },
  { name: "pem", input: `key:\n${fakePem}`, leak: "TUlJQ2V4YW1wbGU=" },
  { name: "bearer", input: `Authorization: Bearer ${"syntheticbearer"}123456`, leak: "syntheticbearer123456" },
  { name: "basic", input: `Basic ${"dXNlcjpwYXNz"}`, leak: "dXNlcjpwYXNz" },
  { name: "url-credentials", input: `mysql://svc:${"hunter2-example"}@db.example.test/app`, leak: "hunter2-example" },
  { name: "kv-secret", input: `password=${"Correct-Horse-Example"}&x=1`, leak: "Correct-Horse-Example" },
  { name: "api_key kv", input: `api_key: ${"k-example-123"}`, leak: "k-example-123" },
  { name: "encrypted envelope", input: `blob rpenc:v1:${"kid1:abcDEF123+/="}`, leak: "abcDEF123" },
  { name: "email", input: "contact person@customer.example.test now", leak: "person@customer.example.test" },
  { name: "card", input: `pan ${fakeCard}`, leak: fakeCard },
  { name: "long token", input: `x ${fakeToken} y`, leak: fakeToken },
];

describe("redaction corpus", () => {
  for (const c of VALUE_CORPUS) {
    it(`redacts ${c.name}`, () => {
      const out = safeString(c.input);
      expect(out).not.toContain(c.leak);
      expect(out).toMatch(/\[redacted/);
    });
  }

  it("does not flag non-Luhn digit runs or ordinary words", () => {
    expect(scanValue("order 1234 5678 9012 3456").hits).not.toContain("card");
    expect(scanValue("the order was reassigned to staff").hits).toEqual([]);
  });

  it("redacts sensitive KEYS wholesale at any depth, but keeps public session ids", () => {
    const out = redact({
      password: "x",
      nested: { apiKey: "x", Authorization: "x", totp: "123456", recoveryCode: "x", csrfSecret: "x", deep: { client_secret: "x" } },
      sessionId: "sess_public",
      session_ref: "ref",
      sessionToken: "x",
      cookie: "x",
      databaseUrl: "x",
    }) as Record<string, unknown>;
    expect(out.password).toBe("[redacted]");
    expect(out.sessionToken).toBe("[redacted]");
    expect(out.cookie).toBe("[redacted]");
    expect(out.databaseUrl).toBe("[redacted]");
    expect(out.sessionId).toBe("sess_public");
    expect(out.session_ref).toBe("ref");
    const nested = out.nested as Record<string, unknown>;
    for (const k of ["apiKey", "Authorization", "totp", "recoveryCode", "csrfSecret"]) expect(nested[k]).toBe("[redacted]");
    expect((nested.deep as Record<string, unknown>).client_secret).toBe("[redacted]");
    expect(SENSITIVE_KEY.test("orderId")).toBe(false);
  });

  it("redacts promo fields in structured request logs without losing diagnostic codes or public references", () => {
    const example = ["SAVE", "EXAMPLE"].join("-");
    const fields = ["promo", "promoCode", "appliedPromoCode", "Promo_Code", "promotionCodeValue", "discount-code", "discount codes", "couponCode", "voucher_codes"];
    const log = buildLogLine(cfg, "info", "request context", {}, {
      body: Object.fromEntries(fields.map((field) => [field, example])),
      query: { promo: example },
      code: "PROMO_NOT_APPLICABLE",
      promoCodePublicId: "01EXAMPLE",
      promotionLabel: "Holiday offer",
    });
    expect(log).not.toContain(example);
    expect(JSON.parse(log)).toMatchObject({
      ctx_body: Object.fromEntries(fields.map((field) => [field, "[redacted]"])),
      query: { promo: "[redacted]" },
      code: "PROMO_NOT_APPLICABLE",
      promoCodePublicId: "01EXAMPLE",
      promotionLabel: "Holiday offer",
    });
  });

  it("redacts labelled promo values in strings, including URL parameters and JSON snippets", () => {
    const example = ["SAVE", "EXAMPLE"].join("-");
    for (const input of [`/?promoCode=${example}&next=cart`, `/#promo=${example}`, `{"discount_code":"${example}"}`]) {
      const output = safeString(input);
      expect(output).not.toContain(example);
      expect(output).toContain("[redacted:promotion-code]");
    }
    expect(safeString("promoCodePublicId=01EXAMPLE")).toBe("promoCodePublicId=01EXAMPLE");
  });

  it("is bounded: depth, keys, arrays, string length, cycles, class instances", () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect((redact(cyclic) as Record<string, unknown>).self).toBe("[circular]");
    let deep: Record<string, unknown> = { v: 1 };
    for (let i = 0; i < 10; i += 1) deep = { d: deep };
    expect(JSON.stringify(redact(deep))).toContain("[depth-limit]");
    const many = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, i]));
    expect((redact(many) as Record<string, unknown>)._truncated_keys).toBe(40);
    expect((redact(Array.from({ length: 80 }, () => 1)) as unknown[]).length).toBe(51);
    expect(String(redact("a".repeat(5000))).length).toBeLessThan(1100);
    class Secretive { get boom(): never { throw new Error("getter invoked"); } }
    expect(redact(new Secretive())).toBe("[object Secretive]");
    expect(redact(Buffer.from("raw-bytes"))).toBe("[binary 9 bytes]");
  });

  it("errors: name + safe codes only; message/stack only when stacks are allowed, and still scanned", () => {
    const err = Object.assign(new Error(`failed for person@customer.example.test with ${fakeJwt}`), { code: "ER_DUP_ENTRY" });
    const prod = redact(err) as Record<string, unknown>;
    expect(prod).toEqual({ error_name: "Error", error_code: "ER_DUP_ENTRY" });
    const dev = redact(err, { includeStacks: true }) as Record<string, unknown>;
    expect(String(dev.error_message)).not.toContain("person@customer.example.test");
    expect(String(dev.error_message)).not.toContain(fakeJwt);
  });
});

describe("log injection", () => {
  it("neutralises CR/LF/U+2028/ESC so a value cannot forge a second line", () => {
    const evil = "ok\r\n{\"severity_text\":\"INFO\",\"body\":\"forged\"}\u2028\u001b[31m";
    const n = neutraliseControl(evil);
    // eslint-disable-next-line no-control-regex -- asserting control characters are gone
    expect(n).not.toMatch(/[\r\n\u2028\u001b]/);
    const line = buildLogLine(cfg, "info", evil, {}, { field: evil });
    expect(line.split("\n")).toHaveLength(1);
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed.body).not.toMatch(/[\r\n]/);
    expect(String(parsed.field)).not.toMatch(/[\r\n\u2028]/);
  });

  it("reserved envelope keys in context cannot overwrite correlation fields", () => {
    const ctx = newRequestContext("http", { correlationId: "corr-real" });
    const line = runWithRequestContext(ctx, () => buildLogLine(cfg, "info", "m", {}, { request_id: "forged", severity_text: "FATAL", correlation_id: "forged" }));
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed.request_id).toBe(ctx.requestId);
    expect(parsed.trace_id).toBe(ctx.traceId);
    expect(parsed.correlation_id).toBe("corr-real");
    expect(parsed.severity_text).toBe("INFO");
    expect(parsed.severity_number).toBe(9);
    expect(parsed.ctx_request_id).toBe("forged");
  });

  it("caps oversized lines without splitting them", () => {
    const big = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, "word ".repeat(200)]));
    const line = buildLogLine(cfg, "warn", "big", {}, big);
    expect(Buffer.byteLength(line)).toBeLessThanOrEqual(MAX_LINE_BYTES);
    expect((JSON.parse(line) as Record<string, unknown>).attributes_truncated).toBe(true);
  });
});

describe("createLogger", () => {
  let restore: (() => void) | undefined;
  afterEach(() => restore?.());

  it("filters by level, applies bindings, and writes OTel-shaped JSON", () => {
    const lines: string[] = [];
    restore = setLogSink({ write: (_level, line) => lines.push(line) });
    const log = createLogger(cfg, { module: "audit" }).child({ component: "chain" });
    log.debug("hidden");
    log.info("visible", { count: 3, password: "nope" });
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(parsed).toMatchObject({ severity_text: "INFO", service_name: "readypackets-test", module: "audit", component: "chain", count: 3, password: "[redacted]" });
  });

  it("never throws to its caller even if the sink fails", () => {
    let calls = 0;
    restore = setLogSink({ write: () => { calls += 1; throw new Error("sink down"); } });
    expect(() => createLogger(cfg).error("x")).not.toThrow();
    expect(calls).toBe(2);
  });
});

describe("customer ID safety net (increment 16)", () => {
  // Synthetic IDs in the generated RPCUS-NAME7-RAND8 shape (shared/customerRef.ts). Name letters are masked, the random part stays.
  const id = ["RPCUS", "ZEUGREE", "F8DU0JR2"].join("-");
  const masked = "RPCUS-[name]-F8DU0JR2";

  it("masks the name part in plain text, JSON, URL query strings, lower case and next to punctuation", () => {
    expect(safeString(`Customer ${id} opened the portal`)).toBe(`Customer ${masked} opened the portal`);
    expect(safeString(JSON.stringify({ customer: id, note: `see ${id}.` }))).toBe(JSON.stringify({ customer: masked, note: `see ${masked}.` }));
    expect(safeString(`/admin/customers?ref=${id}&tab=orders`)).toBe(`/admin/customers?ref=${masked}&tab=orders`);
    expect(safeString(id.toLowerCase())).toBe("rpcus-[name]-f8du0jr2");
    expect(safeString(`(${id}), "${id}"; [${id}]: ${id}!`)).toBe(`(${masked}), "${masked}"; [${masked}]: ${masked}!`);
    expect(scanValue(`two ${id} ${id}`).hits).toEqual(["customer-id", "customer-id"]);
  });

  it("leaves old 9-character IDs, order numbers and lookalikes untouched, and is stable on a second pass", () => {
    for (const keep of ["RPCUS-A1B2CJJG5", "RP-ICE1-A1B2C3-D4E5F6-001", "XRPCUS-ZEUGREE-F8DU0JR2", "9RPCUS-ZEUGREE-F8DU0JR2", "RPCUS-ZEUGREE-F8DU0JR2X", "RPCUS-ZEUGRE-F8DU0JR2", "RPCUS_ZEUGREE_F8DU0JR2"]) {
      expect(scanValue(keep).hits).toEqual([]);
      expect(safeString(keep)).toBe(keep);
    }
    const once = safeString(`ref ${id}`);
    expect(safeString(once)).toBe(once);
    expect(scanValue(once).hits).toEqual([]);
    // The masked form survives the later card and long-token patterns.
    const digits = ["RPCUS", "ZEUGREE", "12345678"].join("-");
    expect(safeString(`${digits} 4111`)).toBe("RPCUS-[name]-12345678 4111");
  });

  it("masks IDs in log messages, bindings, context and error messages", () => {
    const err = new Error(`lookup failed for ${id}`);
    const debugCfg: LoggerConfig = { ...cfg, logLevel: "debug", deploymentProfile: "development" };
    const bindings = { bound: id };
    const context = { ctx: { nested: [id] }, err };
    // Arguments: config, level, message, bindings, context, now (a Date).
    const line = buildLogLine(debugCfg, "warn", `customer ${id}`, bindings, context, new Date(0));
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(String(parsed.body)).toBe(`customer ${masked}`);
    expect(JSON.stringify(parsed)).toContain(`lookup failed for ${masked}`);
    expect(line).not.toContain("ZEUGREE");
    expect(line).toContain(masked);
  });

  it("audit attributes carrying a generated customer ID are dropped; ops-alert copy with one is refused (scanValue hits)", () => {
    expect(sanitiseAttribute("detail", `customer ${id}`)).toBeUndefined();
    expect(sanitiseAttribute("detail", "customer RPCUS-A1B2CJJG5")).toBe("customer RPCUS-A1B2CJJG5");
    expect(scanValue(`Sync failed for ${id}`).hits.length).toBeGreaterThan(0);
    expect(scanValue("Sync failed for order RP-ICE1-A1B2C3-D4E5F6-001").hits).toEqual([]);
  });

  it("does not weaken e-mail, long-token or card redaction when an ID-shaped run overlaps them", () => {
    const local = `${id.toLowerCase()}@example.test`;
    const domain = `zeus@${id.toLowerCase()}.example.test`;
    for (const address of [local, domain]) {
      const r = scanValue(`mail ${address} now`);
      expect(r.value).toBe("mail [redacted:email] now");
      expect(r.value).not.toMatch(/example|zeugree|f8du0jr2/i);
    }
    expect(safeString(local, { allowEmail: true })).toBe("rpcus-[name]-f8du0jr2@example.test");
    const opaque = `${repeat("Ab9", 8)}-${id}-${repeat("Zq7", 8)}`;
    expect(opaque.length).toBeGreaterThanOrEqual(40);
    expect(safeString(`tok ${opaque} end`)).toBe("tok [redacted:long-token] end");
    const cardTail = ["RPCUS", "ZEUGREE", "41111111"].join("-") + " 1111 1111";
    const out = safeString(cardTail);
    expect(out).not.toContain("ZEUGREE");
    expect(out).toBe("RPCUS-[name]-[redacted:card]");
  });

  it("redacts a card number that overlaps an all-digit ID-shaped run in full (no PAN digits left)", () => {
    // Synthetic Visa test PAN 4111 1111 1111 1111 split across the name part, the random part and a trailing digit.
    const numeric = ["RPCUS", "4111111", "11111111"].join("-") + " 1";
    const r = scanValue(`ref ${numeric} done`);
    expect(r.value).toBe("ref RPCUS-[name]-[redacted:card] done");
    expect(r.value).not.toMatch(/\d/);
    expect(r.hits).toEqual(expect.arrayContaining(["customer-id", "card"]));
    // Card run inside the random part only, continuing after the ID.
    const tail = ["RPCUS", "ZEUGREE", "41111111"].join("-") + "-11111111";
    expect(scanValue(tail).value).toBe("RPCUS-[name]-[redacted:card]");
    // A non-Luhn digit run keeps the random part for correlation; the following ID is still masked.
    const plain = ["RPCUS", "1234567", "12345678"].join("-") + " 9";
    expect(scanValue(`${plain} ${id}`).value).toBe(`RPCUS-[name]-12345678 9 ${masked}`);
    expect(scanValue(scanValue(numeric).value).value).toBe(scanValue(numeric).value);
  });

  it("also scans object keys, error names and class names (defence in depth)", () => {
    const err = new Error("x");
    err.name = `LookupError ${id}`;
    class Holder {}
    Object.defineProperty(Holder, "name", { value: `Holder_${id}` });
    const out = JSON.stringify(redact({ [`by_${id}`]: 1, [id]: 2, err, holder: new Holder() }));
    expect(out).not.toContain("ZEUGREE");
    expect(out).toContain(masked);
    expect(Object.keys(redact({ [`by_${id}_x`]: 2 }) as object)).toEqual([`by_${masked}_x`]);
  });

  it("runs in linear time on hostile input", () => {
    const hostile = repeat("RPCUS-AAAAAAA-", 20_000);
    const started = performance.now();
    safeString(hostile, { maxString: 1_000_000 });
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("increment 17 — e-mail MFA one-time code redaction (D4)", () => {
  // Synthetic digit runs assembled at runtime; never printed in assertion output.
  const synthetic6 = ["000", "111"].join("");
  const synthetic6Alt = ["222", "333"].join("");
  const synthetic8 = ["0000", "4444"].join("");
  const syntheticNum = 111_222;
  const syntheticRecovery = ["AAAA", "BBBB"].join("-");
  const syntheticPass = ["Synthetic", "Pass", "Example1!"].join("-");

  it("always redacts `code` inside factor objects for totp, email_code and recovery_code", () => {
    for (const [method, code] of [
      ["totp", synthetic6],
      ["email_code", synthetic6],
      ["email_code", "short"],
      ["recovery_code", syntheticRecovery],
    ] as const) {
      const out = redact({ method, code }) as Record<string, unknown>;
      expect(out.method).toBe(method);
      expect(out.code).toBe("[redacted]");
      expect(JSON.stringify(out).includes(code)).toBe(false);
    }
  });

  it("redacts 6-8 digit values under keys named `code` or ending in `code`, while preserving diagnostic codes", () => {
    const out = redact({
      code: synthetic6,
      authCode: synthetic8,
      login_code: `${synthetic6.slice(0, 3)} ${synthetic6.slice(3)}`,
      stepUpCode: syntheticNum,
      diagnostic: { code: "RATE_LIMITED", error_code: "ER_DUP_ENTRY", status_code: 404, reason_code: "EMAIL_CODE_COOLDOWN" },
    }) as Record<string, unknown>;

    expect(out.code).toBe("[redacted]");
    expect(out.authCode).toBe("[redacted]");
    expect(out.login_code).toBe("[redacted]");
    expect(out.stepUpCode).toBe("[redacted]");
    expect(out.diagnostic).toEqual({
      code: "RATE_LIMITED",
      error_code: "ER_DUP_ENTRY",
      status_code: 404,
      reason_code: "EMAIL_CODE_COOLDOWN",
    });
    expect(isSensitiveCodeValue("code", synthetic6)).toBe(true);
    expect(isSensitiveCodeValue("status_code", 404)).toBe(false);
    expect(isSensitiveCodeValue("code", "RATE_LIMITED")).toBe(false);
    expect(isSensitiveCodeValue("error_code", "ER_DUP_ENTRY")).toBe(false);
  });

  it("redacts e-mail code, verification code, one-time code and passcode key patterns wholesale", () => {
    const keys = [
      "emailCode",
      "email_code",
      "e_mail_code",
      "email-code",
      "verificationCode",
      "verification_code",
      "oneTimeCode",
      "one_time_code",
      "one-time-code",
      "passcode",
      "pass_code",
      "passCode",
      "mfaCode",
      "mfa_code",
    ];
    const out = redact(Object.fromEntries(keys.map((k) => [k, synthetic6]))) as Record<string, unknown>;
    for (const k of keys) {
      expect(out[k]).toBe("[redacted]");
    }
    // Non-secret MFA method and diagnostic keys remain untouched.
    expect(SENSITIVE_KEY.test("mfa_method")).toBe(false);
    expect(SENSITIVE_KEY.test("previous_method")).toBe(false);
    expect(SENSITIVE_KEY.test("status_code")).toBe(false);
    expect(SENSITIVE_KEY.test("reason_code")).toBe(false);
  });

  it("redacts real sendEmailCode, challenge, stepUp and mail payload shapes through full log lines (bindings, context, thrown error)", () => {
    const debugCfg: LoggerConfig = { ...cfg, logLevel: "debug", deploymentProfile: "development" };
    const sendEmailCodeInput = { purpose: "step_up", password: syntheticPass };
    const challengeInput = { method: "email_code", code: synthetic6 };
    const stepUpInput = { password: syntheticPass, factor: { method: "email_code", code: synthetic6Alt } };
    const mailVars = { name: "Zeus Greene", code: synthetic6, minutes: 10 };
    const thrown = Object.assign(
      new Error(`verify failed email_code=${synthetic6} json=${JSON.stringify({ method: "email_code", code: synthetic6Alt })}`),
      { code: "ER_DUP_ENTRY" },
    );

    const line = buildLogLine(
      debugCfg,
      "error",
      `challenge failed for code=${synthetic6}`,
      { sendInput: sendEmailCodeInput, mailVars },
      { challengeInput, stepUpInput, thrown, status_code: 404, reason_code: "RATE_LIMITED" },
      new Date(0),
    );

    expect(line.includes(synthetic6)).toBe(false);
    expect(line.includes(synthetic6Alt)).toBe(false);
    expect(line.includes(syntheticPass)).toBe(false);

    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed.status_code).toBe(404);
    expect(parsed.reason_code).toBe("RATE_LIMITED");
    expect((parsed.challengeInput as Record<string, unknown>).code).toBe("[redacted]");
    expect((parsed.challengeInput as Record<string, unknown>).method).toBe("email_code");
    expect(((parsed.stepUpInput as Record<string, unknown>).factor as Record<string, unknown>).code).toBe("[redacted]");
    expect((parsed.stepUpInput as Record<string, unknown>).password).toBe("[redacted]");
    expect((parsed.sendInput as Record<string, unknown>).password).toBe("[redacted]");
    expect((parsed.sendInput as Record<string, unknown>).purpose).toBe("step_up");
    expect((parsed.mailVars as Record<string, unknown>).code).toBe("[redacted]");
    expect((parsed.thrown as Record<string, unknown>).error_code).toBe("ER_DUP_ENTRY");
  });

  it("drops one-time codes from audit envelopes (attributes and safeCounts) and their SIEM projection", () => {
    const env = buildEnvelope(
      {
        category: "security",
        eventName: "auth.email_code.denied",
        action: "authenticate",
        outcome: "denied",
        reasonCode: "AUTHENTICATION_PROOF_INVALID",
        attributes: {
          purpose: "challenge",
          code: synthetic6,
          email_code: synthetic6,
          verification_code: synthetic6,
          one_time_code: synthetic6,
          passcode: synthetic6,
          login_code: synthetic6Alt,
          detail: `email_code=${synthetic6}`,
          status_code: 404,
        },
        safeCounts: {
          attempts: 1,
          code: syntheticNum,
          email_code: syntheticNum,
          passcode: syntheticNum,
        },
      },
      {
        config: { serviceName: "readypackets-test", installationId: "inst-test", releaseRef: "test", deploymentProfile: "production" },
        crypto: { pseudonym: (v: string) => `pseudo_${v.length}`.padEnd(32, "0") },
        request: undefined,
        eventId: "01TESTEVENT000000000000000",
        observedAt: new Date(0),
        durability: "durable",
      },
    );

    const rawJson = JSON.stringify(env);
    expect(rawJson.includes(synthetic6)).toBe(false);
    expect(rawJson.includes(synthetic6Alt)).toBe(false);
    expect(rawJson.includes(String(syntheticNum))).toBe(false);
    expect(env.attributes.purpose).toBe("challenge");
    expect(env.attributes.status_code).toBe(404);
    expect(env.safe_counts).toEqual({ attempts: 1 });
    expect(env.dropped_attributes).toBeGreaterThanOrEqual(10);

    const ext = projectForExternal(env);
    expect(JSON.stringify(ext).includes(synthetic6)).toBe(false);
    expect(ext.attributes.purpose).toBe("challenge");

    const siem = projectAuditEnvelopeForSiem(env, projectForExternal as never);
    const siemJson = JSON.stringify(siem);
    expect(siemJson.includes(synthetic6)).toBe(false);
    expect(siemJson.includes(synthetic6Alt)).toBe(false);
    expect(siemJson.includes(String(syntheticNum))).toBe(false);
    expect(siem.attributes.purpose).toBe("challenge");
  });

  it("never leaks a submitted one-time code through the tRPC error formatter on validation or internal errors", async () => {
    const testRouter = router({
      challenge: publicProcedure
        .input(z.strictObject({ method: z.literal("email_code"), code: z.string().regex(/^\d{6}$/) }))
        .mutation(() => ({ ok: true })),
      stepUp: publicProcedure
        .input(z.strictObject({ password: z.string().optional(), factor: z.strictObject({ method: z.literal("email_code"), code: z.string() }) }))
        .mutation(({ input }) => {
          throw new Error(`unexpected failure for email_code=${input.factor.code}`);
        }),
    });

    const makeCtx = () => ({
      services: {
        rateLimiter: { consume: async () => ({ allowed: true, remaining: 10, resetAt: Date.now() + 60_000 }) },
        logger: createLogger(cfg),
      },
      session: null,
      request: newRequestContext("http"),
      transport: { setSessionCookie: () => {}, clearSessionCookie: () => {} },
    });

    // 1. Zod validation error on challenge with a malformed code containing synthetic digits
    const badCode = `${synthetic6}-bad`;
    const validationRes = await resolveResponse({
      router: testRouter,
      path: "challenge",
      req: new Request("http://localhost/trpc/challenge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { method: "email_code", code: badCode } }),
      }),
      createContext: async () => makeCtx() as never,
      error: null,
      isBatchCall: false,
    });
    const validationText = await validationRes.text();
    expect(validationRes.status).toBe(400);
    expect(validationText.includes(synthetic6)).toBe(false);
    expect(validationText).toContain("BAD_INPUT");

    // 2. Internal error whose Error.message includes the submitted synthetic code
    const internalRes = await resolveResponse({
      router: testRouter,
      path: "stepUp",
      req: new Request("http://localhost/trpc/stepUp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ json: { password: syntheticPass, factor: { method: "email_code", code: synthetic6Alt } } }),
      }),
      createContext: async () => makeCtx() as never,
      error: null,
      isBatchCall: false,
    });
    const internalText = await internalRes.text();
    expect(internalRes.status).toBe(500);
    expect(internalText.includes(synthetic6Alt)).toBe(false);
    expect(internalText.includes(syntheticPass)).toBe(false);
    expect(internalText).toContain("INTERNAL_ERROR");
  });
});
