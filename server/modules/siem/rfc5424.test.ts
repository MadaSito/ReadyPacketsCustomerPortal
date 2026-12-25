import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ORDER_STATUS_COLORS } from "../../../shared/orderStatusCatalog.js";
import {
  EXTERNAL_ATTRIBUTE_KEYS,
  EXTERNAL_TOKEN_LIST_VOCABULARIES,
  isValidSortedTokenList,
} from "../audit/envelope.js";
import {
  EXTERNAL_BOOLEAN_ATTRIBUTE_KEYS,
  EXTERNAL_HEX_DIGEST_ATTRIBUTE_KEYS,
  EXTERNAL_NUMERIC_ATTRIBUTE_KEYS,
  EXTERNAL_SAFE_COUNT_KEYS,
  EXTERNAL_STRING_ATTRIBUTE_KEYS,
  SIEM_EVENT_CATALOGUE,
  SIEM_NEVER_FORWARDED_ATTRIBUTE_KEYS,
  UTF8_BOM_BYTES,
  computeSyslogPri,
  escapeCefExtensionValue,
  escapeCefHeaderField,
  escapeSdParamValue,
  findSiemCatalogueEntry,
  formatCefSyslogFrame,
  formatJsonlRecord,
  formatOtlpLogsPayload,
  formatRfc3339UtcMs,
  formatRfc5424Message,
  frameOctetCounted,
  isSiemOperationalSelfEvent,
  matchesDestinationFilter,
  neutralizeControls,
  otelSeverityToSyslog,
  projectAuditEnvelopeForSiem,
  sanitizePrintUsAscii,
  sanitizeProjectedEvent,
  truncateUtf8Buffer,
  type AuditEnvelopeLike,
  type ExternalAuditEvent,
} from "./index.js";

function sampleEvent(overrides: Partial<ExternalAuditEvent> = {}): ExternalAuditEvent {
  return {
    schema_version: "rp.audit/1",
    event_id: "01JCXX00000000000000000001",
    chain_seq: 42,
    occurred_at: "2026-11-20T14:05:06.789Z",
    observed_at: "2026-11-20T14:05:06.790Z",
    severity_text: "WARN",
    severity_number: 13,
    category: "security",
    event_name: "auth.login.failed",
    action: "authenticate",
    outcome: "denied",
    reason_code: "INVALID_CREDENTIALS",
    service: "readypackets-portal",
    installation_ref: "inst_abc123",
    release_ref: "2026.11.20",
    deployment_profile: "production",
    origin: "http",
    actor_ref: "act_9f8e7d6c5b4a",
    actor_role: "anonymous",
    resource_type: "session",
    resource_ref: "res_112233445566",
    source_address_class: "public",
    request_id: "req_001",
    trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
    span_id: "00f067aa0ba902b7",
    correlation_id: "cor_001",
    parent_correlation_id: null,
    job_id: null,
    package_id: null,
    import_id: null,
    delivery_id: null,
    provider: null,
    duration_ms: 18,
    safe_counts: { attempts: 3 },
    attributes: { mfa_required: true },
    dropped_attributes: 0,
    ...overrides,
  };
}

describe("RFC 5424 & RFC 5425 golden vectors", () => {
  it("computes PRI = facility * 8 + severity (fixing legacy facility * 10 bug) with <132> for local0 WARN", () => {
    // Documented golden vector: local0 (16) + WARN (4) = 16 * 8 + 4 = 132 (NOT 16 * 10 + 4 = 164).
    const warnSyslog = otelSeverityToSyslog("WARN");
    expect(warnSyslog).toBe(4);
    expect(computeSyslogPri(16, warnSyslog)).toBe(132);
    expect(computeSyslogPri(16, warnSyslog)).not.toBe(164);

    // Full OTel severity ladder mapping.
    expect(otelSeverityToSyslog("TRACE")).toBe(7);
    expect(otelSeverityToSyslog("DEBUG")).toBe(7);
    expect(otelSeverityToSyslog("INFO")).toBe(6);
    expect(otelSeverityToSyslog("WARN")).toBe(4);
    expect(otelSeverityToSyslog("ERROR")).toBe(3);
    expect(otelSeverityToSyslog("FATAL")).toBe(2);

    const formatted = formatRfc5424Message(sampleEvent(), {
      facility: 16,
      appName: "readypackets",
      hostname: "portal.readypackets.internal",
      procId: "1001",
      enterpriseNumber: null,
      includeBom: false,
    });

    expect(formatted.pri).toBe(132);
    expect(
      formatted.text.startsWith("<132>1 2026-11-20T14:05:06.789Z portal.readypackets.internal readypackets 1001 "),
    ).toBe(true);
  });

  it("emits nilvalue '-' for STRUCTURED-DATA when enterpriseNumber is unset and NEVER appends SD blocks into MSG", () => {
    const formatted = formatRfc5424Message(sampleEvent(), {
      facility: 16,
      appName: "readypackets",
      hostname: "my.readypackets.com",
      procId: "77",
      enterpriseNumber: null,
      includeBom: false,
    });

    // Header has 7 space-delimited tokens: <PRI>1 TIMESTAMP HOSTNAME APP-NAME PROCID MSGID STRUCTURED-DATA
    const parts = formatted.text.split(" ");
    expect(parts[0]).toBe("<132>1");
    expect(parts[1]).toBe("2026-11-20T14:05:06.789Z");
    expect(parts[2]).toBe("my.readypackets.com");
    expect(parts[3]).toBe("readypackets");
    expect(parts[4]).toBe("77");
    expect(parts[5]).toBe("auth.login.failed");
    expect(parts[6]).toBe("-");

    // MSG begins at parts[7..] as canonical single-line JSON and never embeds an unassigned PEN SD block like "[readypackets@32473 ...]".
    const msgBody = parts.slice(7).join(" ");
    expect(msgBody).toContain('"event_id":"01JCXX00000000000000000001"');
    expect(msgBody).toContain('"outcome":"denied"');
    expect(msgBody).not.toContain("@32473");
    expect(msgBody.startsWith("[")).toBe(false);
    const parsedMsg = JSON.parse(msgBody) as Record<string, unknown>;
    expect(parsedMsg.event_id).toBe("01JCXX00000000000000000001");
    expect(parsedMsg.attributes).toEqual({ mfa_required: true });
  });

  it("disambiguates 40-char attribute keys sharing a 32-char prefix in STRUCTURED-DATA and isolates dynamic attributes in JSON MSG", () => {
    const ev = sampleEvent({
      attributes: {
        shared_prefix_attribute_identifier_alpha: "one",
        shared_prefix_attribute_identifier_bravo: "two role=admin",
      },
    });
    const formatted = formatRfc5424Message(ev, {
      facility: 16,
      enterpriseNumber: 55555,
      sdIdName: "rp",
      includeBom: false,
    });
    const sdStart = formatted.text.indexOf("[rp@55555 ");
    const sdEnd = formatted.text.indexOf("] ");
    const sdSection = formatted.text.slice(sdStart, sdEnd + 1);
    const paramNames = [...sdSection.matchAll(/\s([!-~]+?)="/g)].map((m) => m[1]!);
    // Every PARAM-NAME in the SD-ELEMENT must be <= 32 chars and strictly unique (zero duplicates!).
    expect(new Set(paramNames).size).toBe(paramNames.length);
    expect(paramNames.every((n) => n.length <= 32)).toBe(true);

    // JSON MSG isolates `two role=admin` inside `attributes` so it cannot spoof top-level `role`.
    const jsonPart = formatted.text.slice(sdEnd + 2);
    const parsed = JSON.parse(jsonPart) as { role: string; attributes: Record<string, unknown> };
    expect(parsed.role).toBe("anonymous");
    expect(parsed.attributes.shared_prefix_attribute_identifier_bravo).toBe("two role=admin");
  });

  it("formats private enterprise STRUCTURED-DATA [sdId@PEN ...] and escapes \", \\, and ] in PARAM-VALUE", () => {
    expect(escapeSdParamValue('quote" slash\\ bracket] newline\n nul\u0000')).toBe(
      'quote\\" slash\\\\ bracket\\] newline\\n nul\\0',
    );

    const trickyEvent = sampleEvent({
      reason_code: 'BAD_"TOKEN"\\TEST]INJECT\r\n<0>1 FAKE',
    });

    const formatted = formatRfc5424Message(trickyEvent, {
      facility: 4, // auth/security facility => 4*8 + 4 = 36
      appName: "readypackets",
      hostname: "node-01",
      procId: "42",
      enterpriseNumber: 55555,
      sdIdName: "rp",
      includeBom: true,
    });

    // Must contain zero raw CR or LF bytes anywhere in the syslog message.
    expect(formatted.bytes.includes(0x0a)).toBe(false);
    expect(formatted.bytes.includes(0x0d)).toBe(false);

    expect(
      formatted.text.startsWith("<36>1 2026-11-20T14:05:06.789Z node-01 readypackets 42 auth.login.failed [rp@55555 "),
    ).toBe(true);
    expect(formatted.text).toContain('reason="BAD_\\"TOKEN\\"\\\\TEST\\]INJECT\\r\\n<0>1 FAKE"');

    // Verify UTF-8 BOM immediately precedes MSG after "] ".
    const sdCloseIdx = formatted.bytes.indexOf(Buffer.from("] ", "ascii"));
    expect(sdCloseIdx).toBeGreaterThan(0);
    const bomSlice = formatted.bytes.subarray(sdCloseIdx + 2, sdCloseIdx + 5);
    expect(bomSlice.equals(UTF8_BOM_BYTES)).toBe(true);
  });

  it("enforces PRINTUSASCII and RFC 5424 field length caps on HOSTNAME (255), APP-NAME (48), PROCID (128), MSGID (32)", () => {
    const cleaned = sanitizePrintUsAscii("bad host\r\nname with spaces & émoji 🚀", 255);
    expect(/^[!-~]+$/.test(cleaned)).toBe(true);
    expect(cleaned).not.toContain(" ");
    expect(cleaned).not.toContain("\r");
    expect(cleaned).not.toContain("\n");
    expect(sanitizePrintUsAscii("   ", 48)).toBe("-");
    expect(sanitizePrintUsAscii("x".repeat(300), 48).length).toBe(48);
    expect(sanitizePrintUsAscii("y".repeat(300), 32).length).toBe(32);
    expect(formatRfc3339UtcMs("not-a-date")).toBe("-");
  });

  it("neutralizes C0/C1/DEL and Unicode bidi override control characters", () => {
    const poisoned = "admin\u202Etxt.exe\u0007\u001b[31m\r\n<134>1 SPOOF";
    const safe = neutralizeControls(poisoned);
    expect(safe).not.toContain("\r");
    expect(safe).not.toContain("\n");
    expect(safe).not.toContain("\u001b");
    expect(safe).not.toContain("\u202e");
    expect(safe).toContain("\\u202e");
    expect(safe).toContain("\\r\\n");
  });

  it("truncates multi-byte UTF-8 messages cleanly on code-point boundaries and frames RFC 5425 octet counts by byte length", () => {
    const multiBytePayload = Buffer.from("🚀".repeat(200), "utf8");
    for (const maxBytes of [480, 481, 482, 483, 484, 500]) {
      const truncated = truncateUtf8Buffer(multiBytePayload, maxBytes);
      expect(truncated.byteLength).toBeLessThanOrEqual(maxBytes);
      const roundTrip = Buffer.from(truncated.toString("utf8"), "utf8");
      expect(roundTrip.equals(truncated)).toBe(true);
    }

    const eventWithUnicode = sampleEvent({
      attributes: { note: "Ångström — 東京 — 🔒".repeat(40) },
    });
    const syslogMsg = formatRfc5424Message(eventWithUnicode, {
      maxMessageBytes: 600,
      includeBom: true,
    });
    expect(syslogMsg.truncated).toBe(true);
    expect(syslogMsg.bytes.byteLength).toBeLessThanOrEqual(600);
    // Valid UTF-8 check: no U+FFFD replacement characters introduced.
    expect(syslogMsg.bytes.toString("utf8")).not.toContain("\uFFFD");

    const framed = frameOctetCounted(syslogMsg.bytes);
    const spaceIdx = framed.indexOf(0x20);
    const declaredByteLen = Number(framed.subarray(0, spaceIdx).toString("ascii"));
    const bodyBytes = framed.subarray(spaceIdx + 1);
    expect(declaredByteLen).toBe(syslogMsg.bytes.byteLength);
    expect(bodyBytes.byteLength).toBe(declaredByteLen);
  });

  it("formats JSON Lines, CEF over syslog, and OTLP/HTTP JSON cleanly without injection or PII leakage", () => {
    const ev = sampleEvent({
      event_name: "pkg| pipe\\ test",
      reason_code: "eq=sign\nnewline\\slash",
    });

    const jsonl = formatJsonlRecord(ev, 8192).toString("utf8");
    expect(jsonl.endsWith("\n")).toBe(true);
    expect(jsonl.slice(0, -1)).not.toContain("\n");

    expect(escapeCefHeaderField("a|b\\c\nd")).toBe("a\\|b\\\\c\\nd");
    expect(escapeCefExtensionValue("k=v\\x\ny")).toBe("k\\=v\\\\x\\ny");

    const cef = formatCefSyslogFrame(ev, { facility: 16, appName: "readypackets" });
    expect(cef.cefText).toContain("CEF:0|ReadyPackets|readypackets-portal|");
    expect(cef.cefText).toContain("|pkg\\| pipe\\\\ test|");
    expect(cef.cefText).toContain("reason=eq\\=sign\\nnewline\\\\slash");
    expect(cef.frameBytes.includes(0x0a)).toBe(false);

    const otlpBody = formatOtlpLogsPayload([ev]);
    const otlpJson = JSON.parse(otlpBody.toString("utf8")) as {
      resourceLogs: { scopeLogs: { logRecords: Record<string, unknown>[] }[] }[];
    };
    const record = otlpJson.resourceLogs[0]!.scopeLogs[0]!.logRecords[0]!;
    expect(record.severityNumber).toBe(13);
    expect(record.severityText).toBe("WARN");
    expect(record.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(record.spanId).toBe("00f067aa0ba902b7");
  });

  it("enforces fixed pseudonymous security projection and strict typed external attribute allowlist", () => {
    const dirtyInput = {
      ...sampleEvent(),
      actor_user_id: 99,
      resource_public_id: "usr_01SECRET",
      session_ref: "ses_raw",
      source_address_ref: "203.0.113.42",
      ipAddress: "203.0.113.42",
      safe_counts: {
        events: 2,
        secret_customer_metric_name: 7,
      },
      attributes: {
        auth_method: "totp",
        role: "SuperSecretToken",
        status: "MixedCaseBearerLikeToken",
        mfa_verified: true,
        arbitrary_boolean_flag_name: true,
        version: 3,
        unallowlisted_free_text: "arbitrary customer text",
        arbitrary_amount: 999999,
        user_email: "alice@example.com",
        passwordHash: "$argon2id$secret",
        client_ip: "198.51.100.9",
        nested_text: "contact bob@example.org or 10.20.30.40 now",
      },
    };

    const projected = sanitizeProjectedEvent(dirtyInput);
    const serialized = JSON.stringify(projected);

    expect("actor_user_id" in (projected as unknown as Record<string, unknown>)).toBe(false);
    expect("resource_public_id" in (projected as unknown as Record<string, unknown>)).toBe(false);
    expect("session_ref" in (projected as unknown as Record<string, unknown>)).toBe(false);
    expect("source_address_ref" in (projected as unknown as Record<string, unknown>)).toBe(false);
    expect(serialized).not.toContain("203.0.113.42");
    expect(serialized).not.toContain("198.51.100.9");
    expect(serialized).not.toContain("10.20.30.40");
    expect(serialized).not.toContain("alice@example.com");
    expect(serialized).not.toContain("bob@example.org");
    expect(serialized).not.toContain("argon2id");
    expect(serialized).not.toContain("arbitrary customer text");
    expect(serialized).not.toContain("SuperSecretToken");
    expect(serialized).not.toContain("MixedCaseBearerLikeToken");
    expect(projected.safe_counts).toEqual({ events: 2 });
    expect("secret_customer_metric_name" in projected.safe_counts).toBe(false);
    expect(projected.attributes.auth_method).toBe("totp");
    expect(projected.attributes.mfa_verified).toBe(true);
    expect(projected.attributes.version).toBe(3);
    expect("role" in projected.attributes).toBe(false);
    expect("status" in projected.attributes).toBe(false);
    expect("arbitrary_boolean_flag_name" in projected.attributes).toBe(false);
    expect("unallowlisted_free_text" in projected.attributes).toBe(false);
    expect("arbitrary_amount" in projected.attributes).toBe(false);
    expect(projected.dropped_attributes).toBeGreaterThanOrEqual(10);
  });

  it("validates SIEM event catalogue consistency and strict local-only attribute redaction invariants", () => {
    const allowedAttrKeys = new Set<string>([
      ...EXTERNAL_STRING_ATTRIBUTE_KEYS,
      ...EXTERNAL_NUMERIC_ATTRIBUTE_KEYS,
      ...EXTERNAL_BOOLEAN_ATTRIBUTE_KEYS,
      ...EXTERNAL_HEX_DIGEST_ATTRIBUTE_KEYS,
    ]);

    for (const forbiddenKey of SIEM_NEVER_FORWARDED_ATTRIBUTE_KEYS) {
      expect(allowedAttrKeys.has(forbiddenKey)).toBe(false);
      expect(EXTERNAL_SAFE_COUNT_KEYS.has(forbiddenKey)).toBe(false);
    }

    for (const entry of SIEM_EVENT_CATALOGUE) {
      for (const attr of entry.forwardedAttributes) {
        expect(allowedAttrKeys.has(attr)).toBe(true);
      }
      for (const countKey of entry.forwardedSafeCounts) {
        expect(EXTERNAL_SAFE_COUNT_KEYS.has(countKey)).toBe(true);
      }
      for (const localKey of entry.withheldLocalKeys) {
        expect(allowedAttrKeys.has(localKey)).toBe(false);
      }
    }

    for (const d7Event of [
      "security.incident.opened",
      "security.incident.updated",
      "security.incident.acknowledged",
      "security.incident.closed",
      "security.incident.action",
      "security.ban.created",
      "security.ban.released",
      "security.ban.policy_updated",
    ]) {
      const entry = findSiemCatalogueEntry(d7Event);
      expect(entry).not.toBeNull();
      expect(entry!.category).toBe("security");
      expect(entry!.forwardable).toBe(true);
    }

    expect(findSiemCatalogueEntry("policy.notice.scheduled")?.forwardable).toBe(true);
    expect(findSiemCatalogueEntry("report.definition.created")?.forwardable).toBe(true);
    expect(findSiemCatalogueEntry("file.archive.denied")?.defaultSeverity).toBe("WARN");
    expect(findSiemCatalogueEntry("file.archive.ticket_issued")?.forwardable).toBe(true);
    expect(findSiemCatalogueEntry("file.archive.revoked")?.forwardable).toBe(true);
    expect(findSiemCatalogueEntry("integration.graph.sites_selected_checked")?.forwardable).toBe(true);
    expect(findSiemCatalogueEntry("integration.egress.preset_updated")?.forwardable).toBe(true);
    expect(findSiemCatalogueEntry("integration.production.dispatch.stopped")?.forwardable).toBe(true);
    expect(findSiemCatalogueEntry("siem.delivery.failed")?.forwardable).toBe(false);
    expect(isSiemOperationalSelfEvent("siem.delivery.failed")).toBe(true);
  });

  it("forwards D7 security.incident.* and security.ban.* safe attributes across all wire formats while withholding address_ref, account_ref, and local ULIDs", () => {
    const incidentActionRaw: AuditEnvelopeLike = {
      ...sampleEvent({
        event_id: "01JEINCIDENTEVT00000000001",
        event_name: "security.incident.action",
        action: "ban",
        outcome: "completed",
        severity_text: "WARN",
        category: "security",
        resource_type: "security_incident",
        resource_ref: "9f8e7d6c5b4a39281726354455667788",
        correlation_id: "01JEINCIDENT00000000000001",
      }),
      actor_user_id: 7,
      resource_public_id: "01JEINCIDENT00000000000001",
      source_address_ref: "deadbeef00112233445566778899aabb",
      safe_counts: { events_added: 4 },
      attributes: {
        incident_public_id: "01JEINCIDENT00000000000001",
        ban_public_id: "01JEBAN0000000000000000009",
        address_ref: "deadbeef00112233445566778899aabb",
        account_ref: "cafebabe00112233445566778899aabb",
        rule_key: "password_spraying",
        severity: "high",
        status: "acknowledged",
        event_count: 14,
        account_count: 9,
        address_count: 1,
        action_kind: "ban_ip",
        permanent: false,
      },
      dropped_attributes: 0,
    };

    // Simulate auditPort.projectForExternal stripping attributes that are not yet in audit's older list.
    const narrowerAuditProjector = (raw: AuditEnvelopeLike): ExternalAuditEvent => ({
      ...sampleEvent({
        event_id: raw.event_id,
        event_name: raw.event_name,
        action: raw.action,
        outcome: raw.outcome,
        severity_text: raw.severity_text,
        category: raw.category,
        resource_type: raw.resource_type,
        resource_ref: raw.resource_ref,
        correlation_id: raw.correlation_id,
      }),
      safe_counts: {},
      attributes: { status: "acknowledged", action_kind: "ban_ip" },
      dropped_attributes: 10,
    });

    const projectedIncident = projectAuditEnvelopeForSiem(incidentActionRaw, narrowerAuditProjector);
    expect(projectedIncident.attributes).toEqual({
      rule_key: "password_spraying",
      severity: "high",
      status: "acknowledged",
      event_count: 14,
      account_count: 9,
      address_count: 1,
      action_kind: "ban_ip",
      permanent: false,
    });
    expect(projectedIncident.safe_counts).toEqual({ events_added: 4 });
    expect(projectedIncident.dropped_attributes).toBe(4);
    expect(projectedIncident.correlation_id).toBe("01JEINCIDENT00000000000001");
    expect(
      matchesDestinationFilter(projectedIncident, { minSeverity: "WARN", categories: ["security"] }),
    ).toBe(true);

    const banCreatedRaw: AuditEnvelopeLike = {
      ...sampleEvent({
        event_id: "01JEBANEVT0000000000000002",
        event_name: "security.ban.created",
        action: "create",
        outcome: "completed",
        severity_text: "WARN",
        category: "security",
        resource_type: "signin_ban",
        resource_ref: "11223344556677889900aabbccddeeff",
      }),
      source_address_ref: "deadbeef00112233445566778899aabb",
      attributes: {
        ban_public_id: "01JEBAN0000000000000000009",
        automatic: true,
        address_ref: "deadbeef00112233445566778899aabb",
        reason: "Manual operator reason mentioning 203.0.113.55",
      },
      dropped_attributes: 0,
    };

    const projectedBan = projectAuditEnvelopeForSiem(banCreatedRaw, narrowerAuditProjector);
    expect(projectedBan.attributes).toEqual({ automatic: true });
    expect(projectedBan.dropped_attributes).toBe(3);

    const wirePayloads = [
      formatRfc5424Message(projectedIncident).text,
      formatJsonlRecord(projectedIncident).toString("utf8"),
      formatCefSyslogFrame(projectedIncident).cefText,
      formatOtlpLogsPayload([projectedIncident, projectedBan]).toString("utf8"),
      formatRfc5424Message(projectedBan).text,
      formatJsonlRecord(projectedBan).toString("utf8"),
      formatCefSyslogFrame(projectedBan).cefText,
    ].join("\n");

    expect(wirePayloads).not.toContain("deadbeef00112233445566778899aabb");
    expect(wirePayloads).not.toContain("cafebabe00112233445566778899aabb");
    expect(wirePayloads).not.toContain("01JEBAN0000000000000000009");
    expect(wirePayloads).not.toContain("203.0.113.55");
    expect(wirePayloads).not.toContain("address_ref");
    expect(wirePayloads).not.toContain("account_ref");
    expect(wirePayloads).toContain("password_spraying");

    // Closed-vocabulary enforcement on D7 incident enums: free-text close_reason or unknown rule_key is dropped.
    const invalidVocabIncident = sanitizeProjectedEvent({
      ...sampleEvent({ event_name: "security.incident.closed" }),
      attributes: {
        rule_key: "custom_operator_text_rule",
        close_reason: "Customer called support and explained",
        severity: "critical",
      },
    });
    expect(invalidVocabIncident.attributes).toEqual({ severity: "critical" });
    expect(invalidVocabIncident.dropped_attributes).toBe(2);
  });

  it("projects Increment 06 promotions, reports, workflows, orders, and compliance events cleanly", () => {
    const specSha = "a".repeat(64);
    const reportExport = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "business",
        severity_text: "INFO",
        event_name: "report.exported",
        action: "export",
        outcome: "completed",
      }),
      safe_counts: { rows: 250 },
      attributes: {
        report_key: "payments_discounts",
        dataset: "orders",
        kind: "custom",
        truncated: false,
        spec_hash: specSha,
        definition_public_id: "01JEREPORTDEF0000000000001",
      },
    });
    expect(reportExport.attributes).toEqual({
      report_key: "payments_discounts",
      dataset: "orders",
      kind: "custom",
      truncated: false,
      spec_hash: specSha,
    });
    expect(reportExport.safe_counts).toEqual({ rows: 250 });
    expect(reportExport.dropped_attributes).toBe(1);

    const promoSettings = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "admin",
        severity_text: "WARN",
        event_name: "promotion.settings_updated",
        action: "update",
        outcome: "completed",
      }),
      attributes: {
        enabled: true,
        allow_zero_total: false,
        max_discount_percent: 45.25,
        max_discount_bps: 4525,
        max_fixed_amount_minor: 5000,
        min_order_total_after_discount_minor: 1000,
      },
    });
    expect(promoSettings.attributes).toEqual({
      enabled: true,
      allow_zero_total: false,
      max_discount_percent: 45.25,
      max_discount_bps: 4525,
    });
    expect(promoSettings.dropped_attributes).toBe(2);
  });

  it("projects Increment 07 phase, status catalogue, question, automation, ops alert, webhook, archive, Stripe, SAML, and M365 sync events without leaking local ULIDs, dedupe keys, or bodies", () => {
    const inc07Events: readonly [string, string][] = [
      ["order.stage.advanced", "business"],
      ["order.stage.submitted", "business"],
      ["order.stage.reviewed", "business"],
      ["order.stage.reopened", "admin"],
      ["order.status_catalog.created", "admin"],
      ["order.question.asked", "business"],
      ["order.question.answered", "business"],
      ["order.admin_task.checked", "business"],
      ["order.stage_run.completed", "business"],
      ["order.stage_run.partial_failed", "business"],
      ["order.completion.scheduled", "business"],
      ["automation.rules.reordered", "admin"],
      ["ops.alert.opened", "job"],
      ["ops.alert.escalated", "job"],
      ["ops.alert.acknowledged", "job"],
      ["ops.alert.resolved", "job"],
      ["integration.webhook.lifecycle_queued", "integration"],
      ["file.playback.access", "file"],
      ["file.archive.built", "file"],
      ["payments.attempt.pending_async", "business"],
      ["payment.refund.flagged", "security"],
      ["identity.saml.mfa_mode_changed", "security"],
      ["storage.file_sync.completed", "integration"],
    ];
    for (const [name, expectedCat] of inc07Events) {
      const entry = findSiemCatalogueEntry(name);
      expect(entry, `missing catalogue entry for ${name}`).not.toBeNull();
      expect(entry!.category).toBe(expectedCat);
      expect(entry!.forwardable).toBe(true);
      expect(entry!.increment).toBe("07");
    }

    // D6 operational alert: forwards alert_source, alert_severity, reason_code; strips dedupe_key & alert text.
    const opsAlert = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "job",
        severity_text: "WARN",
        event_name: "ops.alert.opened",
        action: "open",
        outcome: "completed",
        resource_type: "operational_alert",
      }),
      attributes: {
        alert_source: "jobs.dead_letter",
        alert_severity: "critical",
        reason_code: "QUEUE_DEAD_LETTER_THRESHOLD",
        alert_public_id: "01JEALERT00000000000000001",
        dedupe_key: "jobs:dead_letter:order:01JESECRET",
        alert_title: "Customer Alice order sync stuck",
        alert_text: "SharePoint library /sites/Legal/CustomerA failed",
      },
    });
    expect(opsAlert.attributes).toEqual({
      alert_source: "jobs.dead_letter",
      alert_severity: "critical",
      reason_code: "QUEUE_DEAD_LETTER_THRESHOLD",
    });
    expect(opsAlert.dropped_attributes).toBe(4);

    // D2 status catalogue + D4 encrypted phase questions: forwards safe vocab/booleans, strips bodies/labels/ULIDs.
    const statusCreated = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "admin",
        severity_text: "INFO",
        event_name: "order.status_catalog.created",
        outcome: "completed",
      }),
      attributes: {
        status_key: "attorney_review",
        category: "working",
        attention: "staff_review",
        label: "Custom Attorney Review Label",
      },
    });
    expect(statusCreated.attributes).toEqual({
      status_key: "attorney_review",
      category: "working",
      attention: "staff_review",
    });

    const questionAnswered = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "business",
        severity_text: "INFO",
        event_name: "order.question.answered",
        outcome: "completed",
      }),
      attributes: {
        stage_key: "intake_phase",
        answer_version: 2,
        order_public_id: "01JEORDER00000000000000001",
        question_public_id: "01JEQUEST00000000000000001",
        answer_text: "Sensitive customer medical disclosure",
      },
    });
    expect(questionAnswered.attributes).toEqual({
      stage_key: "intake_phase",
      answer_version: 2,
    });

    // D7 webhook target_key: canonical production:P101..P401 allowed; subscription ULIDs & URLs dropped.
    const canonicalWebhook = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "integration",
        severity_text: "INFO",
        event_name: "integration.webhook.lifecycle_queued",
        outcome: "completed",
      }),
      attributes: {
        target_key: "production:P201",
        destination_url: "https://hooks.internal.example/secret",
      },
    });
    expect(canonicalWebhook.attributes).toEqual({ target_key: "production:P201" });

    const subscriptionWebhook = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "integration",
        severity_text: "INFO",
        event_name: "integration.webhook.lifecycle_queued",
        outcome: "completed",
      }),
      attributes: {
        target_key: "subscription:01JESUB0000000000000000001",
      },
    });
    expect(subscriptionWebhook.attributes).toEqual({});

    // D10 SAML login & MFA mode: forwards protocol/method/mfa_source, strips SAML XML assertion.
    const samlLogin = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "security",
        severity_text: "INFO",
        event_name: "auth.login.succeeded",
        outcome: "completed",
      }),
      attributes: {
        auth_method: "saml",
        method: "saml",
        protocol: "saml2",
        mfa_source: "entra_claim",
        assertion: "<saml:Assertion>SECRET</saml:Assertion>",
      },
    });
    expect(samlLogin.attributes).toEqual({
      auth_method: "saml",
      method: "saml",
      protocol: "saml2",
      mfa_source: "entra_claim",
    });

    const wireText = [
      formatRfc5424Message(opsAlert).text,
      formatJsonlRecord(questionAnswered).toString("utf8"),
      formatCefSyslogFrame(samlLogin).cefText,
    ].join("\n");
    expect(wireText).not.toContain("01JESECRET");
    expect(wireText).not.toContain("Customer Alice");
    expect(wireText).not.toContain("Sensitive customer medical disclosure");
    expect(wireText).not.toContain("<saml:Assertion>");
  });

  it("projects Increment 09 D2.3 trash, restore, purge, retention, and cleanup events without leaking batch_id, run_id, reason, or customer PII", () => {
    const inc09Events: readonly [string, string, string | null][] = [
      ["order.trashed", "admin", "order"],
      ["order.restored", "admin", "order"],
      ["order.purge_started", "admin", "order"],
      ["order.purged", "admin", "order"],
      ["order.purge_external_left", "admin", "order"],
      ["customer.trashed", "admin", "user"],
      ["customer.restored", "admin", "user"],
      ["customer.purge_started", "admin", "user"],
      ["customer.purged", "admin", "user"],
      ["customer.purge_external_left", "admin", "user"],
      ["trash.retention_changed", "admin", "setting"],
      ["trash.cleanup_completed", "job", "trash_cleanup"],
    ];

    for (const [name, expectedCat, expectedResource] of inc09Events) {
      const entry = findSiemCatalogueEntry(name);
      expect(entry, `missing catalogue entry for ${name}`).not.toBeNull();
      expect(entry!.eventName).toBe(name);
      expect(entry!.category).toBe(expectedCat);
      expect(entry!.resourceType).toBe(expectedResource);
      expect(entry!.forwardable).toBe(true);
      expect(entry!.increment).toBe("09");
    }

    const customerTrashed = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "admin",
        severity_text: "INFO",
        event_name: "customer.trashed",
        action: "transition",
        outcome: "completed",
        resource_type: "user",
      }),
      safe_counts: {
        cascaded_orders: 2,
        sessions_revoked: 3,
      },
      attributes: {
        reason_present: true,
        cascaded_orders: 2,
        batch_id: "01JETRASHBATCH000000000001",
        user_public_id: "01JEUSER000000000000000001",
        reason: "Zeus Greene requested closure of Ice Queen account RPCUS-A1B2CJJG5",
      },
    });
    expect(customerTrashed.attributes).toEqual({
      reason_present: true,
      cascaded_orders: 2,
    });
    expect(customerTrashed.safe_counts).toEqual({
      cascaded_orders: 2,
      sessions_revoked: 3,
    });
    expect(customerTrashed.dropped_attributes).toBe(3);

    const customerPurged = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "admin",
        severity_text: "WARN",
        event_name: "customer.purged",
        action: "delete",
        outcome: "completed",
        resource_type: "user",
      }),
      safe_counts: {
        deleted_files: 5,
        deleted_api_keys: 1,
        kept_paid_invoices: 2,
        cascaded_orders: 2,
      },
      attributes: {
        automatic: false,
        cascaded_orders: 2,
        batch_id: "01JETRASHBATCH000000000001",
        run_id: "01JEPURGERUN00000000000001",
        typed_confirmation: "RPCUS-A1B2CJJG5",
      },
    });
    expect(customerPurged.attributes).toEqual({
      automatic: false,
      cascaded_orders: 2,
    });
    expect(customerPurged.safe_counts).toEqual({
      deleted_files: 5,
      deleted_api_keys: 1,
      kept_paid_invoices: 2,
      cascaded_orders: 2,
    });

    const retentionChanged = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "admin",
        severity_text: "WARN",
        event_name: "trash.retention_changed",
        action: "update",
        outcome: "completed",
        resource_type: "setting",
      }),
      safe_counts: { due: 4, due_orders: 3, due_customers: 1 },
      attributes: {
        auto_cleanup_enabled: true,
        order_retention_days: 30,
        customer_retention_days: 60,
        due_count: 4,
        step_up_verified: true,
        typed_confirmation: "DELETE 4",
      },
    });
    expect(retentionChanged.attributes).toEqual({
      auto_cleanup_enabled: true,
      order_retention_days: 30,
      customer_retention_days: 60,
      due_count: 4,
      step_up_verified: true,
    });
    expect(retentionChanged.safe_counts).toEqual({
      due: 4,
      due_orders: 3,
      due_customers: 1,
    });

    const wireText = [
      formatRfc5424Message(customerTrashed).text,
      formatJsonlRecord(customerPurged).toString("utf8"),
      formatCefSyslogFrame(retentionChanged).cefText,
    ].join("\n");
    expect(wireText).not.toContain("01JETRASHBATCH000000000001");
    expect(wireText).not.toContain("01JEPURGERUN00000000000001");
    expect(wireText).not.toContain("Zeus Greene");
    expect(wireText).not.toContain("RPCUS-A1B2CJJG5");
    expect(wireText).not.toContain("DELETE 4");
  });

  it("maps Increment 10 status colours, phase policy acceptance, phase submission, and unavailable-policy alerts while withholding personal data", () => {
    const acceptanceEntry = findSiemCatalogueEntry("order.acceptance.recorded");
    expect(acceptanceEntry).not.toBeNull();
    expect(acceptanceEntry!.category).toBe("business");
    expect(acceptanceEntry!.resourceType).toBe("order");
    expect(acceptanceEntry!.forwardable).toBe(true);
    expect(acceptanceEntry!.increment).toBe("10");
    expect(acceptanceEntry!.forwardedAttributes).toEqual(
      expect.arrayContaining([
        "gate_key",
        "stage_key",
        "policy_version",
        "text_sha256",
        "signature_mode",
        "signature_match",
        "access",
      ]),
    );
    expect(acceptanceEntry!.withheldLocalKeys).toEqual(
      expect.arrayContaining([
        "acceptance_public_id",
        "policy_public_id",
        "order_public_id",
        "typed_name",
        "signer_name",
        "policy_text",
        "policy_title",
        "source_address",
        "user_agent",
      ]),
    );

    const statusCatalogEntry = findSiemCatalogueEntry("order.status_catalog.updated");
    expect(statusCatalogEntry).not.toBeNull();
    expect(statusCatalogEntry!.forwardedAttributes).toContain("color");
    expect(statusCatalogEntry!.withheldLocalKeys).toEqual(
      expect.arrayContaining(["label", "staff_label", "customer_label"]),
    );

    const stageSubmittedEntry = findSiemCatalogueEntry("order.stage.submitted");
    expect(stageSubmittedEntry).not.toBeNull();
    expect(stageSubmittedEntry!.forwardedAttributes).toEqual(
      expect.arrayContaining(["ack_source", "policy_version", "acknowledged", "review_needed", "moved_to"]),
    );
    expect(stageSubmittedEntry!.withheldLocalKeys).toEqual(
      expect.arrayContaining([
        "order_public_id",
        "policy_public_id",
        "acceptance_public_id",
        "typed_name",
        "policy_text",
        "ack_message",
      ]),
    );

    // D1: every named palette colour plus "none" forwards; non-palette/hex values and labels drop.
    for (const paletteColor of [...ORDER_STATUS_COLORS, "none"] as const) {
      const projected = sanitizeProjectedEvent({
        ...sampleEvent({
          category: "admin",
          severity_text: "INFO",
          event_name: "order.status_catalog.created",
          action: "create",
          outcome: "completed",
          resource_type: "order_status",
        }),
        attributes: {
          status_key: "ice_queen_check",
          status_category: "working",
          status_tone: "info",
          color: paletteColor,
          status_attention: "staff_review",
          version: 2,
          label: "Ice Queen Staff Check",
          staff_label: "Ice Queen Staff Check",
          customer_label: "In Review for Zeus Greene",
        },
      });
      expect(projected.attributes).toEqual({
        status_key: "ice_queen_check",
        status_category: "working",
        status_tone: "info",
        color: paletteColor,
        status_attention: "staff_review",
        version: 2,
      });
      expect(projected.dropped_attributes).toBe(3);
    }

    for (const invalidColor of ["#3b82f6", "crimson", "rgb(0,0,0)"]) {
      const rejectedColor = sanitizeProjectedEvent({
        ...sampleEvent({
          category: "admin",
          event_name: "order.status_catalog.updated",
          resource_type: "order_status",
        }),
        attributes: {
          status_key: "ice_queen_check",
          color: invalidColor,
        },
      });
      expect(rejectedColor.attributes).toEqual({ status_key: "ice_queen_check" });
      expect(rejectedColor.dropped_attributes).toBe(1);
    }

    // D2.2 / D2.6: order.acceptance.recorded (including max-length 48-char stage_key -> 54-char gate_key).
    const maxStageKey = `intake_${"a".repeat(41)}`;
    expect(maxStageKey.length).toBe(48);
    const sha = "a".repeat(64);
    const acceptanceProjected = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "business",
        severity_text: "INFO",
        event_name: "order.acceptance.recorded",
        action: "accept",
        outcome: "completed",
        resource_type: "order",
      }),
      attributes: {
        acceptance_public_id: "01JEACCEPT0000000000000001",
        policy_public_id: "01JEPOLICY0000000000000001",
        order_public_id: "01JEORDER00000000000000001",
        gate_key: `phase:${maxStageKey}`,
        stage_key: maxStageKey,
        policy_version: 4,
        text_sha256: sha,
        signature_mode: "typed_name",
        signature_match: "exact",
        access: "owner",
        typed_name: "Zeus Greene",
        signer_name: "Zeus Greene",
        policy_title: "Ice Queen Phase Policy",
        policy_text: "Full policy text signed by Zeus Greene (RPCUS-A1B2CJJG5).",
        source_address: "203.0.113.42",
        user_agent: "ReadyPacketsTestBrowser/1.0",
      },
    });
    expect(acceptanceProjected.attributes).toEqual({
      gate_key: `phase:${maxStageKey}`,
      stage_key: maxStageKey,
      policy_version: 4,
      text_sha256: sha,
      signature_mode: "typed_name",
      signature_match: "exact",
      access: "owner",
    });
    expect(acceptanceProjected.dropped_attributes).toBe(9);

    // D2.3 / D2.6: order.stage.submitted with policy + note ("both") and with note-only ("none" sentinels).
    const submittedBoth = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "business",
        severity_text: "INFO",
        event_name: "order.stage.submitted",
        action: "update",
        outcome: "completed",
        resource_type: "order",
      }),
      attributes: {
        stage_key: "intake_review",
        ack_policy: "required",
        acknowledged: true,
        ack_source: "both",
        ack_text_hash: sha,
        policy_public_id: "01JEPOLICY0000000000000001",
        policy_version: 4,
        acceptance_public_id: "01JEACCEPT0000000000000001",
        review_needed: true,
        moved_to: "ice_queen_check",
        progress_percent: 60,
        order_public_id: "01JEORDER00000000000000001",
        typed_name: "Zeus Greene",
        policy_text: "Policy body for Ice Queen.",
        ack_message: "Zeus Greene confirms phase documents are complete.",
      },
    });
    expect(submittedBoth.attributes).toEqual({
      stage_key: "intake_review",
      ack_policy: "required",
      acknowledged: true,
      ack_source: "both",
      ack_text_hash: sha,
      policy_version: 4,
      review_needed: true,
      moved_to: "ice_queen_check",
      progress_percent: 60,
    });
    expect(submittedBoth.dropped_attributes).toBe(6);

    const submittedNoteOnly = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "business",
        severity_text: "INFO",
        event_name: "order.stage.submitted",
        action: "update",
        outcome: "completed",
        resource_type: "order",
      }),
      attributes: {
        stage_key: "intake_review",
        ack_policy: "required",
        acknowledged: true,
        ack_source: "message",
        policy_public_id: "none",
        policy_version: "none",
        acceptance_public_id: "none",
        review_needed: false,
        moved_to: "none",
        progress_percent: 40,
      },
    });
    expect(submittedNoteOnly.attributes).toEqual({
      stage_key: "intake_review",
      ack_policy: "required",
      acknowledged: true,
      ack_source: "message",
      policy_version: "none",
      review_needed: false,
      moved_to: "none",
      progress_percent: 40,
    });
    expect(submittedNoteOnly.dropped_attributes).toBe(2);

    const invalidStringPolicyVersion = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "business",
        event_name: "order.stage.submitted",
        resource_type: "order",
      }),
      attributes: {
        stage_key: "intake_review",
        policy_version: "v4_ice_queen",
      },
    });
    expect(invalidStringPolicyVersion.attributes).toEqual({ stage_key: "intake_review" });
    expect(invalidStringPolicyVersion.dropped_attributes).toBe(1);

    // D2.3: unavailable required phase policy operational alert (PHASE_POLICY_UNAVAILABLE).
    const unavailablePolicyAlert = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "job",
        severity_text: "WARN",
        event_name: "ops.alert.opened",
        action: "create",
        outcome: "completed",
        reason_code: "PHASE_POLICY_UNAVAILABLE",
        resource_type: "operational_alert",
      }),
      attributes: {
        alert_source: "stage_bundle",
        alert_severity: "warning",
        alert_public_id: "01JEOPSALERT00000000000001",
        order_public_id: "01JEORDER00000000000000001",
        dedup_key: "phase_policy:42:intake_review",
        title: "Policy for phase Intake Review of workflow Ice Queen is not available",
        text: "Customer Zeus Greene (RPCUS-A1B2CJJG5) opened an unavailable policy phase.",
      },
    });
    expect(unavailablePolicyAlert.reason_code).toBe("PHASE_POLICY_UNAVAILABLE");
    expect(unavailablePolicyAlert.attributes).toEqual({
      alert_source: "stage_bundle",
      alert_severity: "warning",
    });
    expect(unavailablePolicyAlert.dropped_attributes).toBe(5);

    const wireFormats = [
      formatRfc5424Message(acceptanceProjected).text,
      formatJsonlRecord(submittedBoth).toString("utf8"),
      formatCefSyslogFrame(unavailablePolicyAlert).cefText,
      formatOtlpLogsPayload([acceptanceProjected, submittedBoth, unavailablePolicyAlert]).toString("utf8"),
    ].join("\n");
    expect(wireFormats).not.toContain("Zeus Greene");
    expect(wireFormats).not.toContain("RPCUS-A1B2CJJG5");
    expect(wireFormats).not.toContain("Ice Queen");
    expect(wireFormats).not.toContain("01JEACCEPT0000000000000001");
    expect(wireFormats).not.toContain("01JEPOLICY0000000000000001");
    expect(wireFormats).not.toContain("01JEORDER00000000000000001");
    expect(wireFormats).not.toContain("203.0.113.42");
  });

  it("maps every Increment 12 D8 welcome wizard event and withholds public ids, policy text and signer names", () => {
    const d8: [string, string, string][] = [
      ["onboarding.wizard.draft_saved", "admin", "onboarding_wizard"], ["onboarding.wizard.published", "admin", "onboarding_wizard"],
      ["onboarding.wizard.enabled", "admin", "onboarding_wizard"], ["onboarding.wizard.disabled", "admin", "onboarding_wizard"],
      ["onboarding.started", "business", "user"], ["onboarding.step_completed", "business", "user"], ["onboarding.completed", "business", "user"],
      ["onboarding.declined", "business", "user"], ["onboarding.session_ended", "security", "session"], ["onboarding.step_blocked_unavailable", "system", "user"],
      ["onboarding.action_queued", "business", "user"], ["onboarding.action_skipped", "business", "user"],
    ];
    for (const [name, category, resourceType] of d8) {
      const entry = findSiemCatalogueEntry(name);
      expect(entry, name).not.toBeNull();
      expect(entry!.eventName).toBe(name);
      expect(entry!.category).toBe(category);
      expect(entry!.resourceType).toBe(resourceType);
      expect(entry!.forwardable).toBe(true);
      expect(entry!.increment).toBe("12");
      expect(entry!.withheldLocalKeys).toEqual(expect.arrayContaining(["wizard_version_public_id", "policy_public_id", "acceptance_public_id", "decline_public_id", "run_public_id", "policy_text", "signer_name", "typed_name"]));
    }

    const declined = sanitizeProjectedEvent({
      ...sampleEvent({ category: "business", severity_text: "WARN", event_name: "onboarding.declined", action: "refuse", outcome: "refused", resource_type: "user" }),
      attributes: {
        wizard_version: 3, wizard_version_public_id: "01JEWIZARD0000000000000001", step_key: "terms", step_type: "policy",
        policy_public_id: "01JEPOLICY0000000000000001", policy_version: 2, decline_public_id: "01JEDECLINE000000000000001",
        on_decline: "end_session", session_ended: true, duplicate: false, signer_name: "Zeus Greene", policy_text: "Ice Queen terms",
      },
    });
    expect(declined.attributes).toEqual({ wizard_version: 3, step_key: "terms", step_type: "policy", policy_version: 2, on_decline: "end_session", session_ended: true, duplicate: false });
    expect(declined.dropped_attributes).toBe(5);

    const queued = sanitizeProjectedEvent({
      ...sampleEvent({ category: "business", event_name: "onboarding.action_skipped", action: "enqueue", outcome: "canceled", resource_type: "user" }),
      attributes: { wizard_version: 3, step_key: "welcome_mail", source_key: "onboarding:3:welcome_mail", enqueue_status: "skipped_disabled", run_public_id: "01JERUN0000000000000000001" },
      safe_counts: { actions: 2 },
    });
    expect(queued.attributes).toEqual({ wizard_version: 3, step_key: "welcome_mail", source_key: "onboarding:3:welcome_mail", enqueue_status: "skipped_disabled" });
    expect(queued.safe_counts).toEqual({ actions: 2 });

    const bad = sanitizeProjectedEvent({
      ...sampleEvent({ category: "business", event_name: "onboarding.declined", resource_type: "user" }),
      attributes: { on_decline: "sign_out_everyone", enqueue_status: "sent", step_key: "Terms For Zeus Greene" },
    });
    expect(bad.attributes).toEqual({});

    const published = sanitizeProjectedEvent({
      ...sampleEvent({ category: "admin", event_name: "onboarding.wizard.published", action: "publish", resource_type: "onboarding_wizard" }),
      attributes: { version_number: 4, version_public_id: "01JEWIZARD0000000000000002", definition_sha256: "b".repeat(64), require_repeat: false, automations_globally_enabled: true, change_summary: "Adds Zeus Greene" },
      safe_counts: { steps: 5, visible_steps: 4, automation_steps: 1 },
    });
    expect(published.attributes).toEqual({ version_number: 4, definition_sha256: "b".repeat(64), require_repeat: false, automations_globally_enabled: true });
    expect(published.safe_counts).toEqual({ steps: 5, visible_steps: 4, automation_steps: 1 });
    const policyDeclined = sanitizeProjectedEvent({
      ...sampleEvent({ category: "security", event_name: "policy.declined", action: "refuse", outcome: "completed", resource_type: "policy_version" }),
      attributes: {
        decline_public_id: "01JEDECLINE000000000000002", document_public_id: "01JEPOLICY0000000000000002", version_public_id: "01JEPOLICY0000000000000003",
        version_number: 2, wizard_version: 3, content_hash: "c".repeat(64), context: "onboarding", session_ended: true,
      },
    });
    expect(findSiemCatalogueEntry("policy.declined")?.increment).toBe("12");
    expect(policyDeclined.attributes).toEqual({ version_number: 2, wizard_version: 3, content_hash: "c".repeat(64), context: "onboarding", session_ended: true });
    expect(sanitizeProjectedEvent({ ...sampleEvent({ event_name: "policy.declined" }), attributes: { context: "Zeus Greene" } }).attributes).toEqual({});
    const failed = sanitizeProjectedEvent({
      ...sampleEvent({ category: "job", severity_text: "WARN", event_name: "onboarding.action_failed", action: "execute", outcome: "failed", resource_type: "onboarding_wizard" }),
      attributes: { source_key: "onboarding:3:welcome_mail", run_public_id: "01JERUN0000000000000000002", wizard_version: 3, step_key: "welcome_mail", trigger_key: "onboarding.step_completed", final_state: "partial_unknown" },
      safe_counts: { completed_steps: 1, skipped_steps: 0, failed_steps: 1 },
    });
    for (const name of ["onboarding.action_completed", "onboarding.action_failed"]) expect(findSiemCatalogueEntry(name)).toMatchObject({ category: "job", increment: "12", forwardable: true });
    expect(failed.attributes).toEqual({ source_key: "onboarding:3:welcome_mail", wizard_version: 3, step_key: "welcome_mail", trigger_key: "onboarding.step_completed", final_state: "partial_unknown" });
    expect(failed.safe_counts).toEqual({ completed_steps: 1, skipped_steps: 0, failed_steps: 1 });
    expect(sanitizeProjectedEvent({ ...sampleEvent({ category: "job", event_name: "onboarding.action_failed" }), attributes: { final_state: "exploded" } }).attributes).toEqual({});
    const wire = JSON.stringify([declined, queued, published, policyDeclined, failed]);
    for (const leak of ["Zeus Greene", "Ice Queen", "01JEWIZARD", "01JEPOLICY", "01JEDECLINE", "01JERUN"]) expect(wire).not.toContain(leak);
  });

  it("maps every Increment 13 order folder event the storage module emits, with counts only and never folder names", () => {
    const contracted = ["storage.order_folder_template.updated", "storage.order_folders.bulk_requested", "storage.order_folders.bulk_completed",
      "storage.order_folders.bulk_canceled", "storage.order_folders.bulk_failed"];
    // Reads the emitter source so a new or renamed storage.order_folder* event fails here until it is catalogued.
    const dir = join(process.cwd(), "server/modules/storage");
    const sources = readdirSync(dir, { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
      .map((f) => readFileSync(join(dir, f), "utf8"));
    const emitted = new Set<string>();
    for (const src of sources) {
      for (const m of src.matchAll(/["'`](storage\.order_folder(?:_template|s)\.[a-z_]+)["'`]/g)) emitted.add(m[1]!);
      // Event names must be literal so this check can see them.
      expect(src).not.toMatch(/`storage\.order_folder(?:_template|s)?\.?\$\{/);
    }
    expect(emitted.size).toBeGreaterThanOrEqual(4);
    for (const name of new Set([...contracted, ...emitted])) {
      const entry = findSiemCatalogueEntry(name);
      expect(entry?.eventName, name).toBe(name);
      expect(entry!.category).toBe("integration");
      expect(entry!.forwardable).toBe(true);
      expect(entry!.withheldLocalKeys).toEqual(expect.arrayContaining(["folder_name", "folder_path", "paths", "remote_path", "order_public_id", "run_public_id"]));
      for (const key of entry!.forwardedAttributes) expect(key.includes("name") || key.includes("path") || key.endsWith("template"), key).toBe(false);
    }
    for (const name of contracted) expect(findSiemCatalogueEntry(name)!.increment).toBe("13");

    const updated = sanitizeProjectedEvent({
      ...sampleEvent({ category: "integration", event_name: "storage.order_folder_template.updated", action: "update", outcome: "completed", resource_type: "storage_order_folder_template" }),
      attributes: { folder_names: "Zeus Greene Notes", folder_path: "customers/Zeus Greene/Notes" },
      safe_counts: { version: 4, folders: 12, added: 2, removed: 1, extra_destinations: 1 },
    });
    expect(updated.attributes).toEqual({});
    expect(updated.safe_counts).toEqual({ version: 4, folders: 12, added: 2, removed: 1, extra_destinations: 1 });
    const requested = sanitizeProjectedEvent({
      ...sampleEvent({ category: "integration", event_name: "storage.order_folders.bulk_requested", action: "ensure_folders", outcome: "completed", resource_type: "storage_order_folder_run" }),
      attributes: { scope: "open" }, safe_counts: { eligible: 40 },
    });
    expect(requested.attributes).toEqual({ scope: "open" });
    expect(requested.safe_counts).toEqual({ eligible: 40 });
    expect(sanitizeProjectedEvent({ ...sampleEvent({ event_name: "storage.order_folders.bulk_requested" }), attributes: { scope: "Zeus Greene" } }).attributes).toEqual({});
    const failed = sanitizeProjectedEvent({
      ...sampleEvent({ category: "integration", severity_text: "ERROR", event_name: "storage.order_folders.bulk_failed", action: "ensure_folders", outcome: "failed", resource_type: "storage_order_folder_run" }),
      safe_counts: { scanned: 120, staged: 7 },
    });
    expect(failed.safe_counts).toEqual({ scanned: 120, staged: 7 });
    expect(JSON.stringify([updated, requested, failed])).not.toContain("Zeus Greene");
  });

  it("maps Increment 14 e-mail branding events: setting saves forward key, version and value_changed only; test sends forward nothing", () => {
    for (const name of ["platform.setting.changed", "platform.feature.changed", "mail.branding.test_sent"]) {
      expect(findSiemCatalogueEntry(name)).toMatchObject({ eventName: name, increment: "14", forwardable: true });
    }
    expect(findSiemCatalogueEntry("mail.branding.test_sent")).toMatchObject({ category: "job", resourceType: "mail", forwardedAttributes: [], forwardedSafeCounts: [] });
    const saved = sanitizeProjectedEvent({
      ...sampleEvent({ category: "admin", event_name: "platform.setting.changed", action: "update", outcome: "completed", resource_type: "platform_setting" }),
      attributes: { setting_key: "jobs.mail.branding", version: 3, value_changed: true, old_value: "Ice Queen footer", new_value: "Zeus Greene", footer_note: "Zeus Greene", support_email: "zeus.greene@example.test" },
    });
    expect(saved.attributes).toEqual({ setting_key: "jobs.mail.branding", version: 3, value_changed: true });
    const test = sanitizeProjectedEvent({
      ...sampleEvent({ category: "job", event_name: "mail.branding.test_sent", action: "create", outcome: "completed", resource_type: "mail" }),
      attributes: { mail_public_id: "01JEMAIL000000000000000001", subject: "[TEST] Zeus Greene", recipient: "zeus.greene@example.test" },
    });
    expect(test.attributes).toEqual({});
    expect(JSON.stringify([saved, test])).not.toMatch(/Zeus Greene|Ice Queen|example\.test|01JEMAIL/);
  });

  it("enforces Increment 16 generated customer ID redaction safety net across plain values, nested values, keys, legacy 9-char IDs, and order numbers", () => {
    // 1. Plain values: top-level ID fields mask the 7-char name segment (`RPCUS-[name]-<RAND8>`),
    //    open-vocabulary string attributes carrying a generated ID are dropped, and re-sanitisation is idempotent.
    const plainProjected = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "admin",
        event_name: "admin.customer.reference_changed",
        action: "update",
        outcome: "completed",
        reason_code: "RPCUS-ZEUGREE-A1B2C3D4",
        correlation_id: "RPCUS-ZEUGREE-A1B2C3D4",
        parent_correlation_id: "rekey:rpcus-zeugree-a1b2c3d4/batch.1",
        job_id: "prefix_twenty_chars_RPCUS-ZEUGREE-A1B2C3D4",
        package_id: "evil[name]injection",
        import_id: "RPCUS-4111111-11111111-1",
        release_ref: "401cf89abcdef0123456789abcdef0123456789a",
      }),
      attributes: {
        reason_code: "RPCUS-ZEUGREE-A1B2C3D4",
        status_key: "rpcus-zeugree-a1b2c3d4",
        target: "customer/rpcus-zeugree-a1b2c3d4",
        alert_source: "err_twenty_five_chars_rpcus-zeugree-a1b2c3d4",
        stage_key: "intake_review",
      },
      safe_counts: {
        converted: 3,
        failed: 0,
        skipped_concurrent: 1,
        remaining: 2,
        batch_limit: 50,
        more: 1,
      },
    });

    expect(plainProjected.reason_code).toBe("RPCUS-[name]-A1B2C3D4");
    expect(plainProjected.correlation_id).toBe("RPCUS-[name]-A1B2C3D4");
    expect(plainProjected.parent_correlation_id).toBe("rekey:rpcus-[name]-a1b2c3d4/batch.1");
    expect(plainProjected.job_id).toBeNull();
    expect(plainProjected.package_id).toBeNull();
    expect(plainProjected.import_id).toBeNull();
    expect(plainProjected.release_ref).toBe("401cf89abcdef0123456789abcdef0123456789a");
    expect(plainProjected.attributes).toEqual({ stage_key: "intake_review" });
    expect(plainProjected.dropped_attributes).toBe(4);
    expect(plainProjected.safe_counts).toEqual({
      converted: 3,
      failed: 0,
      skipped_concurrent: 1,
      remaining: 2,
      batch_limit: 50,
      more: 1,
    });

    // Idempotent second pass preserves masked `RPCUS-[name]-<RAND8>` correlation tokens without dropping them.
    const secondPass = sanitizeProjectedEvent(plainProjected);
    expect(secondPass).toEqual(plainProjected);

    // Wire serialization across all 4 SIEM formats preserves random suffix `A1B2C3D4` and never leaks `ZEUGREE`.
    const syslog = formatRfc5424Message(plainProjected, { enterpriseNumber: 55555, sdIdName: "rp" });
    const jsonl = formatJsonlRecord(plainProjected).toString("utf8");
    const cef = formatCefSyslogFrame(plainProjected).syslogText;
    const otlp = formatOtlpLogsPayload([plainProjected]).toString("utf8");
    expect(syslog.text).toContain('reason="RPCUS-[name\\]-A1B2C3D4"');
    for (const wire of [syslog.text, jsonl, cef, otlp]) {
      expect(wire).not.toMatch(/ZEUGREE|zeugree/);
      expect(wire).toContain("A1B2C3D4");
    }

    // 2. Nested values: nested objects and arrays inside `attributes` / `safe_counts` carrying generated customer IDs are dropped.
    const nestedInput = {
      ...sampleEvent({ category: "admin", event_name: "admin.customer.reference_changed" }),
      attributes: {
        stage_key: { current: "RPCUS-ZEUGREE-A1B2C3D4", lower: "rpcus-zeugree-a1b2c3d4" } as unknown as string,
        status_key: ["RPCUS-ZEUGREE-A1B2C3D4"] as unknown as string,
        nested_payload: { deep: { customer_ref: "RPCUS-ZEUGREE-A1B2C3D4" } } as unknown as string,
      },
      safe_counts: {
        converted: { ref: "RPCUS-ZEUGREE-A1B2C3D4" } as unknown as number,
      },
    };
    const nestedProjected = sanitizeProjectedEvent(nestedInput);
    expect(nestedProjected.attributes).toEqual({});
    expect(nestedProjected.safe_counts).toEqual({});
    expect(nestedProjected.dropped_attributes).toBe(4);
    expect(JSON.stringify(nestedProjected)).not.toMatch(/ZEUGREE|zeugree|A1B2C3D4/);

    // 3. Keys: dynamic attribute or metric keys built from a generated customer ID are dropped.
    const keyProjected = sanitizeProjectedEvent({
      ...sampleEvent({ category: "admin", event_name: "admin.customer.reference_changed" }),
      attributes: {
        "RPCUS-ZEUGREE-A1B2C3D4": true,
        "rpcus-zeugree-a1b2c3d4": "active",
        "ref_rpcus-zeugree-a1b2c3d4": 1,
      },
      safe_counts: {
        "deleted_rpcus-zeugree-a1b2c3d4": 1,
        "RPCUS-ZEUGREE-A1B2C3D4": 2,
        deleted_orders: 4,
      },
    });
    expect(keyProjected.attributes).toEqual({});
    expect(keyProjected.safe_counts).toEqual({ deleted_orders: 4 });
    expect(keyProjected.dropped_attributes).toBe(5);
    expect(JSON.stringify(keyProjected)).not.toMatch(/ZEUGREE|zeugree|A1B2C3D4/);

    // 4. Old 9-character customer IDs (`RPCUS-` + 9 chars, no name letters) remain untouched.
    const legacyProjected = sanitizeProjectedEvent({
      ...sampleEvent({
        correlation_id: "RPCUS-A1B2CJJG5",
        parent_correlation_id: "legacy:rpcus-a1b2cjjg5",
        reason_code: "RPCUS-A1B2CJJG5",
      }),
      attributes: {
        reason_code: "RPCUS-A1B2CJJG5",
        status_key: "rpcus-a1b2cjjg5",
      },
    });
    expect(legacyProjected.correlation_id).toBe("RPCUS-A1B2CJJG5");
    expect(legacyProjected.parent_correlation_id).toBe("legacy:rpcus-a1b2cjjg5");
    expect(legacyProjected.reason_code).toBe("RPCUS-A1B2CJJG5");
    expect(legacyProjected.attributes).toEqual({
      reason_code: "RPCUS-A1B2CJJG5",
      status_key: "rpcus-a1b2cjjg5",
    });
    expect(legacyProjected.dropped_attributes).toBe(0);

    // 5. Order numbers (`RP-...`) remain untouched.
    const orderProjected = sanitizeProjectedEvent({
      ...sampleEvent({
        correlation_id: "RP-ICE-0001",
        package_id: "RP-JJG5-ZEUGRE-ICEQUE-001",
        reason_code: "RP-ICE-0001",
      }),
      attributes: {
        reason_code: "RP-ICE-0001",
        status_key: "rp-ice-0001",
      },
    });
    expect(orderProjected.correlation_id).toBe("RP-ICE-0001");
    expect(orderProjected.package_id).toBe("RP-JJG5-ZEUGRE-ICEQUE-001");
    expect(orderProjected.reason_code).toBe("RP-ICE-0001");
    expect(orderProjected.attributes).toEqual({
      reason_code: "RP-ICE-0001",
      status_key: "rp-ice-0001",
    });
    expect(orderProjected.dropped_attributes).toBe(0);
  });

  it("maps every Increment 17 e-mail MFA event in the SIEM catalogue and strips codes, addresses and names", () => {
    const inc17: [string, string, string][] = [
      ["auth.email_code.sent", "security", "user"],
      ["auth.email_code.send_denied", "security", "user"],
      ["auth.email_code.verified", "security", "user"],
      ["auth.email_code.denied", "security", "user"],
      ["auth.email_code.locked", "security", "user"],
      ["admin.user.mfa_method_changed", "admin", "user"],
      ["admin.settings.mfa_default_changed", "admin", "setting"],
      ["admin.staff.role_change_refused", "admin", "user"],
    ];
    for (const [name, category, resourceType] of inc17) {
      const entry = findSiemCatalogueEntry(name);
      expect(entry, name).not.toBeNull();
      expect(entry!.eventName).toBe(name);
      expect(entry!.category).toBe(category);
      expect(entry!.resourceType).toBe(resourceType);
      expect(entry!.forwardable).toBe(true);
      expect(entry!.increment).toBe("17");
    }

    const syntheticCode = ["000", "555"].join("");
    const methodChanged = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "admin",
        event_name: "admin.user.mfa_method_changed",
        action: "update",
        outcome: "completed",
        resource_type: "user",
      }),
      attributes: {
        previous_method: "authenticator",
        method: "both",
        sessions_revoked: 2,
        factors_removed: false,
        code: syntheticCode,
        email_code: syntheticCode,
        address_ref: "0123456789abcdef0123456789abcdef",
      },
    });
    expect(methodChanged.attributes).toEqual({
      previous_method: "authenticator",
      method: "both",
      sessions_revoked: 2,
      factors_removed: false,
    });
    expect(methodChanged.dropped_attributes).toBe(3);

    const defaultChanged = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "admin",
        event_name: "admin.settings.mfa_default_changed",
        action: "update",
        outcome: "completed",
        resource_type: "setting",
      }),
      attributes: {
        setting_key: "identity.mfa.default_method.customer",
        from_method: "authenticator",
        to_method: "email",
      },
    });
    expect(defaultChanged.attributes).toEqual({
      setting_key: "identity.mfa.default_method.customer",
      from_method: "authenticator",
      to_method: "email",
    });

    const roleRefused = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "admin",
        severity_text: "WARN",
        event_name: "admin.staff.role_change_refused",
        action: "update",
        outcome: "refused",
        reason_code: "PROMOTION_REQUIRES_AUTHENTICATOR",
        resource_type: "user",
      }),
      attributes: {
        to_role: "admin",
        reason: "used_email_codes",
      },
    });
    expect(roleRefused.attributes).toEqual({ to_role: "admin" });
    expect(roleRefused.dropped_attributes).toBe(1);

    const mfaVerified = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "security",
        event_name: "auth.mfa.verified",
        action: "authenticate",
        outcome: "completed",
        resource_type: "user",
      }),
      attributes: {
        factor: "email_code",
        mfa_method: "email_code",
        code: syntheticCode,
      },
    });
    expect(mfaVerified.attributes).toEqual({ factor: "email_code", mfa_method: "email_code" });

    const wire = [
      formatRfc5424Message(methodChanged).text,
      formatJsonlRecord(defaultChanged).toString("utf8"),
      formatCefSyslogFrame(roleRefused).cefText,
      formatOtlpLogsPayload([methodChanged, defaultChanged, roleRefused, mfaVerified]).toString("utf8"),
    ].join("\n");
    expect(wire.includes(syntheticCode)).toBe(false);
    expect(wire).not.toContain("0123456789abcdef0123456789abcdef");
    expect(wire).not.toContain("used_email_codes");
  });

  it("maps Increment 18 file.removed (customer & staff) in the SIEM catalogue and strips names, paths, addresses and decision messages", () => {
    const entry = findSiemCatalogueEntry("file.removed");
    expect(entry).not.toBeNull();
    expect(entry!.eventName).toBe("file.removed");
    expect(entry!.category).toBe("file");
    expect(entry!.resourceType).toBe("file");
    expect(entry!.forwardable).toBe(true);
    expect(entry!.increment).toBe("18");

    const denied = findSiemCatalogueEntry("file.access.denied");
    expect(denied).not.toBeNull();
    expect(denied!.category).toBe("security");
    expect(denied!.forwardable).toBe(true);

    for (const retained of ["true", "false", "unknown"] as const) {
      const removed = sanitizeProjectedEvent({
        ...sampleEvent({
          category: "file",
          event_name: "file.removed",
          action: "delete",
          outcome: "completed",
          actor_role: "customer",
          resource_type: "file",
        }),
        attributes: {
          removed_by: "customer",
          external_copy_retained: retained,
          stage_key: "phase_1_intake",
          file_name: "zeus-secret.pdf",
          remote_path: "/customers/RPCUS-ZEUGREE-A1B2C3D4/orders/ORD-1/zeus-secret.pdf",
          decision_message: "Please review your draft packet.",
          order_public_id: "01M9DWTDVBV0M56E8ZH801N5FK",
        },
        safe_counts: {
          versions_removed: 2,
          derivatives_removed: 1,
        },
      });
      expect(removed.attributes).toEqual({
        removed_by: "customer",
        external_copy_retained: retained,
        stage_key: "phase_1_intake",
      });
      expect(removed.safe_counts).toEqual({
        versions_removed: 2,
        derivatives_removed: 1,
      });
      expect(removed.dropped_attributes).toBe(4);

      const wire = [
        formatRfc5424Message(removed).text,
        formatJsonlRecord(removed).toString("utf8"),
        formatCefSyslogFrame(removed).cefText,
        formatOtlpLogsPayload([removed]).toString("utf8"),
      ].join("\n");
      expect(wire).not.toContain("zeus-secret.pdf");
      expect(wire).not.toContain("RPCUS-ZEUGREE-A1B2C3D4");
      expect(wire).not.toContain("Please review your draft packet.");
      expect(wire).not.toContain("01M9DWTDVBV0M56E8ZH801N5FK");
    }
  });

  it("maps Increment 18 storage.file_sync.root_layout_switched with counts only and strips paths, names, customer IDs and order refs", () => {
    const entry = findSiemCatalogueEntry("storage.file_sync.root_layout_switched");
    expect(entry).not.toBeNull();
    expect(entry!.eventName).toBe("storage.file_sync.root_layout_switched");
    expect(entry!.category).toBe("integration");
    expect(entry!.resourceType).toBeNull();
    expect(entry!.forwardable).toBe(true);
    expect(entry!.increment).toBe("18");

    const attempted = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "integration",
        event_name: "storage.file_sync.root_layout_switched",
        action: "root_layout_switch",
        outcome: "attempted",
        actor_role: "admin",
        resource_type: null,
      }),
      attributes: {
        remote_path: "/Zeus Greene-123/orders/ORD-1",
        customer_ref: "RPCUS-ZEUGREE-A1B2C3D4",
        order_ref: "RPORD-1001",
      },
      safe_counts: {
        legacy_roots: 7,
      },
    });
    expect(attempted.attributes).toEqual({});
    expect(attempted.safe_counts).toEqual({ legacy_roots: 7 });
    expect(attempted.dropped_attributes).toBe(3);

    const completed = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "integration",
        event_name: "storage.file_sync.root_layout_switched",
        action: "root_layout_switch",
        outcome: "completed",
        actor_role: "admin",
        resource_type: null,
      }),
      attributes: {
        previous_root: "/Zeus Greene-123",
      },
      safe_counts: {
        switched: 5,
        skipped: 2,
      },
    });
    expect(completed.attributes).toEqual({});
    expect(completed.safe_counts).toEqual({ switched: 5, skipped: 2 });
    expect(completed.dropped_attributes).toBe(1);

    const wire = [
      formatRfc5424Message(attempted).text,
      formatJsonlRecord(completed).toString("utf8"),
      formatCefSyslogFrame(completed).cefText,
      formatOtlpLogsPayload([attempted, completed]).toString("utf8"),
    ].join("\n");
    expect(wire).not.toContain("Zeus Greene");
    expect(wire).not.toContain("RPCUS-ZEUGREE-A1B2C3D4");
    expect(wire).not.toContain("RPORD-1001");
  });

  it("maps Increment 19 storage.order_folder.link_issued with route, library_kind and top-level reason_code only", () => {
    const entry = findSiemCatalogueEntry("storage.order_folder.link_issued");
    expect(entry).toBeDefined();
    expect(entry!.category).toBe("integration");
    expect(entry!.resourceType).toBe("order");
    expect(entry!.forwardable).toBe(true);
    expect(entry!.increment).toBe("19");
    expect(entry!.forwardedAttributes).toEqual(["route", "library_kind"]);
    expect(EXTERNAL_ATTRIBUTE_KEYS.has("route")).toBe(true);
    expect(EXTERNAL_ATTRIBUTE_KEYS.has("library_kind")).toBe(true);
    expect(EXTERNAL_STRING_ATTRIBUTE_KEYS.has("route")).toBe(true);
    expect(EXTERNAL_STRING_ATTRIBUTE_KEYS.has("library_kind")).toBe(true);

    const completed = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "integration",
        event_name: "storage.order_folder.link_issued",
        action: "open_folder_link",
        outcome: "completed",
        actor_role: "staff",
        resource_type: "order",
        reason_code: null,
      }),
      attributes: {
        route: "order_files",
        library_kind: "sharepoint",
        url: "https://contoso.sharepoint.com/sites/client/Shared%20Documents/Order-1",
        remote_path: "/Orders/Order-1",
        site_url: "https://contoso.sharepoint.com/sites/client",
        connection_name: "Primary SharePoint",
        order_public_id: "01JORDER000000000000000001",
      },
    });
    expect(completed.attributes).toEqual({
      route: "order_files",
      library_kind: "sharepoint",
    });
    expect(completed.dropped_attributes).toBe(5);

    const failed = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "integration",
        event_name: "storage.order_folder.link_issued",
        action: "open_folder_link",
        outcome: "failed",
        actor_role: "admin",
        resource_type: "order",
        reason_code: "STORAGE_FOLDER_LINK_NOT_FOUND",
      }),
      attributes: {
        route: "phase_files",
        library_kind: "onedrive",
        web_url: "https://contoso-my.sharepoint.com/personal/ops/Documents/Order-2",
        folder_name: "Secret Client Folder",
      },
    });
    expect(failed.reason_code).toBe("STORAGE_FOLDER_LINK_NOT_FOUND");
    expect(failed.attributes).toEqual({
      route: "phase_files",
      library_kind: "onedrive",
    });
    expect(failed.dropped_attributes).toBe(2);

    const wire = [
      formatRfc5424Message(completed).text,
      formatJsonlRecord(completed).toString("utf8"),
      formatCefSyslogFrame(failed).cefText,
      formatOtlpLogsPayload([completed, failed]).toString("utf8"),
    ].join("\n");
    expect(wire).toContain("order_files");
    expect(wire).toContain("sharepoint");
    expect(wire).toContain("STORAGE_FOLDER_LINK_NOT_FOUND");
    expect(wire).not.toContain("contoso.sharepoint.com");
    expect(wire).not.toContain("Primary SharePoint");
    expect(wire).not.toContain("Secret Client Folder");
    expect(wire).not.toContain("01JORDER000000000000000001");
  });

  it("enforces closed vocabularies for route and library_kind in SIEM projection (SX1): drops api.request.* route templates and out-of-vocabulary values", () => {
    for (const route of ["order_files", "phase_files", "order_folders"]) {
      for (const library_kind of ["sharepoint", "onedrive"]) {
        const projected = sanitizeProjectedEvent({
          ...sampleEvent({
            category: "integration",
            event_name: "storage.order_folder.link_issued",
            action: "open_folder_link",
            outcome: "completed",
            actor_role: "admin",
            resource_type: "order",
          }),
          attributes: { route, library_kind },
        });
        expect(projected.attributes).toEqual({ route, library_kind });
        expect(projected.dropped_attributes).toBe(0);
      }
    }

    // api.request.* events emitting routeTemplate must NOT forward route in SIEM projection (same as main 8b922a92)
    for (const [eventName, routeTemplate] of [
      ["api.request.write", "/api/v1/orders/:publicId"],
      ["api.request.replayed", "/api/v1/orders/:publicId/files"],
      ["api.request.read", "orders.list"],
    ] as const) {
      const projected = sanitizeProjectedEvent({
        ...sampleEvent({
          category: "integration",
          event_name: eventName,
          action: "create",
          outcome: "completed",
          actor_role: "system",
          resource_type: "order",
        }),
        attributes: { route: routeTemplate, method: "post", status: 201, replay: false },
      });
      expect(projected.attributes).not.toHaveProperty("route");
      expect(projected.attributes).toEqual({ method: "post" });
      expect(projected.dropped_attributes).toBe(3); // route (OOV), numeric status, non-allowlisted replay
    }

    // Out-of-vocabulary route and library_kind values are dropped
    const oov = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "integration",
        event_name: "storage.order_folder.link_issued",
        action: "open_folder_link",
        outcome: "completed",
        actor_role: "admin",
        resource_type: "order",
      }),
      attributes: {
        route: "custom_route",
        library_kind: "s3",
      },
    });
    expect(oov.attributes).toEqual({});
    expect(oov.dropped_attributes).toBe(2);
  });

  it("maps Increment 20 interrupted housekeeping job and schedule attention events with closed vocabularies and numeric keys (R10/R10a/R12)", () => {
    expect(findSiemCatalogueEntry("job.interrupted.superseded")).toMatchObject({
      category: "job",
      defaultSeverity: "WARN",
      resourceType: "job",
      forwardable: true,
      increment: "20",
      forwardedAttributes: ["job_type", "schedule_key", "original_reason", "slot_epoch_s", "attempt"],
    });
    expect(findSiemCatalogueEntry("job.interrupted.superseded.ongoing")).toMatchObject({
      category: "job",
      defaultSeverity: "WARN",
      resourceType: "job",
      forwardable: true,
      increment: "20",
      forwardedAttributes: ["job_type", "schedule_key", "original_reason", "slot_epoch_s", "attempt", "superseded_count"],
    });
    expect(findSiemCatalogueEntry("job.schedule.not_completing")).toMatchObject({
      category: "job",
      defaultSeverity: "ERROR",
      resourceType: "job",
      forwardable: true,
      increment: "20",
      forwardedAttributes: ["job_type", "schedule_key", "slot_epoch_s", "streak_length"],
    });
    expect(findSiemCatalogueEntry("job.schedule.recovered")).toMatchObject({
      category: "job",
      defaultSeverity: "INFO",
      resourceType: "job",
      forwardable: true,
      increment: "20",
      forwardedAttributes: ["job_type", "schedule_key", "slot_epoch_s", "streak_length"],
    });

    const superseded = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "job",
        event_name: "job.interrupted.superseded",
        severity_text: "WARN",
        action: "transition",
        outcome: "failed",
        reason_code: "JOB_INTERRUPTED_SUPERSEDED",
        actor_role: "system",
        resource_type: "job",
      }),
      attributes: {
        job_type: "audit.chain.seal",
        schedule_key: "audit.chain.seal",
        original_reason: "JOB_WORKER_STOPPED",
        slot_epoch_s: 1765440000,
        attempt: 1,
        schedule_slot: "2026-12-11T08:00:00.000Z",
        payload: "secret-payload",
      },
    });
    expect(superseded.attributes).toEqual({
      job_type: "audit.chain.seal",
      schedule_key: "audit.chain.seal",
      original_reason: "JOB_WORKER_STOPPED",
      slot_epoch_s: 1765440000,
      attempt: 1,
    });
    expect(superseded.dropped_attributes).toBe(2);

    const ongoing = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "job",
        event_name: "job.interrupted.superseded.ongoing",
        severity_text: "WARN",
        action: "transition",
        outcome: "failed",
        reason_code: "JOB_INTERRUPTED_SUPERSEDED",
        actor_role: "system",
        resource_type: "job",
      }),
      attributes: {
        job_type: "backup.remote_copy.sweep",
        schedule_key: "backup.scheduled.remote_sweep",
        original_reason: "JOB_LEASE_EXPIRED",
        slot_epoch_s: 1765443600,
        attempt: 1,
        superseded_count: 12,
      },
    });
    expect(ongoing.attributes).toEqual({
      job_type: "backup.remote_copy.sweep",
      schedule_key: "backup.scheduled.remote_sweep",
      original_reason: "JOB_LEASE_EXPIRED",
      slot_epoch_s: 1765443600,
      attempt: 1,
      superseded_count: 12,
    });
    expect(ongoing.dropped_attributes).toBe(0);

    const notCompleting = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "job",
        event_name: "job.schedule.not_completing",
        severity_text: "ERROR",
        action: "transition",
        outcome: "failed",
        reason_code: "JOB_SCHEDULE_NOT_COMPLETING",
        actor_role: "system",
        resource_type: "job",
      }),
      attributes: {
        job_type: "security.correlation.run",
        schedule_key: "security.correlation.minute",
        slot_epoch_s: 1765447200,
        streak_length: 3,
      },
    });
    expect(notCompleting.severity_text).toBe("ERROR");
    expect(notCompleting.attributes).toEqual({
      job_type: "security.correlation.run",
      schedule_key: "security.correlation.minute",
      slot_epoch_s: 1765447200,
      streak_length: 3,
    });
    expect(notCompleting.dropped_attributes).toBe(0);

    const recovered = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "job",
        event_name: "job.schedule.recovered",
        severity_text: "INFO",
        action: "transition",
        outcome: "completed",
        reason_code: "JOB_SCHEDULE_RECOVERED",
        actor_role: "system",
        resource_type: "job",
      }),
      attributes: {
        job_type: "audit.retention.run",
        schedule_key: "audit.retention.daily",
        slot_epoch_s: 1765450800,
        streak_length: 3,
      },
    });
    expect(recovered.attributes).toEqual({
      job_type: "audit.retention.run",
      schedule_key: "audit.retention.daily",
      slot_epoch_s: 1765450800,
      streak_length: 3,
    });
    expect(recovered.dropped_attributes).toBe(0);

    // Non-allow-listed job_type (e.g. backup.create via jobAudit) and OOV values are dropped without rejecting the event
    const gated = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "job",
        event_name: "job.unknown",
        severity_text: "WARN",
        action: "transition",
        outcome: "unknown",
        reason_code: "JOB_WORKER_STOPPED",
        actor_role: "system",
        resource_type: "job",
      }),
      attributes: {
        job_type: "backup.create",
        schedule_key: "backup.scheduled.daily",
        original_reason: "CHAIN_KEY_MISMATCH",
        slot_epoch_s: "2026-12-11T08:00:00.000Z" as unknown as number,
        streak_length: "3" as unknown as number,
        attempt: 1,
      },
    });
    expect(gated.event_name).toBe("job.unknown");
    expect(gated.attributes).toEqual({ attempt: 1 });
    expect(gated.dropped_attributes).toBe(5);
  });

  it("Increment 21: registers and projects order start, phase completion/acceptance, workflow restore, file version, bulk policy, and accepted copy view events", () => {
    const expectedEntries: Array<{
      eventName: string;
      attrs: string[];
      counts: string[];
    }> = [
      { eventName: "order.customer_started", attrs: ["workflow_format"], counts: [] },
      { eventName: "order.stage.advanced", attrs: ["completes_on", "acceptance"], counts: [] },
      { eventName: "order.stage.submitted", attrs: ["completes_on", "acceptance"], counts: [] },
      { eventName: "workflow.draft.changed", attrs: ["restored_from_version_number", "existing_workflow"], counts: [] },
      { eventName: "workflow.changed", attrs: ["restored_from_version_number"], counts: [] },
      { eventName: "file.customer_version.changed", attrs: ["from_version", "to_version"], counts: [] },
      { eventName: "policy.document.created", attrs: ["audience", "stamp_accepted_copy"], counts: [] },
      { eventName: "policy.document.updated", attrs: ["audience", "active", "stamp_accepted_copy"], counts: [] },
      { eventName: "policy.bulk_created", attrs: [], counts: ["documents"] },
      { eventName: "policy.accepted_copy.viewed", attrs: ["viewer_role", "copy_sequence"], counts: [] },
      { eventName: "policy.accepted_copy.integrity_failed", attrs: ["viewer_role"], counts: [] },
    ];

    for (const item of expectedEntries) {
      const entry = findSiemCatalogueEntry(item.eventName);
      expect(entry, `missing SIEM catalogue entry for ${item.eventName}`).not.toBeNull();
      expect(entry?.forwardable).toBe(true);
      for (const attr of item.attrs) {
        expect(entry?.forwardedAttributes).toContain(attr);
      }
      for (const count of item.counts) {
        expect(entry?.forwardedSafeCounts).toContain(count);
      }
    }

    const started = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "business",
        event_name: "order.customer_started",
        action: "create",
        outcome: "completed",
        resource_type: "order",
      }),
      attributes: { workflow_format: 2, order_public_id: "01JORDER000000000000000001" },
    });
    expect(started.attributes).toEqual({ workflow_format: 2 });
    expect(started.dropped_attributes).toBe(1);

    const submitted = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "business",
        event_name: "order.stage.submitted",
        action: "submit",
        outcome: "completed",
        resource_type: "order",
      }),
      attributes: { completes_on: "payment", acceptance: "automatic" },
    });
    expect(submitted.attributes).toEqual({ completes_on: "payment", acceptance: "automatic" });
    expect(submitted.dropped_attributes).toBe(0);

    const restored = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "admin",
        event_name: "workflow.draft.changed",
        action: "update",
        outcome: "completed",
        resource_type: "workflow",
      }),
      attributes: { restored_from_version_number: 4, existing_workflow: false },
    });
    expect(restored.attributes).toEqual({ restored_from_version_number: 4, existing_workflow: false });
    expect(restored.dropped_attributes).toBe(0);

    const fileVer = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "business",
        event_name: "file.customer_version.changed",
        action: "update",
        outcome: "completed",
        resource_type: "file",
      }),
      attributes: { from_version: 1, to_version: 3, filename: "secret.pdf" },
    });
    expect(fileVer.attributes).toEqual({ from_version: 1, to_version: 3 });
    expect(fileVer.dropped_attributes).toBe(1);

    const bulk = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "admin",
        event_name: "policy.bulk_created",
        action: "create",
        outcome: "completed",
        resource_type: "policy",
      }),
      safe_counts: { documents: 4 },
      attributes: { title: "Mutual NDA" },
    });
    expect(bulk.safe_counts).toEqual({ documents: 4 });
    expect(bulk.attributes).toEqual({});
    expect(bulk.dropped_attributes).toBe(1);

    const viewed = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "business",
        event_name: "policy.accepted_copy.viewed",
        action: "view",
        outcome: "completed",
        resource_type: "policy_acceptance",
      }),
      attributes: { viewer_role: "customer", copy_sequence: 2, customer_name: "Jane Example" },
    });
    expect(viewed.attributes).toEqual({ viewer_role: "customer", copy_sequence: 2 });
    expect(viewed.dropped_attributes).toBe(1);

    // Closed enum OOV values are withheld
    const oov = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "business",
        event_name: "policy.accepted_copy.viewed",
        action: "view",
        outcome: "completed",
        resource_type: "policy_acceptance",
      }),
      attributes: {
        viewer_role: "superuser",
        completes_on: "unknown",
        acceptance: "hybrid",
      },
    });
    expect(oov.attributes).toEqual({});
    expect(oov.dropped_attributes).toBe(3);

    // R28 compliance ops alert forwards alert_source="compliance" and reason_code while withholding copy/name/dedup_key
    const complianceAlert = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "job",
        event_name: "ops.alert.opened",
        severity_text: "ERROR",
        action: "open",
        outcome: "completed",
        reason_code: "ACCEPTED_COPY_INTEGRITY",
        resource_type: "operational_alert",
      }),
      attributes: {
        alert_source: "compliance",
        alert_severity: "error",
        dedup_key: "accepted_copy:01JCOPY0000000000000000001",
        customer_name: "Jane Example",
      },
    });
    expect(complianceAlert.attributes).toEqual({
      alert_source: "compliance",
      alert_severity: "error",
    });
    expect(complianceAlert.reason_code).toBe("ACCEPTED_COPY_INTEGRITY");
    expect(complianceAlert.dropped_attributes).toBe(2);

    // policy.document.created / updated forward stamp_accepted_copy boolean while withholding local IDs
    const docCreated = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "admin",
        event_name: "policy.document.created",
        action: "create",
        outcome: "completed",
        resource_type: "policy_document",
      }),
      attributes: {
        audience: "customer",
        stamp_accepted_copy: true,
        draft_version_public_id: "01JDRAFT000000000000000001",
      },
    });
    expect(docCreated.attributes).toEqual({
      audience: "customer",
      stamp_accepted_copy: true,
    });
    expect(docCreated.dropped_attributes).toBe(1);

    // policy.accepted_copy.integrity_failed forwards viewer_role + reason_code and withholds local IDs / copy / name
    const integrityFailed = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "security",
        event_name: "policy.accepted_copy.integrity_failed",
        severity_text: "ERROR",
        action: "verify",
        outcome: "failed",
        reason_code: "ACCEPTED_COPY_MAC_MISMATCH",
        resource_type: "policy_acceptance",
      }),
      attributes: {
        viewer_role: "staff",
        acceptance_public_id: "01JACC00000000000000000001",
        copy_public_id: "01JCOPY0000000000000000001",
        customer_name: "Jane Example",
      },
    });
    expect(integrityFailed.category).toBe("security");
    expect(integrityFailed.severity_text).toBe("ERROR");
    expect(integrityFailed.outcome).toBe("failed");
    expect(integrityFailed.reason_code).toBe("ACCEPTED_COPY_MAC_MISMATCH");
    expect(integrityFailed.attributes).toEqual({ viewer_role: "staff" });
    expect(integrityFailed.dropped_attributes).toBe(3);

    const decryptFailed = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "security",
        event_name: "policy.accepted_copy.integrity_failed",
        severity_text: "ERROR",
        action: "verify",
        outcome: "failed",
        reason_code: "ACCEPTED_COPY_DECRYPT_FAILED",
        resource_type: "policy_acceptance",
      }),
      attributes: {
        viewer_role: "customer",
        acceptance_public_id: "01JACC00000000000000000002",
      },
    });
    expect(decryptFailed.reason_code).toBe("ACCEPTED_COPY_DECRYPT_FAILED");
    expect(decryptFailed.attributes).toEqual({ viewer_role: "customer" });
    expect(decryptFailed.dropped_attributes).toBe(1);
  });

  it("maps every Increment 23 MFA self-choice event emitted by assurance and identity and strips codes, addresses and names", () => {
    const inc23: [string, string, string, string][] = [
      ["auth.mfa_method.choice_started", "security", "INFO", "user"],
      ["auth.mfa_method.chosen", "security", "INFO", "user"],
      ["auth.mfa_method.choice_denied", "security", "WARN", "user"],
      ["auth.mfa_method.choice_reset", "security", "INFO", "user"],
      ["admin.settings.mfa_customer_methods_changed", "admin", "INFO", "setting"],
      ["admin.settings.mfa_self_change_changed", "admin", "INFO", "setting"],
      ["auth.mfa_method.self_change_started", "security", "INFO", "user"],
      ["auth.mfa_method.self_changed", "security", "INFO", "user"],
      ["auth.mfa_method.self_change_denied", "security", "WARN", "user"],
      ["auth.mfa_method.self_change_cancelled", "security", "INFO", "user"],
    ];

    // Scan emitter sources so any new or renamed MFA self-choice/self-change event fails here until catalogued.
    const emitterPaths = [
      "server/modules/assurance/factors.ts",
      "server/modules/assurance/admin.ts",
      "server/modules/identity/mfaMethod.ts",
    ];
    const emitted = new Set<string>();
    for (const rel of emitterPaths) {
      const src = readFileSync(join(process.cwd(), rel), "utf8");
      for (const m of src.matchAll(/["'`](auth\.mfa_method\.[a-z_]+|admin\.settings\.mfa_[a-z_]+|admin\.user\.mfa_method_changed)["'`]/g)) {
        emitted.add(m[1]!);
      }
      expect(src, rel).not.toMatch(/`(?:auth\.mfa_method\.|admin\.settings\.mfa_)\$\{/);
    }
    expect(emitted.size).toBeGreaterThanOrEqual(10);
    for (const name of emitted) {
      const entry = findSiemCatalogueEntry(name);
      expect(entry?.eventName, name).toBe(name);
      expect(entry!.forwardable, name).toBe(true);
    }

    for (const [name, category, defaultSeverity, resourceType] of inc23) {
      const entry = findSiemCatalogueEntry(name);
      expect(entry, name).not.toBeNull();
      expect(entry!.eventName).toBe(name);
      expect(entry!.category).toBe(category);
      expect(entry!.defaultSeverity).toBe(defaultSeverity);
      expect(entry!.resourceType).toBe(resourceType);
      expect(entry!.forwardable).toBe(true);
      expect(entry!.increment).toBe("23");
    }

    const syntheticCode = ["000", "777"].join("");
    const chosen = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "security",
        event_name: "auth.mfa_method.chosen",
        action: "update",
        outcome: "completed",
        resource_type: "user",
      }),
      attributes: {
        method: "authenticator",
        source: "first_sign_in",
        code: syntheticCode,
        email_code: syntheticCode,
        address_ref: "0123456789abcdef0123456789abcdef",
        customer_name: "Zeus Greene",
      },
    });
    expect(chosen.attributes).toEqual({ method: "authenticator", source: "first_sign_in" });
    expect(chosen.dropped_attributes).toBe(4);

    const denied = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "security",
        severity_text: "WARN",
        event_name: "auth.mfa_method.choice_denied",
        action: "update",
        outcome: "denied",
        reason_code: "MFA_METHOD_NOT_ALLOWED",
        resource_type: "user",
      }),
      attributes: { code: syntheticCode, address_ref: "0123456789abcdef0123456789abcdef" },
    });
    expect(denied.reason_code).toBe("MFA_METHOD_NOT_ALLOWED");
    expect(denied.attributes).toEqual({});
    expect(denied.dropped_attributes).toBe(2);

    const methodsChanged = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "admin",
        event_name: "admin.settings.mfa_customer_methods_changed",
        action: "update",
        outcome: "completed",
        resource_type: "setting",
      }),
      attributes: {
        setting_key: "identity.mfa.customer_methods",
        from_methods: "authenticator,email",
        to_methods: "authenticator,email,both",
        actor_user_id: "42",
      },
    });
    expect(methodsChanged.attributes).toEqual({
      setting_key: "identity.mfa.customer_methods",
      from_methods: "authenticator,email",
      to_methods: "authenticator,email,both",
    });
    expect(methodsChanged.dropped_attributes).toBe(1);

    const selfChange = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "admin",
        event_name: "admin.settings.mfa_self_change_changed",
        action: "update",
        outcome: "completed",
        resource_type: "setting",
      }),
      attributes: {
        setting_key: "identity.mfa.customer_self_change",
        from_enabled: false,
        to_enabled: true,
        actor_user_id: "42",
      },
    });
    expect(selfChange.attributes).toEqual({
      setting_key: "identity.mfa.customer_self_change",
      from_enabled: false,
      to_enabled: true,
    });
    expect(selfChange.dropped_attributes).toBe(1);

    // Existing admin.settings.mfa_default_changed now permits "choose" in from_method / to_method.
    const defaultToChoose = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "admin",
        event_name: "admin.settings.mfa_default_changed",
        action: "update",
        outcome: "completed",
        resource_type: "setting",
      }),
      attributes: {
        setting_key: "identity.mfa.default_method.customer",
        from_method: "authenticator",
        to_method: "choose",
      },
    });
    expect(defaultToChoose.attributes).toEqual({
      setting_key: "identity.mfa.default_method.customer",
      from_method: "authenticator",
      to_method: "choose",
    });

    // Phase-2 self-change, admin source, and email_code purpose: "method_change".
    const selfChanged = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "security",
        event_name: "auth.mfa_method.self_changed",
        action: "update",
        outcome: "completed",
        resource_type: "user",
      }),
      safe_counts: { revoked_count: 2 },
      attributes: {
        previous_method: "authenticator",
        method: "email",
        factors_removed: true,
        source: "self_service",
        code: syntheticCode,
        address_ref: "0123456789abcdef0123456789abcdef",
      },
    });
    expect(selfChanged.attributes).toEqual({
      previous_method: "authenticator",
      method: "email",
      factors_removed: true,
      source: "self_service",
    });
    expect(selfChanged.safe_counts).toEqual({ revoked_count: 2 });
    expect(selfChanged.dropped_attributes).toBe(2);

    const adminChanged = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "admin",
        event_name: "admin.user.mfa_method_changed",
        action: "update",
        outcome: "completed",
        resource_type: "user",
      }),
      safe_counts: { revoked_count: 1 },
      attributes: {
        previous_method: "email",
        method: "authenticator",
        factors_removed: false,
        source: "administrator",
      },
    });
    expect(adminChanged.attributes).toEqual({
      previous_method: "email",
      method: "authenticator",
      factors_removed: false,
      source: "administrator",
    });

    const emailCodeMethodChange = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "security",
        event_name: "auth.email_code.sent",
        action: "create",
        outcome: "completed",
        resource_type: "user",
      }),
      attributes: {
        purpose: "method_change",
        factor: "email_code",
        code: syntheticCode,
      },
    });
    expect(emailCodeMethodChange.attributes).toEqual({
      purpose: "method_change",
      factor: "email_code",
    });
    expect(emailCodeMethodChange.dropped_attributes).toBe(1);

    // OOV values for closed vocabularies are withheld.
    const oov = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "security",
        event_name: "auth.mfa_method.chosen",
        action: "update",
        outcome: "completed",
        resource_type: "user",
      }),
      attributes: {
        source: "freeform_source",
        from_methods: "authenticator,sms",
        to_methods: "zeus@example.test",
      },
    });
    expect(oov.attributes).toEqual({});
    expect(oov.dropped_attributes).toBe(3);

    const wire = [
      formatRfc5424Message(chosen).text,
      formatJsonlRecord(methodsChanged).toString("utf8"),
      formatCefSyslogFrame(selfChange).cefText,
      formatOtlpLogsPayload([chosen, denied, methodsChanged, selfChange, defaultToChoose]).toString("utf8"),
    ].join("\n");
    expect(wire.includes(syntheticCode)).toBe(false);
    expect(wire).not.toContain("0123456789abcdef0123456789abcdef");
    expect(wire).not.toContain("Zeus Greene");
  });

  it("maps Increment 22 unknown-job reconciliation events and ensures emitted job.unknown.* events are catalogued", () => {
    const adminSource = readFileSync(new URL("../jobs/admin.ts", import.meta.url), "utf8");
    const emittedUnknownEvents = [...new Set(adminSource.match(/job\.unknown\.[a-z0-9_]+/g) ?? [])];
    expect(emittedUnknownEvents.length).toBeGreaterThanOrEqual(2);
    for (const eventName of emittedUnknownEvents) {
      const entry = findSiemCatalogueEntry(eventName);
      expect(entry, `Missing SIEM catalogue entry for emitted event ${eventName}`).not.toBeNull();
      expect(entry?.eventName).toBe(eventName);
      expect(entry?.category).toBe("job");
      expect(entry?.forwardable).toBe(true);
    }

    expect(findSiemCatalogueEntry("job.unknown.acknowledged")).toMatchObject({
      eventName: "job.unknown.acknowledged",
      category: "job",
      defaultSeverity: "INFO",
      resourceType: "job",
      forwardedAttributes: ["job_type", "schedule_key", "attempt"],
      forwardedSafeCounts: [],
      withheldLocalKeys: ["batch_id", "schedule_slot", "payload"],
      forwardable: true,
      increment: "22",
    });

    expect(findSiemCatalogueEntry("job.unknown.batch_reconciled")).toMatchObject({
      eventName: "job.unknown.batch_reconciled",
      category: "job",
      defaultSeverity: "INFO",
      resourceType: "job_admin",
      forwardedAttributes: ["external_systems_checked"],
      forwardedSafeCounts: [
        "requested",
        "reconciled",
        "skipped_already_reconciled",
        "skipped_not_unknown",
        "not_found",
        "failed",
        "external_effect",
        "housekeeping",
      ],
      withheldLocalKeys: ["batch_id"],
      forwardable: true,
      increment: "22",
    });

    const ackHousekeeping = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "job",
        event_name: "job.unknown.acknowledged",
        severity_text: "INFO",
        action: "transition",
        outcome: "completed",
        reason_code: "JOB_RECONCILIATION_ATTESTED",
        actor_role: "admin",
        resource_type: "job",
      }),
      attributes: {
        batch_id: "01JBATCH000000000000000001",
        job_type: "audit.chain.seal",
        schedule_key: "audit.chain.seal",
        schedule_slot: "2026-12-21T08:00:00.000Z",
        attempt: 1,
        payload: "secret-payload",
      },
    });
    expect(ackHousekeeping.attributes).toEqual({
      job_type: "audit.chain.seal",
      schedule_key: "audit.chain.seal",
      attempt: 1,
    });
    expect(ackHousekeeping.dropped_attributes).toBe(3);

    const ackExternalEffect = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "job",
        event_name: "job.unknown.acknowledged",
        severity_text: "INFO",
        action: "transition",
        outcome: "completed",
        reason_code: "JOB_RECONCILIATION_ATTESTED",
        actor_role: "admin",
        resource_type: "job",
      }),
      attributes: {
        batch_id: "01JBATCH000000000000000002",
        job_type: "mail.send",
      },
    });
    expect(ackExternalEffect.event_name).toBe("job.unknown.acknowledged");
    expect(ackExternalEffect.attributes).toEqual({});
    expect(ackExternalEffect.dropped_attributes).toBe(2);

    const batchSummary = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "job",
        event_name: "job.unknown.batch_reconciled",
        severity_text: "INFO",
        action: "reconcile_batch",
        outcome: "completed",
        reason_code: "JOB_RECONCILIATION_ATTESTED",
        actor_role: "admin",
        resource_type: "job_admin",
      }),
      attributes: {
        batch_id: "01JBATCH000000000000000003",
        external_systems_checked: true,
      },
      safe_counts: {
        requested: 5,
        reconciled: 3,
        skipped_already_reconciled: 1,
        skipped_not_unknown: 0,
        not_found: 1,
        failed: 0,
        external_effect: 1,
        housekeeping: 2,
      },
    });
    expect(batchSummary.attributes).toEqual({ external_systems_checked: true });
    expect(batchSummary.dropped_attributes).toBe(1);
    expect(batchSummary.safe_counts).toEqual({
      requested: 5,
      reconciled: 3,
      skipped_already_reconciled: 1,
      skipped_not_unknown: 0,
      not_found: 1,
      failed: 0,
      external_effect: 1,
      housekeeping: 2,
    });
  });

  it("projects Increment 26 workflow clone source IDs and order.questions.phase_applied counts while stripping prompt text", () => {
    const appliedEntry = findSiemCatalogueEntry("order.questions.phase_applied");
    expect(appliedEntry).not.toBeNull();
    expect(appliedEntry?.category).toBe("business");
    expect(appliedEntry?.increment).toBe("26");
    expect(appliedEntry?.forwardedAttributes).toEqual(["stage_key", "workflow_version_number", "trigger"]);
    expect(appliedEntry?.forwardedSafeCounts).toEqual(["applied", "skipped"]);

    const draftEntry = findSiemCatalogueEntry("workflow.draft.changed");
    expect(draftEntry?.forwardedAttributes).toContain("source_version_public_id");
    expect(draftEntry?.forwardedAttributes).toContain("source_draft_public_id");

    const sourceDraftId = "01J26DRAFT0000000000000001";
    const cloned = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "admin",
        event_name: "workflow.draft.changed",
        action: "create",
        outcome: "completed",
        resource_type: "order_workflow_draft",
      }),
      attributes: {
        existing_workflow: false,
        source_draft_public_id: sourceDraftId,
        prompt: "Secret question text must be stripped",
      },
    });
    expect(cloned.attributes).toEqual({ existing_workflow: false, source_draft_public_id: sourceDraftId });
    expect(cloned.dropped_attributes).toBe(1);

    // Non-ULID value in source_draft_public_id is rejected by SAFE_ULID_RE.
    const badClone = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "admin",
        event_name: "workflow.draft.changed",
        action: "create",
        outcome: "completed",
        resource_type: "order_workflow_draft",
      }),
      attributes: { source_draft_public_id: "not-a-ulid-prompt-text" },
    });
    expect(badClone.attributes).toEqual({});
    expect(badClone.dropped_attributes).toBe(1);

    const applied = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "business",
        event_name: "order.questions.phase_applied",
        action: "apply",
        outcome: "completed",
        resource_type: "order",
        actor_role: "system",
      }),
      attributes: {
        stage_key: "phase_1_intake",
        workflow_version_number: 3,
        trigger: "transition",
        order_public_id: "01JORDER000000000000000001",
        prompt: "Never forward prompt text",
      },
      safe_counts: { applied: 4, skipped: 1 },
    });
    expect(applied.attributes).toEqual({ stage_key: "phase_1_intake", workflow_version_number: 3, trigger: "transition" });
    expect(applied.safe_counts).toEqual({ applied: 4, skipped: 1 });
    expect(applied.dropped_attributes).toBe(2);
  });

  it("catalogues and projects Increment 24 portable_transfer and platform.config.* events with closed token-list validation", () => {
    const expected: Array<[string, string, string]> = [
      ["portable.authorization.denied", "security", "WARN"],
      ["portable.selection.searched", "portable_transfer", "INFO"],
      ["portable.selection.previewed", "portable_transfer", "INFO"],
      ["portable.export.requested", "portable_transfer", "INFO"],
      ["portable.export.refused", "portable_transfer", "WARN"],
      ["portable.export.prepared", "portable_transfer", "INFO"],
      ["portable.export.published", "portable_transfer", "INFO"],
      ["portable.export.download", "portable_transfer", "INFO"],
      ["portable.export.expired", "portable_transfer", "INFO"],
      ["portable.import.transition", "portable_transfer", "INFO"],
      ["portable.import.record", "portable_transfer", "INFO"],
      ["portable.import.verification_refused", "portable_transfer", "WARN"],
      ["platform.config.exported", "admin", "INFO"],
      ["platform.config.import.previewed", "admin", "INFO"],
      ["platform.config.imported", "admin", "WARN"],
      ["platform.config.import.refused", "admin", "WARN"],
    ];

    for (const [eventName, category, severity] of expected) {
      const entry = findSiemCatalogueEntry(eventName);
      expect(entry, `missing catalogue entry for ${eventName}`).not.toBeNull();
      expect(entry?.category).toBe(category);
      expect(entry?.defaultSeverity).toBe(severity);
      expect(entry?.forwardable).toBe(true);
      expect(entry?.increment).toBe("24");
    }

    // Token list validator checks
    expect(isValidSortedTokenList("none", EXTERNAL_TOKEN_LIST_VOCABULARIES.filter_keys!)).toBe(true);
    expect(isValidSortedTokenList("customer,from,status", EXTERNAL_TOKEN_LIST_VOCABULARIES.filter_keys!)).toBe(true);
    expect(isValidSortedTokenList("", EXTERNAL_TOKEN_LIST_VOCABULARIES.filter_keys!)).toBe(false);
    expect(isValidSortedTokenList("status,from", EXTERNAL_TOKEN_LIST_VOCABULARIES.filter_keys!)).toBe(false);
    expect(isValidSortedTokenList("from,from", EXTERNAL_TOKEN_LIST_VOCABULARIES.filter_keys!)).toBe(false);
    expect(isValidSortedTokenList("from, status", EXTERNAL_TOKEN_LIST_VOCABULARIES.filter_keys!)).toBe(false);
    expect(isValidSortedTokenList("none,status", EXTERNAL_TOKEN_LIST_VOCABULARIES.filter_keys!)).toBe(false);
    expect(isValidSortedTokenList("query", EXTERNAL_TOKEN_LIST_VOCABULARIES.filter_keys!)).toBe(false);

    expect(isValidSortedTokenList("connections,general,mail", EXTERNAL_TOKEN_LIST_VOCABULARIES.categories!)).toBe(true);
    expect(isValidSortedTokenList("", EXTERNAL_TOKEN_LIST_VOCABULARIES.categories!)).toBe(false);
    expect(isValidSortedTokenList("none", EXTERNAL_TOKEN_LIST_VOCABULARIES.categories!)).toBe(false);
    expect(isValidSortedTokenList("mail,general", EXTERNAL_TOKEN_LIST_VOCABULARIES.categories!)).toBe(false);
    expect(isValidSortedTokenList("secrets", EXTERNAL_TOKEN_LIST_VOCABULARIES.categories!)).toBe(false);

    // portable.selection.searched forwards closed attrs + results count and drops query text / ids
    const searched = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "portable_transfer",
        event_name: "portable.selection.searched",
        action: "search",
        outcome: "completed",
        actor_role: "admin",
        resource_type: "portable_export",
      }),
      attributes: {
        target: "orders",
        query_kind: "reference",
        filter_keys: "from,status,to",
        query_text: "RP-2026-0001",
      },
      safe_counts: { results: 12 },
    });
    expect(searched.attributes).toEqual({
      target: "orders",
      query_kind: "reference",
      filter_keys: "from,status,to",
    });
    expect(searched.safe_counts).toEqual({ results: 12 });
    expect(searched.dropped_attributes).toBe(1);

    // portable.selection.previewed forwards selection_kind, within_limits, exceeded_limit + counts
    const previewed = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "portable_transfer",
        event_name: "portable.selection.previewed",
        action: "preview",
        outcome: "completed",
        actor_role: "admin",
        resource_type: "portable_export",
      }),
      attributes: {
        selection_kind: "records",
        within_limits: false,
        exceeded_limit: "total_bytes",
      },
      safe_counts: {
        customers: 4,
        orders: 9,
        group_added_orders: 2,
        files: 18,
        file_bytes: 1048576,
      },
    });
    expect(previewed.attributes).toEqual({
      selection_kind: "records",
      within_limits: false,
      exceeded_limit: "total_bytes",
    });
    expect(previewed.safe_counts).toEqual({
      customers: 4,
      orders: 9,
      group_added_orders: 2,
      files: 18,
      file_bytes: 1048576,
    });
    expect(previewed.dropped_attributes).toBe(0);

    // portable.import.transition forwards phase and withholds local operation_id
    const transition = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "portable_transfer",
        event_name: "portable.import.transition",
        action: "transition",
        outcome: "completed",
        actor_role: "admin",
        resource_type: "portable_import",
      }),
      attributes: {
        phase: "applying",
        operation_id: "01JOP000000000000000000001",
      },
    });
    expect(transition.attributes).toEqual({ phase: "applying" });
    expect(transition.dropped_attributes).toBe(1);

    // platform.config.imported forwards v2 attrs + counts and drops invalid categories / secret values
    const imported = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "admin",
        event_name: "platform.config.imported",
        severity_text: "WARN",
        action: "import",
        outcome: "completed",
        actor_role: "admin",
        resource_type: "platform_config",
      }),
      attributes: {
        format_version: "2",
        categories: "connections,general,mail,security",
        access_critical_confirmed: true,
        secret_value: "rpenc:v1:should-never-leave",
      },
      safe_counts: { settings: 24, access_critical: 2 },
    });
    expect(imported.attributes).toEqual({
      format_version: "2",
      categories: "connections,general,mail,security",
      access_critical_confirmed: true,
    });
    expect(imported.safe_counts).toEqual({ settings: 24, access_critical: 2 });
    expect(imported.dropped_attributes).toBe(1);

    // Out-of-vocabulary or unsorted token lists are dropped
    const badTokens = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "admin",
        event_name: "platform.config.exported",
        action: "export",
        outcome: "completed",
        actor_role: "admin",
        resource_type: "platform_config",
      }),
      attributes: {
        format_version: "99",
        categories: "mail,general",
        filter_keys: "",
      },
    });
    expect(badTokens.attributes).toEqual({});
    expect(badTokens.dropped_attributes).toBe(3);
  });

  it("Increment 25: factory reset catalogue, closed stage/evidence_channel enums, category counts, and run_public_id withholding", () => {
    const adminEvents = [
      "platform.factory_reset.previewed",
      "platform.factory_reset.confirmed",
      "platform.factory_reset.refused",
      "platform.factory_reset.cancelled",
      "platform.factory_reset.started",
      "platform.factory_reset.continued",
      "platform.factory_reset.abandoned",
    ];
    const systemEvents = [
      "platform.factory_reset.stage_completed",
      "platform.factory_reset.stage_failed",
      "platform.factory_reset.expired",
      "platform.factory_reset.completed",
      "platform.factory_reset.evidence_sent",
    ];

    for (const name of [...adminEvents, ...systemEvents]) {
      const entry = findSiemCatalogueEntry(name);
      expect(entry, `missing catalogue entry for ${name}`).not.toBeNull();
      expect(entry!.increment).toBe("25");
      expect(entry!.resourceType).toBe("factory_reset_run");
      expect(entry!.forwardable).toBe(true);
      expect(entry!.withheldLocalKeys).toContain("run_public_id");
      expect(entry!.forwardedAttributes).not.toContain("run_public_id");
      expect(entry!.category).toBe(adminEvents.includes(name) ? "admin" : "system");
    }

    expect(findSiemCatalogueEntry("platform.factory_reset.previewed")!.description).toContain(
      "customers erased in place",
    );
    expect(findSiemCatalogueEntry("platform.factory_reset.completed")!.description).toContain(
      "customers erased in place",
    );
    expect(findSiemCatalogueEntry("platform.factory_reset.confirmed")!.forwardedAttributes).toContain(
      "evidence_independent",
    );

    const confirmed = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "admin",
        event_name: "platform.factory_reset.confirmed",
        severity_text: "WARN",
        action: "transition",
        outcome: "completed",
        actor_role: "admin",
        resource_type: "factory_reset_run",
      }),
      attributes: {
        option_staff: false,
        option_backups: true,
        option_configuration: false,
        evidence_independent: true,
        run_public_id: "01JRESET000000000000000002",
      },
    });
    expect(confirmed.attributes).toEqual({
      option_staff: false,
      option_backups: true,
      option_configuration: false,
      evidence_independent: true,
    });
    expect(confirmed.dropped_attributes).toBe(1);

    // Q25-14 (LD-25-22): platform.factory_reset.cancelled accepts reason_code MANIFEST_CHANGED with 0 dropped attributes and unchanged forwarded fields.
    const cancelledManifest = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "admin",
        event_name: "platform.factory_reset.cancelled",
        severity_text: "INFO",
        action: "transition",
        outcome: "completed",
        reason_code: "MANIFEST_CHANGED",
        actor_role: "admin",
        resource_type: "factory_reset_run",
      }),
      attributes: {
        option_staff: false,
        option_backups: false,
        option_configuration: true,
      },
    });
    expect(cancelledManifest.reason_code).toBe("MANIFEST_CHANGED");
    expect(cancelledManifest.attributes).toEqual({
      option_staff: false,
      option_backups: false,
      option_configuration: true,
    });
    expect(cancelledManifest.dropped_attributes).toBe(0);

    // Valid stage, options, reason_code, category safe_counts pass; run_public_id and unknown stage/channel are withheld.
    const r21ReasonCodes = [
      "MANIFEST_CHANGED",
      "HOST_RELEASE",
      "EVIDENCE_PENDING",
      "AUDIT_SEAL_INCOMPLETE",
      "EVIDENCE_NOT_INDEPENDENT",
      "STALE_RUNNING",
    ];
    for (const code of r21ReasonCodes) {
      const refused = sanitizeProjectedEvent({
        ...sampleEvent({
          category: "admin",
          event_name: "platform.factory_reset.refused",
          severity_text: "WARN",
          action: "refuse",
          outcome: "refused",
          reason_code: code,
          actor_role: "admin",
          resource_type: "factory_reset_run",
        }),
        attributes: {
          reason_code: code,
          stage: "revoke_sessions",
          option_staff: false,
          option_backups: true,
          option_configuration: false,
          run_public_id: "01JRESET000000000000000001",
        },
      });
      expect(refused.reason_code).toBe(code);
      expect(refused.attributes).toEqual({
        reason_code: code,
        stage: "revoke_sessions",
        option_staff: false,
        option_backups: true,
        option_configuration: false,
      });
      expect("run_public_id" in refused.attributes).toBe(false);
      expect(refused.dropped_attributes).toBe(1);
    }

    const rejectedEnums = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "system",
        event_name: "platform.factory_reset.evidence_sent",
        severity_text: "INFO",
        action: "send",
        outcome: "completed",
        actor_role: "system",
        resource_type: "factory_reset_run",
      }),
      attributes: {
        stage: "not_a_real_stage",
        evidence_channel: "webhook",
      },
      safe_counts: {
        mail_sent: 2,
        mail_failed: 0,
        siem_delivered: 1,
        siem_failed: 0,
        siem_skipped: 1,
      },
    });
    expect(rejectedEnums.attributes).toEqual({});
    expect(rejectedEnums.dropped_attributes).toBe(2);
    expect(rejectedEnums.safe_counts).toEqual({
      mail_sent: 2,
      mail_failed: 0,
      siem_delivered: 1,
      siem_failed: 0,
      siem_skipped: 1,
    });

    const completed = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "system",
        event_name: "platform.factory_reset.completed",
        severity_text: "WARN",
        action: "complete",
        outcome: "completed",
        actor_role: "system",
        resource_type: "factory_reset_run",
      }),
      attributes: {
        option_staff: true,
        option_backups: false,
        option_configuration: true,
      },
      safe_counts: {
        removed_customers: 4,
        removed_staff_erased_in_place: 1,
        not_removed_external_copy_records: 2,
        not_removed_referrals_promotions: 0,
      },
    });
    expect(completed.safe_counts).toEqual({
      removed_customers: 4,
      removed_staff_erased_in_place: 1,
      not_removed_external_copy_records: 2,
      not_removed_referrals_promotions: 0,
    });

    // L-25bx: SIEM catalogue & projection preserve part_index, part_total, and inventory_sha256 with dropped_attributes = 0.
    for (const chunkedEvent of [
      "platform.factory_reset.previewed",
      "platform.factory_reset.completed",
      "platform.factory_reset.abandoned",
      "platform.factory_reset.stage_completed",
      "platform.factory_reset.stage_failed",
    ]) {
      const attrs = findSiemCatalogueEntry(chunkedEvent)!.forwardedAttributes;
      expect(attrs, `${chunkedEvent} part_index`).toContain("part_index");
      expect(attrs, `${chunkedEvent} part_total`).toContain("part_total");
    }
    expect(findSiemCatalogueEntry("platform.factory_reset.previewed")!.forwardedAttributes).toContain("inventory_sha256");
    expect(findSiemCatalogueEntry("platform.factory_reset.confirmed")!.forwardedAttributes).toContain("inventory_sha256");

    // 2-part completed event projected to SIEM: part markers survive and dropped_attributes is 0.
    for (const partIndex of [1, 2]) {
      const part = sanitizeProjectedEvent({
        ...sampleEvent({
          category: "system",
          event_name: "platform.factory_reset.completed",
          severity_text: "WARN",
          action: "complete",
          outcome: "completed",
          actor_role: "system",
          resource_type: "factory_reset_run",
        }),
        attributes: {
          option_staff: false,
          option_backups: true,
          option_configuration: false,
          backups_outcome: "deleted",
          part_index: partIndex,
          part_total: 2,
        },
        safe_counts: partIndex === 1
          ? { removed_customers: 4, removed_orders: 9 }
          : { not_removed_external_copy_records: 2, not_removed_referrals_promotions: 0 },
      });
      expect(part.attributes).toEqual({
        option_staff: false,
        option_backups: true,
        option_configuration: false,
        backups_outcome: "deleted",
        part_index: partIndex,
        part_total: 2,
      });
      expect(part.dropped_attributes).toBe(0);
    }

    // 2-part host-release abandoned event projected to SIEM: part markers and safe_counts survive and dropped_attributes is 0.
    for (const partIndex of [1, 2]) {
      const part = sanitizeProjectedEvent({
        ...sampleEvent({
          category: "admin",
          event_name: "platform.factory_reset.abandoned",
          severity_text: "WARN",
          action: "abandon",
          outcome: "completed",
          reason_code: "HOST_RELEASE",
          actor_role: "admin",
          resource_type: "factory_reset_run",
        }),
        attributes: {
          stage: "orders",
          reason_code: "HOST_RELEASE",
          backups_outcome: "kept",
          part_index: partIndex,
          part_total: 2,
        },
        safe_counts: partIndex === 1
          ? { removed_customers: 3, removed_orders: 5 }
          : { not_removed_external_copy_records: 1, not_removed_backups: 2 },
      });
      expect(part.attributes).toEqual({
        stage: "orders",
        reason_code: "HOST_RELEASE",
        backups_outcome: "kept",
        part_index: partIndex,
        part_total: 2,
      });
      expect(part.dropped_attributes).toBe(0);
    }

    // previewed and confirmed carry inventory_sha256 (64-char hex digest) with dropped_attributes = 0.
    const digest = "a".repeat(64);
    const previewPart = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "admin",
        event_name: "platform.factory_reset.previewed",
        severity_text: "INFO",
        action: "read",
        outcome: "completed",
        actor_role: "admin",
        resource_type: "factory_reset_run",
      }),
      attributes: {
        option_staff: false,
        option_backups: false,
        option_configuration: false,
        inventory_sha256: digest,
        part_index: 1,
        part_total: 2,
      },
      safe_counts: { removed_customers: 2 },
    });
    expect(previewPart.attributes).toEqual({
      option_staff: false,
      option_backups: false,
      option_configuration: false,
      inventory_sha256: digest,
      part_index: 1,
      part_total: 2,
    });
    expect(previewPart.dropped_attributes).toBe(0);

    const confirmedWithDigest = sanitizeProjectedEvent({
      ...sampleEvent({
        category: "admin",
        event_name: "platform.factory_reset.confirmed",
        severity_text: "WARN",
        action: "transition",
        outcome: "completed",
        actor_role: "admin",
        resource_type: "factory_reset_run",
      }),
      attributes: {
        option_staff: false,
        option_backups: false,
        option_configuration: false,
        evidence_independent: true,
        inventory_sha256: digest,
      },
    });
    expect(confirmedWithDigest.attributes).toEqual({
      option_staff: false,
      option_backups: false,
      option_configuration: false,
      evidence_independent: true,
      inventory_sha256: digest,
    });
    expect(confirmedWithDigest.dropped_attributes).toBe(0);
  });
});
