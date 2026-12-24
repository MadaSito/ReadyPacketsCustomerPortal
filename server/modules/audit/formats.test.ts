/** Export encoding: CSV formula injection, CEF header/extension escaping, JSONL line safety. */
import { describe, expect, it } from "vitest";
import { cefHeader, cefValue, csvCell, toCefLine, toCsvRow, toJsonLine } from "./formats.js";
import type { AuditEnvelope, ExternalAuditEvent } from "./envelope.js";

const base = {
  event_id: "01JD0000000000000000000001",
  occurred_at: "2026-11-20T12:00:00.000Z",
  observed_at: "2026-11-20T12:00:00.000Z",
  severity_text: "WARN",
  category: "security",
  event_name: "auth.login.failed",
  action: "login",
  outcome: "failed",
  reason_code: "BAD_CREDENTIALS",
  actor_role: "anonymous",
  actor_ref: "a".repeat(32),
  request_id: "req-1",
  correlation_id: "corr=1|x",
  chain_seq: 9,
  attributes: { note: "=HYPERLINK(\"http://evil.example.test\")" },
} as unknown as ExternalAuditEvent;

describe("CSV", () => {
  it.each(["=1+1", "+1", "-1", "@SUM(A1)", "\t=1", "\r=1", "＝1", "＋1", "－1", "＠x", " =1", "\u00A0=1"])("neutralises formula-leading %j", (v) => {
    const cell = csvCell(v);
    const unquoted = cell.startsWith('"') ? cell.slice(1, -1).replace(/""/g, '"') : cell;
    expect(unquoted.startsWith("'")).toBe(true);
  });
  it("RFC 4180 quoting for comma, quote and newline", () => {
    expect(csvCell('a,"b"\nc')).toBe('"a,""b""\nc"');
    expect(csvCell("plain")).toBe("plain");
    expect(csvCell(null)).toBe("");
  });
  it("object cells (attributes) are JSON then neutralised; a row has exactly one line terminator", () => {
    const row = toCsvRow(base, "external");
    expect(row.endsWith("\r\n")).toBe(true);
    expect(row.slice(0, -2)).not.toMatch(/\r\n/);
    expect(row).toContain("HYPERLINK");
    expect(row).not.toMatch(/,=HYPERLINK/);
  });
});

describe("CEF", () => {
  it("escapes pipe and backslash in headers, strips newlines", () => {
    expect(cefHeader("a|b\\c\nd")).toBe("a\\|b\\\\c d");
  });
  it("escapes equals, backslash and CR/LF in extension values", () => {
    expect(cefValue("k=v\\x\r\ny")).toBe("k\\=v\\\\x\\r\\ny");
  });
  it("one event = one line, hostile values cannot add extension keys", () => {
    const line = toCefLine({ ...base, correlation_id: "x act=forged\nCEF:0|fake" } as ExternalAuditEvent, "1.0|evil");
    expect(line.trimEnd().split("\n")).toHaveLength(1);
    expect(line).toContain("cs5=x act\\=forged\\nCEF:0|fake");
    expect(line.startsWith("CEF:0|ReadyPackets|Portal|1.0\\|evil|")).toBe(true);
    expect(line.match(/ act=/g)).toHaveLength(1);
  });
});

describe("JSONL", () => {
  it("escapes U+2028/U+2029 and control chars so one record is one line", () => {
    const line = toJsonLine({ ...base, correlation_id: "a\u2028b\u2029c\nd" } as ExternalAuditEvent);
    expect(line.endsWith("\n")).toBe(true);
    expect(line.slice(0, -1)).not.toMatch(/[\n\r\u2028\u2029]/);
    expect((JSON.parse(line) as { correlation_id: string }).correlation_id).toBe("a\u2028b\u2029c\nd");
  });
});

describe("external projection allowlist", () => {
  it("forwards flags and fixed-vocabulary keys, withholds identifiers and references (counted), keeps them locally", async () => {
    const { projectForExternal } = await import("./envelope.js");
    const { exportRecord } = await import("./formats.js");
    const env = {
      ...base, actor_user_id: 7, resource_public_id: "01JD0000000000000000000009", session_ref: "s".repeat(32), source_address_ref: null,
      durability: "durable", dropped_attributes: 1,
      attributes: { from_status: "open", to_status: "closed", password_updated: true, previous_reference: "RP-1001", owner_public_id: "01JD0000000000000000000002", total_minor: 1200 },
    } as unknown as Parameters<typeof projectForExternal>[0];
    const ext = projectForExternal(env);
    expect(ext.attributes).toEqual({ from_status: "open", to_status: "closed", password_updated: true });
    expect(ext.dropped_attributes).toBe(4);
    expect(JSON.stringify(ext)).not.toContain("RP-1001");
    const local = exportRecord(env, "local");
    expect(local.attributes).toMatchObject({ previous_reference: "RP-1001", total_minor: 1200 });
    expect(local.dropped_attributes).toBe(1);
  });

  it("enforces closed vocabularies for route and library_kind (SX1): forwards storage.order_folder.link_issued enums and drops api.request.* route templates and out-of-vocabulary values", async () => {
    const { projectForExternal } = await import("./envelope.js");
    const { exportRecord } = await import("./formats.js");
    const makeEnv = (event_name: string, attributes: Record<string, unknown>) =>
      ({
        ...base,
        event_name,
        actor_user_id: 7,
        resource_public_id: "01JD0000000000000000000009",
        session_ref: "s".repeat(32),
        source_address_ref: null,
        durability: "durable",
        dropped_attributes: 0,
        attributes,
      }) as unknown as Parameters<typeof projectForExternal>[0];

    // storage.order_folder.link_issued forwards all closed-vocabulary route & library_kind combinations
    for (const route of ["order_files", "phase_files", "order_folders"]) {
      for (const library_kind of ["sharepoint", "onedrive"]) {
        const ext = projectForExternal(makeEnv("storage.order_folder.link_issued", { route, library_kind }));
        expect(ext.attributes).toEqual({ route, library_kind });
        expect(ext.dropped_attributes).toBe(0);
      }
    }

    // api.request.* events emitting routeTemplate must NOT forward route externally (same as main 8b922a92)
    for (const [eventName, routeTemplate] of [
      ["api.request.write", "/api/v1/orders/:publicId"],
      ["api.request.replayed", "/api/v1/orders/:publicId/files"],
      ["api.request.read", "orders.list"],
    ] as const) {
      const ext = exportRecord(
        makeEnv(eventName, { route: routeTemplate, method: "POST", status: 201, replay: false }),
        "external",
      );
      expect(ext.attributes).not.toHaveProperty("route");
      expect(ext.attributes).toEqual({ method: "POST", status: 201, replay: false });
      expect(ext.dropped_attributes).toBe(1);
    }

    // Out-of-vocabulary route and library_kind values are dropped even on storage.order_folder.link_issued
    const oov = projectForExternal(
      makeEnv("storage.order_folder.link_issued", {
        route: "custom_route",
        library_kind: "s3",
      }),
    );
    expect(oov.attributes).toEqual({});
    expect(oov.dropped_attributes).toBe(2);
  });

  it("enforces closed vocabularies and numeric keys for Increment 20 job events without rejecting other job_type values", async () => {
    const { exportRecord } = await import("./formats.js");
    const makeJobEnv = (
      eventName: string,
      outcome: string,
      reasonCode: string,
      attributes: Record<string, string | number | boolean | null>,
    ) =>
      ({
        ...base,
        category: "job",
        event_name: eventName,
        action: "transition",
        outcome,
        reason_code: reasonCode,
        actor_role: "system",
        actor_user_id: null,
        resource_type: "job",
        resource_public_id: "01JD0000000000000000000010",
        session_ref: null,
        source_address_ref: null,
        durability: "durable",
        attributes,
        dropped_attributes: 0,
      }) as unknown as AuditEnvelope;

    const supersededExt = exportRecord(
      makeJobEnv("job.interrupted.superseded", "failed", "JOB_INTERRUPTED_SUPERSEDED", {
        job_type: "audit.chain.seal",
        schedule_key: "audit.chain.seal",
        original_reason: "JOB_WORKER_STOPPED",
        slot_epoch_s: 1765440000,
        attempt: 1,
        schedule_slot: "2026-12-11T08:00:00.000Z",
      }),
      "external",
    );
    expect(supersededExt.attributes).toEqual({
      job_type: "audit.chain.seal",
      schedule_key: "audit.chain.seal",
      original_reason: "JOB_WORKER_STOPPED",
      slot_epoch_s: 1765440000,
      attempt: 1,
    });
    expect(supersededExt.dropped_attributes).toBe(1); // schedule_slot stays local

    const ongoingExt = exportRecord(
      makeJobEnv("job.interrupted.superseded.ongoing", "failed", "JOB_INTERRUPTED_SUPERSEDED", {
        job_type: "backup.remote_copy.sweep",
        schedule_key: "backup.scheduled.remote_sweep",
        original_reason: "JOB_HANDLER_INTERRUPTED",
        slot_epoch_s: 1765443600,
        attempt: 1,
        superseded_count: 4,
      }),
      "external",
    );
    expect(ongoingExt.attributes).toEqual({
      job_type: "backup.remote_copy.sweep",
      schedule_key: "backup.scheduled.remote_sweep",
      original_reason: "JOB_HANDLER_INTERRUPTED",
      slot_epoch_s: 1765443600,
      attempt: 1,
      superseded_count: 4,
    });

    const attentionExt = exportRecord(
      makeJobEnv("job.schedule.not_completing", "failed", "JOB_SCHEDULE_NOT_COMPLETING", {
        job_type: "audit.checkpoint.create",
        schedule_key: "audit.checkpoint.hourly",
        slot_epoch_s: 1765447200,
        streak_length: 3,
      }),
      "external",
    );
    expect(attentionExt.attributes).toEqual({
      job_type: "audit.checkpoint.create",
      schedule_key: "audit.checkpoint.hourly",
      slot_epoch_s: 1765447200,
      streak_length: 3,
    });

    // Non-allow-listed job_type (e.g. backup.create via jobAudit) and OOV values are withheld without rejecting the event
    const gatedExt = exportRecord(
      makeJobEnv("job.unknown", "unknown", "JOB_WORKER_STOPPED", {
        job_type: "backup.create",
        schedule_key: "backup.scheduled.daily",
        original_reason: "CHAIN_KEY_MISMATCH",
        schedule_slot: "2026-12-11T08:00:00.000Z",
        attempt: 1,
      }),
      "external",
    );
    expect(gatedExt.event_name).toBe("job.unknown");
    expect(gatedExt.attributes).toEqual({ attempt: 1 });
    expect(gatedExt.attributes).not.toHaveProperty("job_type");
    expect(gatedExt.attributes).not.toHaveProperty("schedule_key");
    expect(gatedExt.attributes).not.toHaveProperty("original_reason");
    expect(gatedExt.dropped_attributes).toBe(4);
  });
});

describe("audit envelope safeCounts filtering", () => {
  it("preserves legitimate increment 17 and existing count keys while dropping secret keys and non-numeric values", async () => {
    const { buildEnvelope } = await import("./envelope.js");
    const cryptoStub = {
      pseudonym: () => "a".repeat(32),
      encrypt: (v: string) => v,
      decrypt: (v: string) => v,
      blindIndex: () => "b".repeat(32),
      hashToken: () => "c".repeat(64),
    } as unknown as Parameters<typeof buildEnvelope>[1]["crypto"];
    const ctx = {
      eventId: "01JD0000000000000000000099",
      observedAt: new Date("2026-12-09T15:00:00.000Z"),
      durability: "durable" as const,
      crypto: cryptoStub,
      request: undefined,
      config: { serviceName: "readypackets-test", installationId: "inst-test", releaseRef: "test", deploymentProfile: "development" },
    };

    const legitimateKeys = [
      "sessions_revoked",
      "entra_sessions_revoked",
      "revoked_count",
      "codes_retired",
      "events",
      "orders",
      "results",
      "attached",
      "requested",
      "dropped",
      "checked",
      "pruned",
      "sealed",
      "rows",
      "bytes",
      "cascaded_orders",
    ];
    for (const key of legitimateKeys) {
      const env = buildEnvelope(
        { category: "security", eventName: "auth.session.revoked_all", action: "revoke", outcome: "completed", safeCounts: { [key]: 2 } },
        ctx,
      );
      expect(env.safe_counts).toEqual({ [key]: 2 });
      expect(env.dropped_attributes).toBe(0);
    }

    const forbidden = buildEnvelope(
      {
        category: "security",
        eventName: "auth.email_code.denied",
        action: "verify",
        outcome: "denied",
        safeCounts: {
          sessions_revoked: 1,
          session_token: 1,
          email_code: 1,
          otp_code: 482910,
          code: 482910,
          secret: 5,
          password: "not-a-number" as unknown as number,
          attempts: "3" as unknown as number,
          negative: -1,
        },
      },
      ctx,
    );
    expect(forbidden.safe_counts).toEqual({ sessions_revoked: 1 });
    expect(forbidden.dropped_attributes).toBe(8);
  });

  it("Increment 21: projects order format, phase completion/acceptance, workflow restore, file version, bulk policy, and accepted copy view keys with closed enums", async () => {
    const { buildEnvelope, projectForExternal } = await import("./envelope.js");
    const cryptoStub = {
      pseudonym: () => "a".repeat(32),
      encrypt: (v: string) => v,
      decrypt: (v: string) => v,
      blindIndex: () => "b".repeat(32),
      hashToken: () => "c".repeat(64),
    } as unknown as Parameters<typeof buildEnvelope>[1]["crypto"];
    const ctx = {
      eventId: "01JD0000000000000000000121",
      observedAt: new Date("2026-12-20T15:00:00.000Z"),
      durability: "durable" as const,
      crypto: cryptoStub,
      request: undefined,
      config: { serviceName: "readypackets-test", installationId: "inst-test", releaseRef: "test", deploymentProfile: "development" },
    };

    const allowed = buildEnvelope(
      {
        category: "business",
        eventName: "order.stage.submitted",
        action: "submit",
        outcome: "completed",
        attributes: {
          workflow_format: 2,
          completes_on: "customer",
          acceptance: "team",
          restored_from_version_number: 3,
          existing_workflow: true,
          from_version: 1,
          to_version: 2,
          viewer_role: "staff",
          copy_sequence: 2,
          stamp_accepted_copy: true,
        },
        safeCounts: { documents: 5 },
      },
      ctx,
    );
    expect(allowed.dropped_attributes).toBe(0);
    const projected = projectForExternal(allowed);
    expect(projected.attributes).toEqual({
      workflow_format: 2,
      completes_on: "customer",
      acceptance: "team",
      restored_from_version_number: 3,
      existing_workflow: true,
      from_version: 1,
      to_version: 2,
      viewer_role: "staff",
      copy_sequence: 2,
      stamp_accepted_copy: true,
    });
    expect(projected.safe_counts).toEqual({ documents: 5 });
    expect(projected.dropped_attributes).toBe(0);

    // Out-of-vocabulary closed enum values are withheld by projectForExternal
    const oov = buildEnvelope(
      {
        category: "business",
        eventName: "policy.accepted_copy.viewed",
        action: "view",
        outcome: "completed",
        attributes: {
          completes_on: "other",
          acceptance: "freeform",
          viewer_role: "admin",
        },
      },
      ctx,
    );
    const oovProjected = projectForExternal(oov);
    expect(oovProjected.attributes).toEqual({});
    expect(oovProjected.dropped_attributes).toBe(3);
  });

  it("L-A2: preserves 64-hex SHA-256 digest on workflow transfer audit events in local, external, and SIEM projections while rejecting non-hex values", async () => {
    const { buildEnvelope, projectForExternal, sanitiseAttribute } = await import("./envelope.js");
    const { projectAuditEnvelopeForSiem } = await import("../siem/projection.js");
    const cryptoStub = { pseudonym: () => "a".repeat(32) };
    const ctx = {
      eventId: "01JD0000000000000000000122",
      observedAt: new Date("2026-12-23T17:00:00.000Z"),
      durability: "durable" as const,
      crypto: cryptoStub,
      request: undefined,
      config: { serviceName: "readypackets-test", installationId: "inst-test", releaseRef: "test", deploymentProfile: "development" },
    };
    const validDigest = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";

    for (const [eventName, action, extraAttrs] of [
      ["workflow.exported", "export", {}],
      ["workflow.import_previewed", "preview", { digest_matches: true }],
      ["workflow.imported", "import", {}],
    ] as const) {
      const env = buildEnvelope(
        {
          category: "business",
          eventName,
          action,
          outcome: "completed",
          attributes: { digest: validDigest, ...extraAttrs },
        },
        ctx,
      );
      expect(env.dropped_attributes).toBe(0);
      expect(env.attributes.digest).toBe(validDigest);

      const ext = projectForExternal(env);
      expect(ext.dropped_attributes).toBe(0);
      expect(ext.attributes.digest).toBe(validDigest);

      const siem = projectAuditEnvelopeForSiem(env, projectForExternal as never);
      expect(siem.dropped_attributes).toBe(0);
      expect(siem.attributes.digest).toBe(validDigest);
    }

    for (const bad of [
      "9F86D081884C7D659A2FEAA0C55AD015A3BF4F1B2B0B822CD15D6C15B0F00A08", // uppercase
      "abc123", // too short
      "a".repeat(63),
      "a".repeat(65),
      "prefix_1234567890abcdef1234567890abcdef",
      "not-a-digest",
      12345,
      true,
    ]) {
      expect(sanitiseAttribute("digest", bad)).toBeUndefined();
    }

    // Tampered non-64-hex digest on an already-constructed envelope is still withheld on external & SIEM projection.
    const tampered = {
      ...buildEnvelope(
        { category: "business", eventName: "workflow.exported", action: "export", outcome: "completed", attributes: { digest: validDigest } },
        ctx,
      ),
      attributes: { digest: "not-a-sha256-hex" },
    };
    const tamperedExt = projectForExternal(tampered);
    expect(tamperedExt.attributes.digest).toBeUndefined();
    expect(tamperedExt.dropped_attributes).toBe(1);

    const tamperedSiem = projectAuditEnvelopeForSiem(tampered, projectForExternal as never);
    expect(tamperedSiem.attributes.digest).toBeUndefined();
    expect(tamperedSiem.dropped_attributes).toBe(1);
  });

  it("N-25ce: projectForExternal and formats export enforce strict types on part_index, part_total, and inventory_sha256", async () => {
    const { buildEnvelope, projectForExternal } = await import("./envelope.js");
    const { exportRecord, toJsonLine } = await import("./formats.js");
    const cryptoStub = { pseudonym: () => "a".repeat(32) };
    const ctx = {
      eventId: "01JD0000000000000000000251",
      observedAt: new Date("2026-12-24T19:00:00.000Z"),
      durability: "durable" as const,
      crypto: cryptoStub,
      request: undefined,
      config: { serviceName: "readypackets-test", installationId: "inst-test", releaseRef: "test", deploymentProfile: "development" },
    };
    const validDigest = "b".repeat(64);
    const validEnv = buildEnvelope(
      {
        category: "admin",
        eventName: "platform.factory_reset.previewed",
        action: "read",
        outcome: "completed",
        attributes: { part_index: 1, part_total: 2, inventory_sha256: validDigest },
      },
      ctx,
    );
    const validExt = projectForExternal(validEnv);
    expect(validExt.attributes).toEqual({ part_index: 1, part_total: 2, inventory_sha256: validDigest });
    expect(validExt.dropped_attributes).toBe(0);
    const validExported = JSON.parse(toJsonLine(exportRecord(validEnv, "external")).trim()) as { attributes: Record<string, unknown>; dropped_attributes: number };
    expect(validExported.attributes).toEqual({ part_index: 1, part_total: 2, inventory_sha256: validDigest });
    expect(validExported.dropped_attributes).toBe(0);

    // Invalid types/formats for all three keys are dropped by projectForExternal and omitted from exported JSONL.
    const badCases: Array<Record<string, unknown>> = [
      { part_index: "1", part_total: "2", inventory_sha256: "B".repeat(64) },
      { part_index: -1, part_total: 1.5, inventory_sha256: "not-a-hex-digest" },
      { part_index: Number.MAX_SAFE_INTEGER + 1, part_total: -2, inventory_sha256: "b".repeat(63) },
      { part_index: true, part_total: null, inventory_sha256: 12345 },
    ];
    for (const badAttrs of badCases) {
      const tampered = { ...validEnv, attributes: badAttrs as typeof validEnv.attributes };
      const ext = projectForExternal(tampered);
      expect(ext.attributes).toEqual({});
      expect(ext.dropped_attributes).toBe(3);
      const exported = JSON.parse(toJsonLine(exportRecord(tampered, "external")).trim()) as { attributes: Record<string, unknown>; dropped_attributes: number };
      expect(exported.attributes).toEqual({});
      expect(exported.dropped_attributes).toBe(3);
    }
  });
});
