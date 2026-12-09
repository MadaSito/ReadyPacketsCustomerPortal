/**
 * Increment 17 (D9, R14): Portable MFA method export/import rules.
 * Runs without MySQL: verifies schema tolerance, exclusion scanning, customerMfaMethod coercion,
 * and import planning rules (existing, linked, tombstoned, staff and administrator rows are never altered;
 * unknown or missing values resolve to "authenticator"; an archive is never refused because of mfaMethod).
 */
import { describe, expect, it, vi } from "vitest";
import { CustomerRecord, scanExclusions } from "../../../portable/src/index.js";
import type { ModuleDeps } from "../../container.js";
import { canonical, digest } from "./custody.js";
import { buildPlan, type PortableInputRecord } from "./importPlanning.js";
import { customerMfaMethod } from "./importShapes.js";

const T = "2026-06-01T00:00:00.000Z";

function customerRecord(overrides: Record<string, unknown> = {}): PortableInputRecord {
  return {
    type: "customers",
    record: {
      publicId: "01J00000000000000000000001",
      customerNumber: "RPCUS-ZEUGREE-A1B2C3D4",
      status: "business-profile",
      email: "zeus.greene@example.test",
      firstName: "Zeus",
      middleName: null,
      lastName: "Greene",
      suffix: null,
      preferredName: null,
      company: null,
      phone: null,
      address: null,
      timezone: null,
      locale: null,
      marketingOptIn: false,
      createdAt: T,
      updatedAt: null,
      ...overrides,
    },
  };
}

function makeDeps(overrides?: {
  existingMappings?: Array<{ recordType: string; sourcePortableId: string; sourceDigest: string }>;
  findUserIdByEmail?: ReturnType<typeof vi.fn>;
  getUserByPublicId?: ReturnType<typeof vi.fn>;
  isCustomerRefAvailable?: ReturnType<typeof vi.fn>;
}): ModuleDeps {
  const tx = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => overrides?.existingMappings ?? [],
        }),
      }),
    }),
  };
  return {
    config: { installationId: "rp-dst-test" },
    db: {
      transaction: async <TResult>(fn: (t: typeof tx) => Promise<TResult>) => fn(tx),
    },
    services: {
      identity: {
        findUserIdByEmail: overrides?.findUserIdByEmail ?? vi.fn().mockResolvedValue(null),
        getUserByPublicId: overrides?.getUserByPublicId ?? vi.fn().mockResolvedValue(null),
        isCustomerRefAvailable: overrides?.isCustomerRefAvailable ?? vi.fn().mockResolvedValue(true),
      },
      orders: {
        findImportedOrder: vi.fn().mockResolvedValue(null),
        isOrderRefAvailable: vi.fn().mockResolvedValue(true),
      },
      files: {
        findImportedVersion: vi.fn().mockResolvedValue(null),
      },
    },
  } as unknown as ModuleDeps;
}

describe("portable MFA method rules (increment 17, D9 / R14)", () => {
  it("resolves known values and coerces missing, null, or unknown values to authenticator", () => {
    expect(customerMfaMethod(customerRecord({ mfaMethod: "authenticator" }).record)).toBe("authenticator");
    expect(customerMfaMethod(customerRecord({ mfaMethod: "email" }).record)).toBe("email");
    expect(customerMfaMethod(customerRecord({ mfaMethod: "both" }).record)).toBe("both");
    // Older archives without the field
    expect(customerMfaMethod(customerRecord().record)).toBe("authenticator");
    expect(customerMfaMethod(customerRecord({ mfaMethod: undefined }).record)).toBe("authenticator");
    expect(customerMfaMethod(customerRecord({ mfaMethod: null }).record)).toBe("authenticator");
    // Unknown or non-string values never throw and always fall back to authenticator
    expect(customerMfaMethod(customerRecord({ mfaMethod: "sms" }).record)).toBe("authenticator");
    expect(customerMfaMethod(customerRecord({ mfaMethod: "hardware_key" }).record)).toBe("authenticator");
    expect(customerMfaMethod(customerRecord({ mfaMethod: "" }).record)).toBe("authenticator");
    expect(customerMfaMethod(customerRecord({ mfaMethod: 42 }).record)).toBe("authenticator");
  });

  it("CustomerRecord accepts older archives without mfaMethod, known methods, null, and unknown future values", () => {
    for (const mfaMethod of [undefined, null, "authenticator", "email", "both", "hardware_key"]) {
      const rec = customerRecord(mfaMethod === undefined ? {} : { mfaMethod }).record;
      expect(CustomerRecord.safeParse(rec).success, `mfaMethod=${String(mfaMethod)}`).toBe(true);
    }
  });

  it("exclusion scanner allows mfaMethod but refuses codes, issuance rows, counters, session proof and mfa_email_capable_since", () => {
    expect(scanExclusions(customerRecord({ mfaMethod: "email" }).record)).toEqual([]);
    expect(scanExclusions(customerRecord({ mfaMethod: "both" }).record)).toEqual([]);

    for (const forbidden of [
      "email_code",
      "emailCode",
      "verification_code",
      "one_time_code",
      "passcode",
      "mfa_code",
      "code_hash",
      "email_code_issuances",
      "mfa_failure_count",
      "mfa_proof",
      "step_up_proof",
      "mfa_verified_by_email_only",
      "mfa_email_capable_since",
      "mfaEmailCapableSince",
    ]) {
      const hits = scanExclusions({ ...customerRecord({ mfaMethod: "email" }).record, [forbidden]: "synthetic" });
      expect(hits.length, `key ${forbidden} must be excluded`).toBeGreaterThan(0);
    }
  });

  it("plans create for a new customer regardless of mfaMethod (known, omitted, null, or unknown)", async () => {
    for (const mfaMethod of [undefined, null, "authenticator", "email", "both", "future_factor"]) {
      const entry = customerRecord(mfaMethod === undefined ? {} : { mfaMethod });
      const plan = await buildPlan(makeDeps(), {
        inputSha256: "a".repeat(64),
        sourceSystem: "rp-src-test",
        packageId: "b".repeat(64),
        manifestSha256: "c".repeat(64),
        records: [entry],
        objects: [],
      });
      expect(plan.summary.counts.conflicts, `mfaMethod=${String(mfaMethod)}`).toBe(0);
      expect(plan.records[0]?.disposition).toBe("create");
    }
  });

  it("never plans an overwrite for existing customer, staff, administrator, or already-linked rows", async () => {
    // Existing customer, staff, or administrator collision by email -> conflict, never modified
    for (const role of ["customer", "staff", "admin"] as const) {
      const deps = makeDeps({
        findUserIdByEmail: vi.fn().mockResolvedValue({
          userId: 10,
          publicId: "01J00000000000000000000099",
          role,
          status: "active",
          trashed: false,
        }),
      });
      const plan = await buildPlan(deps, {
        inputSha256: "a".repeat(64),
        sourceSystem: "rp-src-test",
        packageId: "b".repeat(64),
        manifestSha256: "c".repeat(64),
        records: [customerRecord({ mfaMethod: "email" })],
        objects: [],
      });
      expect(plan.summary.counts.conflicts, `existing ${role} must conflict`).toBe(1);
      expect(plan.records[0]?.disposition).toBe("conflict");
      expect(plan.records[0]?.reason).toBe("PORTABLE_EMAIL_COLLISION");
    }

    // Already-linked customer from the same package -> disposition "link" (worker receipts only, never mutates user)
    const entry = customerRecord({ mfaMethod: "email" });
    const recordDigest = digest(canonical(entry.record));
    const linkedPlan = await buildPlan(
      makeDeps({
        existingMappings: [
          {
            recordType: "customers",
            sourcePortableId: String(entry.record.publicId),
            sourceDigest: recordDigest,
          },
        ],
      }),
      {
        inputSha256: "a".repeat(64),
        sourceSystem: "rp-src-test",
        packageId: "b".repeat(64),
        manifestSha256: "c".repeat(64),
        records: [entry],
        objects: [],
      },
    );
    expect(linkedPlan.summary.counts.conflicts).toBe(0);
    expect(linkedPlan.records[0]?.disposition).toBe("link");
  });
});
