/**
 * Exhaustive row-by-row unit tests for P101 & P201 production webhook payload construction,
 * validation, conflict resolution, and staff preview masking.
 *
 * Cross-checked row by row against:
 *  - `docs/source-specs/increment-02/P101_PRODUCTION_WEBHOOK_LOGIC_CORRECTED.txt` (§2, §3A, §3B, §4, §5, §6, §7)
 *  - `docs/source-specs/increment-02/WEBHOOK_TRIGGER_REFERENCE_P101_P201.txt` (Phase I & Phase II examples,
 *    escaped JSON string rule, P201 exact identity parity rule, `order_scope_mode` conflict rule)
 */
import { describe, expect, it } from "vitest";
import {
  buildLaterPhaseFromDeliveredP101,
  buildP101Payload,
  buildP201FromDeliveredP101,
  maskCustomerIdForRole,
  maskLaterPhasePayloadForRole,
  maskP101PayloadForRole,
  maskSecretWebhookUrl,
  validateLaterPhasePayload,
  validateP101,
  validateP201,
} from "./payload.js";

const FIXED_ORDER_DATE = new Date("2026-12-29T22:23:05.000Z");

describe("production webhook payloads — row-by-row verification against P101_CORRECTED & TRIGGER_REFERENCE", () => {
  it("matches Corrected Doc §3A verbatim: Single Packet 1 Premium -> packet='1', tier='Premium', exact 1-entry manifest", () => {
    const built = buildP101Payload({
      customerRef: "RP-CUST-000008",
      orderReference: "RP-C000008-2608-5E4A2D",
      orderDate: FIXED_ORDER_DATE,
      projectName: "Zeus Launch Packet",
      canonVersion: "ReadyPackets_Production_v2.0",
      runMode: "production",
      clientName: "John Wick",
      clientEmail: "test2@readypackets.com",
      releaseStatus: "",
      packets: [{ packetNumber: 1, tier: "Premium" }],
      otherItemCount: 0,
    });

    expect(built).toEqual({
      ok: true,
      errors: [],
      payload: {
        customer_id: "RP-CUST-000008",
        order_id: "RP-C000008-2608-5E4A2D",
        packet: "1",
        tier: "Premium",
        canon_version: "ReadyPackets_Production_v2.0",
        run_mode: "production",
        client_name: "John Wick",
        client_email: "test2@readypackets.com",
        release_status: "",
        bundle_scope_manifest: "{\"packet_1\":\"Premium\"}",
        order_date: "2026-12-29T22:23:05.000Z",
        project_name: "Zeus Launch Packet",
      },
    });
    expect("order_scope_mode" in (built.payload ?? {})).toBe(false);
  });

  it("matches Corrected Doc §3B verbatim: Packet 1 Premium + Packet 2 Basic -> packet='7', tier='Mixed', ascending manifest", () => {
    // Pass packets out of order (2 then 1) to prove deterministic ascending key serialization
    const built = buildP101Payload({
      customerRef: "RP-CUST-000008",
      orderReference: "RP-C000008-2608-5E4A2D",
      orderDate: FIXED_ORDER_DATE,
      projectName: "Zeus Bundle Packet",
      canonVersion: "ReadyPackets_Production_v2.0",
      runMode: "production",
      clientName: "John Wick",
      clientEmail: "test2@readypackets.com",
      releaseStatus: "",
      packets: [
        { packetNumber: 2, tier: "Basic" },
        { packetNumber: 1, tier: "Premium" },
      ],
      otherItemCount: 0,
    });

    expect(built).toEqual({
      ok: true,
      errors: [],
      payload: {
        customer_id: "RP-CUST-000008",
        order_id: "RP-C000008-2608-5E4A2D",
        packet: "7",
        tier: "Mixed",
        canon_version: "ReadyPackets_Production_v2.0",
        run_mode: "production",
        client_name: "John Wick",
        client_email: "test2@readypackets.com",
        release_status: "",
        bundle_scope_manifest: "{\"packet_1\":\"Premium\",\"packet_2\":\"Basic\"}",
        order_date: "2026-12-29T22:23:05.000Z",
        project_name: "Zeus Bundle Packet",
      },
    });
  });

  it("matches Trigger Reference Doc dev-phasei-v11-test-028 WITH corrected rule (`order_scope_mode` stripped/rejected)", () => {
    // Building from Trigger Reference example (`dev-001`, `dev-phasei-v11-test-028`, P1 Standard + P2 Basic)
    const built = buildP101Payload({
      customerRef: "dev-001",
      orderReference: "dev-phasei-v11-test-028",
      orderDate: FIXED_ORDER_DATE,
      projectName: "Dev Phase I Run",
      canonVersion: "ReadyPackets_Production_v2.0",
      runMode: "production",
      clientName: "ReadyPackets Dev Test",
      clientEmail: "dev@test.local",
      releaseStatus: "test_v2_p1_standard_p2_basic_zero_start_after_p104_p105_patch",
      packets: [
        { packetNumber: 1, tier: "Standard" },
        { packetNumber: 2, tier: "Basic" },
      ],
      otherItemCount: 0,
    });

    expect(built).toEqual({
      ok: true,
      errors: [],
      payload: {
        customer_id: "dev-001",
        order_id: "dev-phasei-v11-test-028",
        packet: "7",
        tier: "Mixed",
        canon_version: "ReadyPackets_Production_v2.0",
        run_mode: "production",
        client_name: "ReadyPackets Dev Test",
        client_email: "dev@test.local",
        release_status: "test_v2_p1_standard_p2_basic_zero_start_after_p104_p105_patch",
        bundle_scope_manifest: "{\"packet_1\":\"Standard\",\"packet_2\":\"Basic\"}",
        order_date: "2026-12-29T22:23:05.000Z",
        project_name: "Dev Phase I Run",
      },
    });

    // And pasting the legacy Trigger Reference JSON WITH `order_scope_mode: "multi_packet_partial"` MUST be rejected!
    const withLegacyScopeMode = validateP101({
      ...built.payload,
      order_scope_mode: "multi_packet_partial",
    });
    expect(withLegacyScopeMode.ok).toBe(false);
    expect(withLegacyScopeMode.errors.map((e) => e.code)).toContain("P101_ORDER_SCOPE_MODE_FORBIDDEN");
  });

  it("supports all single packets 1–6 across Basic/Standard/Premium and full 6-packet master bundle as 7/Mixed", () => {
    for (const packetNumber of [1, 2, 3, 4, 5, 6] as const) {
      for (const tier of ["Basic", "Standard", "Premium"] as const) {
        const single = buildP101Payload({
          customerRef: "RP-CUST-000001",
          orderReference: `RP-ORD-${packetNumber}-${tier}`,
          orderDate: FIXED_ORDER_DATE,
          projectName: `Packet ${packetNumber}`,
          canonVersion: "ReadyPackets_Production_v2.0",
          runMode: "production",
          clientName: "Ada Lovelace",
          clientEmail: "ada@example.com",
          packets: [{ packetNumber, tier }],
          otherItemCount: 0,
        });
        expect(single.ok).toBe(true);
        expect(single.payload?.packet).toBe(String(packetNumber));
        expect(single.payload?.tier).toBe(tier);
        expect(single.payload?.bundle_scope_manifest).toBe(JSON.stringify({ [`packet_${packetNumber}`]: tier }));
      }
    }

    // All 6 packets selected (even when every packet shares the same tier "Premium") -> still multi-packet => "7" / "Mixed"
    const allSix = buildP101Payload({
      customerRef: "RP-CUST-000008",
      orderReference: "RP-ORD-ALL6",
      orderDate: FIXED_ORDER_DATE,
      projectName: "All Six Packets",
      canonVersion: "ReadyPackets_Production_v2.0",
      runMode: "production",
      clientName: "John Wick",
      clientEmail: "test2@readypackets.com",
      packets: [6, 4, 2, 5, 3, 1].map((packetNumber) => ({ packetNumber, tier: "Premium" as const })),
      otherItemCount: 0,
    });
    expect(allSix.ok).toBe(true);
    expect(allSix.payload?.packet).toBe("7");
    expect(allSix.payload?.tier).toBe("Mixed");
    expect(allSix.payload?.bundle_scope_manifest).toBe(
      "{\"packet_1\":\"Premium\",\"packet_2\":\"Premium\",\"packet_3\":\"Premium\",\"packet_4\":\"Premium\",\"packet_5\":\"Premium\",\"packet_6\":\"Premium\"}",
    );
  });

  it("blocks every invalid combination from Corrected Doc §4 and Trigger Reference formatting rules", () => {
    const validBase = {
      customer_id: "RP-CUST-000008",
      order_id: "RP-C000008-2608-5E4A2D",
      packet: "1",
      tier: "Premium",
      canon_version: "ReadyPackets_Production_v2.0",
      run_mode: "production",
      client_name: "John Wick",
      client_email: "test2@readypackets.com",
      release_status: "",
      bundle_scope_manifest: "{\"packet_1\":\"Premium\"}",
      order_date: "2026-12-29T22:23:05.000Z",
      project_name: "Zeus Launch Packet",
    };

    const invalidMatrix: Array<{ name: string; candidate: unknown; expectedCode: string }> = [
      {
        name: "§4 Row 1: packet=7, tier=Mixed with single-entry manifest {\"packet_1\":\"Premium\"}",
        candidate: { ...validBase, packet: "7", tier: "Mixed", bundle_scope_manifest: "{\"packet_1\":\"Premium\"}" },
        expectedCode: "P101_PACKET_7_SINGLE_MANIFEST_CONTRADICTION",
      },
      {
        name: "§4 Row 2: packet=1, tier=Premium with mismatched manifest {\"packet_2\":\"Basic\"}",
        candidate: { ...validBase, packet: "1", tier: "Premium", bundle_scope_manifest: "{\"packet_2\":\"Basic\"}" },
        expectedCode: "P101_SINGLE_PACKET_MANIFEST_MISMATCH",
      },
      {
        name: "Single packet with mismatched manifest tier {\"packet_1\":\"Basic\"}",
        candidate: { ...validBase, packet: "1", tier: "Premium", bundle_scope_manifest: "{\"packet_1\":\"Basic\"}" },
        expectedCode: "P101_SINGLE_PACKET_MANIFEST_MISMATCH",
      },
      {
        name: "Single packet paired with multi-entry manifest",
        candidate: {
          ...validBase,
          packet: "1",
          tier: "Premium",
          bundle_scope_manifest: "{\"packet_1\":\"Premium\",\"packet_2\":\"Basic\"}",
        },
        expectedCode: "P101_SINGLE_PACKET_MANIFEST_MISMATCH",
      },
      {
        name: "§4 Row 3: packet=7 paired with normal tier Premium (7 without Mixed)",
        candidate: {
          ...validBase,
          packet: "7",
          tier: "Premium",
          bundle_scope_manifest: "{\"packet_1\":\"Premium\",\"packet_2\":\"Premium\"}",
        },
        expectedCode: "P101_PACKET_7_REQUIRES_MIXED",
      },
      {
        name: "§4 Row 4: packet=1 paired with Mixed tier (Mixed without 7)",
        candidate: { ...validBase, packet: "1", tier: "Mixed", bundle_scope_manifest: "{\"packet_1\":\"Premium\"}" },
        expectedCode: "P101_MIXED_REQUIRES_PACKET_7",
      },
      {
        name: "§4 Row 5a: missing / blank bundle_scope_manifest",
        candidate: { ...validBase, bundle_scope_manifest: "" },
        expectedCode: "P101_MANIFEST_MISSING",
      },
      {
        name: "§4 Row 5b: invalid JSON string in bundle_scope_manifest",
        candidate: { ...validBase, bundle_scope_manifest: "{packet_1:Premium}" },
        expectedCode: "P101_MANIFEST_INVALID_JSON",
      },
      {
        name: "Trigger Reference 'Wrong format to avoid': raw nested object instead of escaped JSON string",
        candidate: { ...validBase, bundle_scope_manifest: { packet_1: "Premium" } },
        expectedCode: "P101_BUNDLE_SCOPE_MANIFEST_NOT_STRING",
      },
      {
        name: "Trigger Reference numeric packet wrong format: packet as number 7 instead of string '7'",
        candidate: {
          ...validBase,
          packet: 7,
          tier: "Mixed",
          bundle_scope_manifest: "{\"packet_1\":\"Premium\",\"packet_2\":\"Basic\"}",
        },
        expectedCode: "P101_PACKET_NOT_STRING",
      },
      {
        name: "Empty manifest '{}'",
        candidate: { ...validBase, bundle_scope_manifest: "{}" },
        expectedCode: "P101_MANIFEST_EMPTY",
      },
      {
        name: "Manifest JSON decodes to array instead of object",
        candidate: { ...validBase, bundle_scope_manifest: "[\"packet_1\"]" },
        expectedCode: "P101_MANIFEST_NOT_OBJECT",
      },
      {
        name: "Unknown top-level tier 'Enterprise'",
        candidate: { ...validBase, tier: "Enterprise" },
        expectedCode: "P101_TIER_UNKNOWN",
      },
      {
        name: "Unknown manifest tier 'Mixed' inside manifest",
        candidate: {
          ...validBase,
          packet: "7",
          tier: "Mixed",
          bundle_scope_manifest: "{\"packet_1\":\"Mixed\",\"packet_2\":\"Basic\"}",
        },
        expectedCode: "P101_MANIFEST_TIER_UNKNOWN",
      },
      {
        name: "Manifest packet number 0 outside 1–6",
        candidate: {
          ...validBase,
          packet: "7",
          tier: "Mixed",
          bundle_scope_manifest: "{\"packet_0\":\"Basic\",\"packet_1\":\"Premium\"}",
        },
        expectedCode: "P101_MANIFEST_KEY_INVALID",
      },
      {
        name: "Manifest packet number 7 outside 1–6",
        candidate: {
          ...validBase,
          packet: "7",
          tier: "Mixed",
          bundle_scope_manifest: "{\"packet_1\":\"Premium\",\"packet_7\":\"Basic\"}",
        },
        expectedCode: "P101_MANIFEST_PACKET_OUT_OF_RANGE",
      },
      {
        name: "Manifest packet number 8 (unlisted reserved packet) outside 1–6",
        candidate: {
          ...validBase,
          packet: "7",
          tier: "Mixed",
          bundle_scope_manifest: "{\"packet_1\":\"Premium\",\"packet_8\":\"Premium\"}",
        },
        expectedCode: "P101_MANIFEST_PACKET_OUT_OF_RANGE",
      },
      {
        name: "Non-ascending manifest keys packet_2 before packet_1",
        candidate: {
          ...validBase,
          packet: "7",
          tier: "Mixed",
          bundle_scope_manifest: "{\"packet_2\":\"Basic\",\"packet_1\":\"Premium\"}",
        },
        expectedCode: "P101_MANIFEST_KEYS_NOT_ASCENDING",
      },
      {
        name: "order_scope_mode injected inside bundle_scope_manifest",
        candidate: {
          ...validBase,
          bundle_scope_manifest: "{\"packet_1\":\"Premium\",\"order_scope_mode\":\"single\"}",
        },
        expectedCode: "P101_ORDER_SCOPE_MODE_FORBIDDEN",
      },
      {
        name: "Invalid run_mode with uppercase characters",
        candidate: { ...validBase, run_mode: "Production" },
        expectedCode: "P101_RUN_MODE_INVALID",
      },
      {
        name: "Invalid release_status with spaces/injection characters",
        candidate: { ...validBase, release_status: "bad release status!" },
        expectedCode: "P101_RELEASE_STATUS_INVALID",
      },
    ];

    for (const row of invalidMatrix) {
      const result = validateP101(row.candidate);
      expect(result.ok, row.name).toBe(false);
      expect(
        result.errors.map((e) => e.code),
        row.name,
      ).toContain(row.expectedCode);
    }
  });

  it("refuses orders with zero packets, non-packet items, missing customer_ref, Packet 8, or duplicate packets", () => {
    const baseInput = {
      customerRef: "RP-CUST-000008",
      orderReference: "RP-ORD-100",
      orderDate: FIXED_ORDER_DATE,
      projectName: "Zeus Launch Packet",
      canonVersion: "ReadyPackets_Production_v2.0",
      runMode: "production",
      clientName: "John Wick",
      clientEmail: "test2@readypackets.com",
    };

    const emptyOrder = buildP101Payload({ ...baseInput, packets: [], otherItemCount: 0 });
    expect(emptyOrder.ok).toBe(false);
    expect(emptyOrder.errors.map((e) => e.code)).toContain("ORDER_HAS_NO_PACKETS");

    const mixedWithNonPacket = buildP101Payload({
      ...baseInput,
      packets: [{ packetNumber: 1, tier: "Basic" }],
      otherItemCount: 1,
    });
    expect(mixedWithNonPacket.ok).toBe(false);
    expect(mixedWithNonPacket.errors.map((e) => e.code)).toContain("ORDER_HAS_NON_PACKET_ITEMS");

    const packet8Attempt = buildP101Payload({
      ...baseInput,
      packets: [{ packetNumber: 8, tier: "Premium" }],
      otherItemCount: 0,
    });
    expect(packet8Attempt.ok).toBe(false);
    expect(packet8Attempt.errors.map((e) => e.code)).toContain("ORDER_PACKET_OUT_OF_RANGE");

    const duplicatePacket = buildP101Payload({
      ...baseInput,
      packets: [
        { packetNumber: 2, tier: "Basic" },
        { packetNumber: 2, tier: "Premium" },
      ],
      otherItemCount: 0,
    });
    expect(duplicatePacket.ok).toBe(false);
    expect(duplicatePacket.errors.map((e) => e.code)).toContain("ORDER_DUPLICATE_PACKET");

    const missingRef = buildP101Payload({
      ...baseInput,
      customerRef: null,
      packets: [{ packetNumber: 1, tier: "Basic" }],
      otherItemCount: 0,
    });
    expect(missingRef.ok).toBe(false);
    expect(missingRef.errors.map((e) => e.code)).toContain("CUSTOMER_REF_MISSING");
  });

  it("constructs & validates P201 verbatim from delivered P101 and rejects stale/drifted 026 vs 028 order_id", () => {
    // Corrected Doc §5 & Trigger Reference Page 4
    const deliveredP101 = {
      customerId: "dev-001",
      orderId: "dev-phasei-v11-test-028",
      runMode: "production",
    };

    const built = buildP201FromDeliveredP101(deliveredP101, {
      orderDate: FIXED_ORDER_DATE,
      projectName: "Zeus Launch Packet",
    });
    expect(built).toEqual({
      ok: true,
      errors: [],
      payload: {
        customer_id: "dev-001",
        order_id: "dev-phasei-v11-test-028",
        run_mode: "production",
        order_date: FIXED_ORDER_DATE.toISOString(),
        project_name: "Zeus Launch Packet",
      },
    });

    // Trigger Reference failure prevention row: "Do not use an older order_id such as 026 when the Phase I run is 028."
    const driftedOrder = validateP201(
      {
        customer_id: "dev-001",
        order_id: "dev-phasei-v11-test-026",
        run_mode: "production",
        order_date: FIXED_ORDER_DATE.toISOString(),
        project_name: "Zeus Launch Packet",
      },
      deliveredP101,
    );
    expect(driftedOrder.ok).toBe(false);
    expect(driftedOrder.errors.map((e) => e.code)).toContain("P201_ORDER_ID_MISMATCH");

    const driftedCustomer = validateP201(
      {
        customer_id: "dev-002",
        order_id: "dev-phasei-v11-test-028",
        run_mode: "production",
        order_date: FIXED_ORDER_DATE.toISOString(),
        project_name: "Zeus Launch Packet",
      },
      deliveredP101,
    );
    expect(driftedCustomer.ok).toBe(false);
    expect(driftedCustomer.errors.map((e) => e.code)).toContain("P201_CUSTOMER_ID_MISMATCH");

    const extraScopeField = validateP201({
      customer_id: "dev-001",
      order_id: "dev-phasei-v11-test-028",
      run_mode: "production",
      order_date: FIXED_ORDER_DATE.toISOString(),
      project_name: "Zeus Launch Packet",
      order_scope_mode: "multi_packet_partial",
    });
    expect(extraScopeField.ok).toBe(false);
    expect(extraScopeField.errors.map((e) => e.code)).toContain("P201_ORDER_SCOPE_MODE_FORBIDDEN");
  });

  it("masks client_name/client_email for staff previews and masks secret webhook URLs to host + last 4 chars", () => {
    const built = buildP101Payload({
      customerRef: "RP-CUST-000008",
      orderReference: "RP-C000008-2608-5E4A2D",
      orderDate: FIXED_ORDER_DATE,
      projectName: "Zeus Launch Packet",
      canonVersion: "ReadyPackets_Production_v2.0",
      runMode: "production",
      clientName: "John Wick",
      clientEmail: "test2@readypackets.com",
      packets: [{ packetNumber: 1, tier: "Premium" }],
      otherItemCount: 0,
    });
    expect(built.ok).toBe(true);

    const staffView = maskP101PayloadForRole(built.payload!, "staff");
    expect(staffView.maskedForViewer).toBe(true);
    expect(staffView.payload.client_name).toBe("J*** W***");
    expect(staffView.payload.client_email).toBe("t***@readypackets.com");
    expect(staffView.payload.customer_id).toBe("RP-CUST-000008");

    const adminView = maskP101PayloadForRole(built.payload!, "admin");
    expect(adminView.maskedForViewer).toBe(false);
    expect(adminView.payload.client_name).toBe("John Wick");
    expect(adminView.payload.client_email).toBe("test2@readypackets.com");

    expect(maskSecretWebhookUrl("https://hooks.make.example/wh/super-secret-token-9f3k")).toEqual({
      host: "hooks.make.example",
      last4: "9f3k",
    });
  });

  it("constructs & validates optional P301 and P401 payloads identically to P201 while preserving P201 parity", () => {
    const deliveredP101 = {
      customerId: "RPCUS-9A8B7C6D5",
      orderId: "ORD-2026-0901",
      runMode: "production",
    };

    const p201 = buildP201FromDeliveredP101(deliveredP101, {
      orderDate: FIXED_ORDER_DATE,
      projectName: "Zeus Launch Packet",
    });
    const p301 = buildLaterPhaseFromDeliveredP101("P301", deliveredP101);
    const p401 = buildLaterPhaseFromDeliveredP101("P401", deliveredP101);
    expect(p301).toEqual({
      ok: true,
      errors: [],
      payload: {
        customer_id: "RPCUS-9A8B7C6D5",
        order_id: "ORD-2026-0901",
        run_mode: "production",
      },
    });
    expect(p401).toEqual(p301);
    expect(p201).toEqual({
      ok: true,
      errors: [],
      payload: {
        customer_id: "RPCUS-9A8B7C6D5",
        order_id: "ORD-2026-0901",
        run_mode: "production",
        order_date: FIXED_ORDER_DATE.toISOString(),
        project_name: "Zeus Launch Packet",
      },
    });

    const driftedP301 = validateLaterPhasePayload(
      "P301",
      { customer_id: "RPCUS-9A8B7C6D5", order_id: "ORD-2026-WRONG", run_mode: "production" },
      deliveredP101,
    );
    expect(driftedP301.ok).toBe(false);
    expect(driftedP301.errors.map((e) => e.code)).toContain("P301_ORDER_ID_MISMATCH");

    const driftedP401 = validateLaterPhasePayload(
      "P401",
      { customer_id: "RPCUS-OTHER", order_id: "ORD-2026-0901", run_mode: "staging" },
      deliveredP101,
    );
    expect(driftedP401.ok).toBe(false);
    expect(driftedP401.errors.map((e) => e.code)).toEqual(
      expect.arrayContaining(["P401_CUSTOMER_ID_MISMATCH", "P401_RUN_MODE_MISMATCH"]),
    );

    const extraKeyP401 = validateLaterPhasePayload("P401", {
      customer_id: "RPCUS-9A8B7C6D5",
      order_id: "ORD-2026-0901",
      run_mode: "production",
      order_scope_mode: "single",
    });
    expect(extraKeyP401.ok).toBe(false);
    expect(extraKeyP401.errors.map((e) => e.code)).toContain("P401_ORDER_SCOPE_MODE_FORBIDDEN");
  });

  it("accepts a maximum-length D1 composed name (80 + 1 + 80 = 161 UTF-16 code units) in P101 payload validator", () => {
    const maxFirstName = `${"A".repeat(78)}\u{1F31F}`; // 78 + 2 surrogate code units = 80 UTF-16 units
    const maxLastName = `${"B".repeat(78)}\u{1F680}`; // 78 + 2 surrogate code units = 80 UTF-16 units
    expect(maxFirstName.length).toBe(80);
    expect(maxLastName.length).toBe(80);

    const maxComposedName = `${maxFirstName} ${maxLastName}`;
    expect(maxComposedName.length).toBe(161);

    const built = buildP101Payload({
      customerRef: "RP-CUST-000008",
      orderReference: "RP-C000008-2608-MAXNAME",
      orderDate: FIXED_ORDER_DATE,
      projectName: "Zeus Max Name Packet",
      canonVersion: "ReadyPackets_Production_v2.0",
      runMode: "production",
      clientName: maxComposedName,
      clientEmail: "maxname@readypackets.com",
      releaseStatus: "",
      packets: [{ packetNumber: 1, tier: "Standard" }],
      otherItemCount: 0,
    });

    expect(built.ok).toBe(true);
    expect(built.errors).toEqual([]);
    expect(built.payload?.client_name).toBe(maxComposedName);
    expect(built.payload?.client_name.length).toBe(161);

    const revalidated = validateP101(built.payload);
    expect(revalidated.ok).toBe(true);
    expect(revalidated.payload?.client_name).toBe(maxComposedName);
  });

  it("masks the 7-character name segment of generated RPCUS-NAME7-RAND8 IDs in staff previews only (P101 and P201-P401) while leaving old-format and manual IDs unchanged", () => {
    const generatedBuilt = buildP101Payload({
      customerRef: "RPCUS-JOHSMIT-F8DU0JR2",
      orderReference: "ORD-2026-1601",
      orderDate: FIXED_ORDER_DATE,
      projectName: "Zeus Masked Preview",
      canonVersion: "ReadyPackets_Production_v2.0",
      runMode: "production",
      clientName: "John Smith",
      clientEmail: "john.smith@example.test",
      packets: [{ packetNumber: 1, tier: "Premium" }],
      otherItemCount: 0,
    });
    expect(generatedBuilt.ok).toBe(true);

    const staffP101 = maskP101PayloadForRole(generatedBuilt.payload!, "staff");
    expect(staffP101.maskedForViewer).toBe(true);
    expect(staffP101.payload.customer_id).toBe("RPCUS-•••••••-F8DU0JR2");
    expect(staffP101.payload.client_name).toBe("J*** S***");
    expect(staffP101.payload.client_email).toBe("j***@example.test");
    // Original wire payload object is never mutated in place
    expect(generatedBuilt.payload!.customer_id).toBe("RPCUS-JOHSMIT-F8DU0JR2");

    const adminP101 = maskP101PayloadForRole(generatedBuilt.payload!, "admin");
    expect(adminP101.maskedForViewer).toBe(false);
    expect(adminP101.payload.customer_id).toBe("RPCUS-JOHSMIT-F8DU0JR2");

    const deliveredIdentity = {
      customerId: "RPCUS-JOHSMIT-F8DU0JR2",
      orderId: "ORD-2026-1601",
      runMode: "production",
    };
    const p201 = buildP201FromDeliveredP101(deliveredIdentity, {
      orderDate: FIXED_ORDER_DATE,
      projectName: "Zeus Launch Packet",
    });
    const p301 = buildLaterPhaseFromDeliveredP101("P301", deliveredIdentity);
    const p401 = buildLaterPhaseFromDeliveredP101("P401", deliveredIdentity);
    expect(p201.ok && p301.ok && p401.ok).toBe(true);

    expect(maskLaterPhasePayloadForRole(p201.payload!, "staff").customer_id).toBe("RPCUS-•••••••-F8DU0JR2");
    expect(maskLaterPhasePayloadForRole(p301.payload!, "staff").customer_id).toBe("RPCUS-•••••••-F8DU0JR2");
    expect(maskLaterPhasePayloadForRole(p401.payload!, "staff").customer_id).toBe("RPCUS-•••••••-F8DU0JR2");
    expect(maskLaterPhasePayloadForRole(p201.payload!, "admin").customer_id).toBe("RPCUS-JOHSMIT-F8DU0JR2");
    expect(p201.payload!.customer_id).toBe("RPCUS-JOHSMIT-F8DU0JR2");

    for (const nonStandardId of ["RPCUS-9A8B7C6D5", "RP-7H9K2M4", "RP-CUST-000008", "ACME-42"]) {
      expect(maskCustomerIdForRole(nonStandardId, "staff")).toBe(nonStandardId);
      expect(maskCustomerIdForRole(nonStandardId, "admin")).toBe(nonStandardId);
      const later = buildP201FromDeliveredP101(
        {
          customerId: nonStandardId,
          orderId: "ORD-2026-1602",
          runMode: "production",
        },
        {
          orderDate: FIXED_ORDER_DATE,
          projectName: "",
        },
      );
      expect(later.ok).toBe(true);
      expect(maskLaterPhasePayloadForRole(later.payload!, "staff").customer_id).toBe(nonStandardId);
    }
  });

  it("Increment 28.8: appends order_date and project_name in exact key order to both P101 and P201, handles empty/trimmed/160-char project_name, rejects invalid order_date, keeps P101/P201 parity, and supports legacy pre-28.8 stored bodies only when opted in", () => {
    const fixedDate = new Date("2026-12-29T22:23:05.000Z");
    const built = buildP101Payload({
      customerRef: "RPCUS-ZEUGREE-A1B2C3D4",
      orderReference: "ORD-2026-2880",
      orderDate: fixedDate,
      projectName: "  Zeus Greene Launch  ",
      canonVersion: "ReadyPackets_Production_v2.0",
      runMode: "production",
      clientName: "Zeus Greene",
      clientEmail: "zeus@example.test",
      releaseStatus: "",
      packets: [{ packetNumber: 1, tier: "Standard" }],
      otherItemCount: 0,
    });
    expect(built.ok).toBe(true);
    expect(Object.keys(built.payload!)).toEqual([
      "customer_id",
      "order_id",
      "packet",
      "tier",
      "canon_version",
      "run_mode",
      "client_name",
      "client_email",
      "release_status",
      "bundle_scope_manifest",
      "order_date",
      "project_name",
    ]);
    expect(built.payload?.order_date).toBe("2026-12-29T22:23:05.000Z");
    expect(built.payload?.project_name).toBe("Zeus Greene Launch");

    // Empty / whitespace / null projectName -> "" on both P101 and P201
    for (const emptyName of ["", "   ", null, undefined]) {
      const emptyBuilt = buildP101Payload({
        customerRef: "RPCUS-ZEUGREE-A1B2C3D4",
        orderReference: "ORD-2026-2881",
        orderDate: fixedDate,
        projectName: emptyName,
        canonVersion: "ReadyPackets_Production_v2.0",
        runMode: "production",
        clientName: "Zeus Greene",
        clientEmail: "zeus@example.test",
        packets: [{ packetNumber: 1, tier: "Basic" }],
        otherItemCount: 0,
      });
      expect(emptyBuilt.ok).toBe(true);
      expect(emptyBuilt.payload?.project_name).toBe("");

      const emptyP201 = buildP201FromDeliveredP101(
        {
          customerId: "RPCUS-ZEUGREE-A1B2C3D4",
          orderId: "ORD-2026-2881",
          runMode: "production",
        },
        {
          orderDate: fixedDate,
          projectName: emptyName,
        },
      );
      expect(emptyP201.ok).toBe(true);
      expect(emptyP201.payload?.project_name).toBe("");
    }

    // Full 160-char project_name preserved with no truncation on both P101 and P201
    const maxProjectName = "Z".repeat(160);
    const maxBuilt = buildP101Payload({
      customerRef: "RPCUS-ZEUGREE-A1B2C3D4",
      orderReference: "ORD-2026-2882",
      orderDate: fixedDate,
      projectName: maxProjectName,
      canonVersion: "ReadyPackets_Production_v2.0",
      runMode: "production",
      clientName: "Zeus Greene",
      clientEmail: "zeus@example.test",
      packets: [{ packetNumber: 2, tier: "Premium" }],
      otherItemCount: 0,
    });
    expect(maxBuilt.ok).toBe(true);
    expect(maxBuilt.payload?.project_name).toBe(maxProjectName);
    expect(maxBuilt.payload?.project_name.length).toBe(160);

    const maxP201 = buildP201FromDeliveredP101(
      {
        customerId: "RPCUS-ZEUGREE-A1B2C3D4",
        orderId: "ORD-2026-2882",
        runMode: "production",
      },
      {
        orderDate: fixedDate,
        projectName: maxProjectName,
      },
    );
    expect(maxP201.ok).toBe(true);
    expect(maxP201.payload?.project_name).toBe(maxProjectName);
    expect(maxP201.payload?.project_name.length).toBe(160);

    // P201 body keeps every previous key byte-identical in order and appends order_date, project_name last;
    // P101 and P201 for the same order carry identical order_date and each carries the project_name current when queued.
    const p201 = buildP201FromDeliveredP101(
      {
        customerId: "RPCUS-ZEUGREE-A1B2C3D4",
        orderId: "ORD-2026-2880",
        runMode: "production",
      },
      {
        orderDate: fixedDate,
        projectName: "  Zeus Greene Launch  ",
      },
    );
    expect(p201.ok).toBe(true);
    expect(Object.keys(p201.payload!)).toEqual([
      "customer_id",
      "order_id",
      "run_mode",
      "order_date",
      "project_name",
    ]);
    expect(JSON.stringify(p201.payload!)).toBe(
      '{"customer_id":"RPCUS-ZEUGREE-A1B2C3D4","order_id":"ORD-2026-2880","run_mode":"production","order_date":"2026-12-29T22:23:05.000Z","project_name":"Zeus Greene Launch"}',
    );
    expect(p201.payload!.order_date).toBe(built.payload!.order_date);
    expect(p201.payload!.project_name).toBe(built.payload!.project_name);

    // Invalid order_date rejected on both P101 and P201
    for (const badDate of [
      "2026-12-29",
      "2026-12-29T22:23:05Z",
      "2026-12-29T17:23:05.000-05:00",
      "2026-02-31T00:00:00.000Z",
      "not-a-date",
    ]) {
      const badP101 = validateP101({ ...built.payload!, order_date: badDate });
      expect(badP101.ok).toBe(false);
      expect(badP101.errors.map((e) => e.code)).toContain("P101_ORDER_DATE_INVALID");

      const badP201 = validateP201({ ...p201.payload!, order_date: badDate });
      expect(badP201.ok).toBe(false);
      expect(badP201.errors.map((e) => e.code)).toContain("P201_ORDER_DATE_INVALID");
    }

    // C2: runs of ASCII control characters in project_name collapse to a single space before trimming; nothing else altered
    const rawControlProjectName = "\t\nZeus\r\n\tGreene\u0000\u0007\u007fLaunch — Café!\u001f ";
    const controlP101 = buildP101Payload({
      customerRef: "RPCUS-ZEUGREE-A1B2C3D4",
      orderReference: "ORD-2026-2883",
      orderDate: fixedDate,
      projectName: rawControlProjectName,
      canonVersion: "ReadyPackets_Production_v2.0",
      runMode: "production",
      clientName: "Zeus Greene",
      clientEmail: "zeus@example.test",
      packets: [{ packetNumber: 1, tier: "Standard" }],
      otherItemCount: 0,
    });
    expect(controlP101.ok).toBe(true);
    expect(controlP101.payload?.project_name).toBe("Zeus Greene Launch — Café!");

    const controlP201 = buildP201FromDeliveredP101(
      {
        customerId: "RPCUS-ZEUGREE-A1B2C3D4",
        orderId: "ORD-2026-2883",
        runMode: "production",
      },
      {
        orderDate: fixedDate,
        projectName: rawControlProjectName,
      },
    );
    expect(controlP201.ok).toBe(true);
    expect(controlP201.payload?.project_name).toBe("Zeus Greene Launch — Café!");

    // Pre-upgrade 10-key P101 and 3-key P201 stored bodies rejected by default, accepted only with allowLegacyPre288
    const { order_date: _od, project_name: _pn, ...legacy10Key } = built.payload!;
    expect(validateP101(legacy10Key).ok).toBe(false);
    expect(validateP101(legacy10Key, { allowLegacyPre288: true }).ok).toBe(true);
    // Partial (only one of the two new keys) is still rejected even with allowLegacyPre288
    expect(validateP101({ ...legacy10Key, order_date: "2026-12-29T22:23:05.000Z" }, { allowLegacyPre288: true }).ok).toBe(false);
    expect(validateP101({ ...legacy10Key, project_name: "Zeus Greene Launch" }, { allowLegacyPre288: true }).ok).toBe(false);

    const { order_date: _p2od, project_name: _p2pn, ...legacy3KeyP201 } = p201.payload!;
    expect(validateP201(legacy3KeyP201).ok).toBe(false);
    expect(validateP201(legacy3KeyP201, undefined, { allowLegacyPre288: true }).ok).toBe(true);
    expect(
      validateP201({ ...legacy3KeyP201, order_date: "2026-12-29T22:23:05.000Z" }, undefined, { allowLegacyPre288: true }).ok,
    ).toBe(false);
    expect(
      validateP201({ ...legacy3KeyP201, project_name: "Zeus Greene Launch" }, undefined, { allowLegacyPre288: true }).ok,
    ).toBe(false);
  });
});
