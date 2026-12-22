/** Pure-function tests: password policy, transition derivation (every ordering), normalization, cursors. */
import { describe, expect, it } from "vitest";
import { TRANSITION_STEPS } from "../../../shared/domain.js";
import { decodeCursor, encodeCursor } from "./admin.js";
import {
  customerRefSchema, deriveNameParts, deviceSummary, emailSchema, firstNameSchema, fullNameOf, greetingNameOf, namePartsFromClaims,
  namePartsShape, namePrefixes, nameSchema, normalizeEmail, preferredNameSchema,
} from "./normalize.js";
import { z } from "zod";
import { checkPassword } from "./password/policy.js";
import { GENERATED_CUSTOMER_REF_PATTERN, customerRefNamePart, foldCustomerRefPart, generateCustomerRef } from "./users.js";
import { foldReferencePart } from "../orders/references.js";
import { deriveSteps, type TransitionFacts } from "./transitions.js";

const STRONG = "copper lantern drifts beyond quiet harbor";

describe("password policy", () => {
  it("accepts a long passphrase with no composition rules", () => {
    expect(checkPassword(STRONG)).toBeNull();
    expect(checkPassword("zebra-violin-cactus-mosaic")).toBeNull();
  });
  it("counts Unicode code points after NFC (15 minimum, 128 maximum, never truncates)", () => {
    expect(checkPassword("a".repeat(5) + "bcdefghij")).toBe("PASSWORD_TOO_SHORT"); // 14
    const emoji = "🍀🌊🔥🎻🦓🌵🧩🛶🪐🍋🎈🧭🪁🐙🦉"; // 15 code points, 30 UTF-16 units
    expect([...emoji].length).toBe(15);
    expect(checkPassword(emoji)).toBeNull();
    // NFD "é" (2 code points) normalizes to 1: 14 after NFC ⇒ too short.
    expect(checkPassword("e\u0301".repeat(14))).toBe("PASSWORD_TOO_SHORT");
    expect(checkPassword(`${STRONG} ${"x".repeat(129 - STRONG.length - 1)}`)).toBe("PASSWORD_TOO_LONG");
    expect([...`${STRONG} ${"k".repeat(128 - STRONG.length - 1)}`].length).toBe(128);
    expect(checkPassword(`${STRONG} ${"k".repeat(128 - STRONG.length - 1)}`)).toBeNull();
  });
  it("rejects common passwords, trivial repetition and sequences", () => {
    expect(checkPassword("passwordpassword")).not.toBeNull();
    expect(checkPassword("aaaaaaaaaaaaaaaaaaaa")).toBe("PASSWORD_TOO_SIMPLE");
    expect(checkPassword("abcdefghijklmnopqrst")).toBe("PASSWORD_TOO_SIMPLE");
    expect(checkPassword("1234567890123456")).not.toBeNull();
  });
  it("rejects context words: brand, e-mail local part, name", () => {
    expect(checkPassword("readypackets2026!!")).not.toBeNull();
    expect(checkPassword("marigoldfernandez1", { email: "marigoldfernandez@example.test" })).toBe("PASSWORD_CONTEXT");
    expect(checkPassword("Marigold Fernandez 99", { name: "Marigold Fernandez" })).toBe("PASSWORD_CONTEXT");
    expect(checkPassword(STRONG, { name: "Marigold Fernandez", email: "mf@example.test" })).toBeNull();
  });
});

describe("transition derivation", () => {
  const base: TransitionFacts = { emailVerified: true, mustChangePassword: false, mfaEnrolled: true, recoveryCodesAcknowledged: true, sessionMfaVerified: true };
  const all = (): TransitionFacts[] => {
    const out: TransitionFacts[] = [];
    for (let mask = 0; mask < 32; mask++) {
      out.push({
        emailVerified: (mask & 1) !== 0,
        mustChangePassword: (mask & 2) !== 0,
        mfaEnrolled: (mask & 4) !== 0,
        recoveryCodesAcknowledged: (mask & 8) !== 0,
        sessionMfaVerified: (mask & 16) !== 0,
      });
    }
    return out;
  };

  it("fully satisfied facts yield no steps", () => expect(deriveSteps(base)).toEqual([]));

  it("D13: accept_policy appears only when required and always last", () => {
    expect(TRANSITION_STEPS.at(-1)).toBe("accept_policy");
    expect(deriveSteps({ ...base, policyAcceptanceRequired: true })).toEqual(["accept_policy"]);
    expect(deriveSteps({ ...base, policyAcceptanceRequired: false })).toEqual([]);
    for (const facts of all()) {
      const steps = deriveSteps({ ...facts, policyAcceptanceRequired: true });
      expect(steps.at(-1)).toBe("accept_policy");
      expect(deriveSteps(facts)).not.toContain("accept_policy");
    }
  });

  it("increment 12: complete_onboarding comes after every security step and right before accept_policy", () => {
    expect(TRANSITION_STEPS).toEqual(["verify_email", "choose_mfa_method", "mfa_challenge", "enroll_mfa", "acknowledge_recovery_codes", "change_password", "complete_onboarding", "accept_policy"]);
    expect(deriveSteps({ ...base, onboardingRequired: true })).toEqual(["complete_onboarding"]);
    expect(deriveSteps({ ...base, onboardingRequired: true, policyAcceptanceRequired: true })).toEqual(["complete_onboarding", "accept_policy"]);
    for (const facts of all()) {
      const steps = deriveSteps({ ...facts, onboardingRequired: true });
      const at = steps.indexOf("complete_onboarding");
      expect(at).toBe(steps.length - 1); // nothing but accept_policy may follow, and it isn't required here
      expect(deriveSteps(facts)).not.toContain("complete_onboarding");
    }
  });

  it("every combination yields a subsequence of the canonical order with the expected members", () => {
    for (const facts of all()) {
      const steps = deriveSteps(facts);
      const indices = steps.map((step) => TRANSITION_STEPS.indexOf(step));
      expect([...indices].sort((a, b) => a - b)).toEqual(indices); // ordered
      expect(new Set(steps).size).toBe(steps.length);
      expect(steps.includes("verify_email")).toBe(!facts.emailVerified);
      expect(steps.includes("change_password")).toBe(facts.mustChangePassword);
      expect(steps.includes("enroll_mfa")).toBe(!facts.mfaEnrolled);
      expect(steps.includes("mfa_challenge")).toBe(facts.mfaEnrolled && !facts.sessionMfaVerified);
      // Increment 17 (R12): the acknowledgement is held only by a strong-proof (verified) session.
      expect(steps.includes("acknowledge_recovery_codes")).toBe(facts.mfaEnrolled && !facts.recoveryCodesAcknowledged && facts.sessionMfaVerified);
      // Never both challenge and enroll.
      expect(steps.includes("mfa_challenge") && steps.includes("enroll_mfa")).toBe(false);
    }
  });

  it("completing the head step re-derives the next one until none remain (every starting state)", () => {
    for (const start of all()) {
      let facts = { ...start };
      let previous = deriveSteps(facts);
      for (let guard = 0; guard < 6 && previous.length > 0; guard++) {
        const head = previous[0]!;
        if (head === "verify_email") facts = { ...facts, emailVerified: true };
        if (head === "mfa_challenge") facts = { ...facts, sessionMfaVerified: true };
        if (head === "enroll_mfa") facts = { ...facts, mfaEnrolled: true, sessionMfaVerified: true, recoveryCodesAcknowledged: false };
        if (head === "acknowledge_recovery_codes") facts = { ...facts, recoveryCodesAcknowledged: true };
        if (head === "change_password") facts = { ...facts, mustChangePassword: false };
        const next = deriveSteps(facts);
        expect(next).not.toContain(head);
        // Remaining steps preserve canonical order; enrollment or the challenge may introduce acknowledgement (R12).
        if (head !== "enroll_mfa") expect(next.filter((step) => step !== "acknowledge_recovery_codes")).toEqual(previous.slice(1).filter((step) => step !== "acknowledge_recovery_codes"));
        previous = next;
      }
      expect(previous).toEqual([]);
    }
  });
});

describe("normalization", () => {
  it("canonicalizes e-mail", () => {
    expect(normalizeEmail("  Alice@Example.TEST ")).toBe("alice@example.test");
    expect(emailSchema.safeParse("not-an-email").success).toBe(false);
    expect(emailSchema.safeParse("a b@example.test").success).toBe(false);
    expect(emailSchema.parse("Bob@Example.Test")).toBe("bob@example.test");
  });
  it("validates names and customer references", () => {
    expect(nameSchema.parse("  Ana   María ")).toBe("Ana María");
    expect(nameSchema.safeParse("bad\u0007name").success).toBe(false);
    expect(nameSchema.safeParse("").success).toBe(false);
    expect(customerRefSchema.parse("rp-abc1234")).toBe("RP-ABC1234");
    for (const bad of ["AB", "-ABC", "ABC-", "AB--CD", "AB CD", "A".repeat(33)]) expect(customerRefSchema.safeParse(bad).success).toBe(false);
  });
  it("increment 16: generates customer IDs as RPCUS- + NAME7 + - + eight random characters from 0-9 and A-Z", () => {
    const seen = new Set<string>();
    const counts = new Map<string, number>();
    const total = 20_000;
    const zeus = { firstName: "Zeus", lastName: "Greene" };
    for (let i = 0; i < total; i += 1) {
      const ref = generateCustomerRef(zeus);
      expect(ref).toMatch(/^RPCUS-ZEUGREE-[0-9A-Z]{8}$/);
      expect(ref).toMatch(GENERATED_CUSTOMER_REF_PATTERN);
      expect(ref).toHaveLength(22);
      expect(customerRefSchema.parse(ref)).toBe(ref);
      seen.add(ref);
      for (const ch of ref.slice(14)) counts.set(ch, (counts.get(ch) ?? 0) + 1);
    }
    // No repeats in a sample this small (36^8 values; a repeat would point at a broken random source).
    expect(seen.size).toBe(total);
    // All 36 characters occur, each close to the expected share (160000 / 36 ≈ 4444 per character; wide tolerance).
    expect(counts.size).toBe(36);
    for (const n of counts.values()) {
      expect(n).toBeGreaterThan(3800);
      expect(n).toBeLessThan(5100);
    }
    // Consecutive IDs are unrelated: never numerically adjacent in base 36.
    const a = BigInt(parseInt(generateCustomerRef(zeus).slice(14), 36));
    const b = BigInt(parseInt(generateCustomerRef(zeus).slice(14), 36));
    expect(a === b + 1n || b === a + 1n).toBe(false);
  });
  it("increment 16: NAME7 is the first 3 + first 4 folded letters of the first and last name, X padded", () => {
    const cases: Array<[string | null | undefined, string | null | undefined, string]> = [
      ["John", "Smithsonville", "JOHSMIT"],
      ["Zeus", "Greene", "ZEUGREE"],
      ["Ice", "Queen", "ICEQUEE"],
      ["José", "Núñez", "JOSNUNE"],
      ["Li", "Wu", "LIXWUXX"],
      ["Ann", "O'Neil-Smith", "ANNONEI"],
      ["Mary Ann", "De La Cruz", "MARDELA"],
      ["Zeus", "", "ZEUXXXX"],
      ["Zeus", null, "ZEUXXXX"],
      ["", "", "XXXXXXX"],
      [undefined, undefined, "XXXXXXX"],
      ["李", "王", "XXXXXXX"],
      ["Ζεύς", "Γκριν", "XXXXXXX"],
      ["R2", "D2-Unit", "R2XD2UN"],
      ["Åsa", "Ærø", "ASARXXX"], // Æ has no decomposition and folds to nothing; ø → nothing; only "R" is kept
      ["ｚｅｕｓ", "ＧＲＥＥＮＥ", "ZEUGREE"],
    ];
    for (const [firstName, lastName, expected] of cases) expect(customerRefNamePart({ firstName, lastName })).toBe(expected);
    expect(generateCustomerRef({ firstName: "John", lastName: "Smithsonville" })).toMatch(/^RPCUS-JOHSMIT-[0-9A-Z]{8}$/);
    // Legacy single display names are split by deriveNameParts first (first word / last word).
    expect(customerRefNamePart(deriveNameParts("Post-Upgrade Customer"))).toBe("POSCUST");
  });
  it("increment 16: customer ID folding is identical to order-number folding", () => {
    for (const raw of ["John", "José Núñez", "O'Neil-Smith", "李王", "ｚｅｕｓ", "Ærø", "ß", "ﬁ", "R2-D2", "", "  a b  ", "Ⅻ", "😀x"]) {
      expect(foldCustomerRefPart(raw)).toBe(foldReferencePart(raw));
    }
    expect(foldCustomerRefPart(null)).toBe(foldReferencePart(null));
  });
  it("derives 3-letter name prefixes and coarse device summaries", () => {
    expect(namePrefixes("Ana María López")).toEqual({ first: "ana", last: "lóp" });
    expect(namePrefixes("Al")).toEqual({ first: null, last: null });
    expect(deviceSummary(undefined)).toBeNull();
    expect(deviceSummary("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36")).not.toContain("537");
  });
  it("round-trips cursors and rejects tampered values", () => {
    expect(decodeCursor(encodeCursor(42))).toBe(42);
    expect(decodeCursor(undefined)).toBeNull();
    expect(() => decodeCursor("!!!")).toThrow();
    expect(() => decodeCursor(Buffer.from("c1:-1").toString("base64url"))).toThrow();
  });
});

describe("D1 name parts (increment 08)", () => {
  const parts = z.strictObject(namePartsShape);
  it("first/last required 1–50 UTF-16 units, preferred optional (blank → null); NFC + whitespace collapsed", () => {
    expect(parts.parse({ firstName: "  Zeus ", lastName: "Greene" })).toEqual({ firstName: "Zeus", lastName: "Greene", preferredName: null });
    expect(parts.parse({ firstName: "Zeus", lastName: "Greene", preferredName: "   " }).preferredName).toBeNull();
    expect(parts.safeParse({ firstName: "", lastName: "Greene" }).success).toBe(false);
    expect(parts.safeParse({ firstName: "Zeus", lastName: " " }).success).toBe(false);
    // 50 UTF-16 code units (supplementary characters count 2).
    expect(firstNameSchema.safeParse("𝒵".repeat(25)).success).toBe(true);
    expect(firstNameSchema.safeParse("𝒵".repeat(26)).success).toBe(false);
    expect(firstNameSchema.safeParse("Z".repeat(51)).success).toBe(false);
    expect(preferredNameSchema.safeParse("Z".repeat(51)).success).toBe(false);
  });
  it("refuses control characters, markup brackets and bidi overrides; keeps ZWJ/ZWNJ", () => {
    for (const bad of ["Ze\u0007us", "<b>", "Zeus\u202E", "Zeus\u2066x", "Zeus\u200F"]) expect(firstNameSchema.safeParse(bad).success).toBe(false);
    expect(firstNameSchema.safeParse("می\u200Cخواهم").success).toBe(true);
    expect(firstNameSchema.safeParse("a\u200Db").success).toBe(true);
  });
  it("full name, lazy derivation and greeting", () => {
    expect(fullNameOf({ firstName: "Zeus", lastName: "Greene" })).toBe("Zeus Greene");
    expect(fullNameOf({ firstName: "Zeus", lastName: "" })).toBe("Zeus");
    expect(deriveNameParts("Zeus  Middle Greene")).toEqual({ firstName: "Zeus", lastName: "Greene", preferredName: null });
    expect(deriveNameParts("Zeus")).toEqual({ firstName: "Zeus", lastName: "", preferredName: null });
    expect(greetingNameOf({ firstName: "Zeus", lastName: "Greene", preferredName: "Zed" }, "Zeus Greene")).toBe("Zed");
    expect(greetingNameOf({ firstName: "Zeus", lastName: "Greene", preferredName: null }, "Zeus Greene")).toBe("Zeus");
    expect(greetingNameOf({ firstName: "", lastName: "", preferredName: null }, "Zeus Greene")).toBe("Zeus Greene");
  });
  it("SSO claims: given/family win, else display name split; stripped-to-nothing claims fall back", () => {
    expect(namePartsFromClaims({ givenName: "Zeus", familyName: "Greene", displayName: "Other Person" })).toEqual({ firstName: "Zeus", lastName: "Greene", preferredName: null });
    expect(namePartsFromClaims({ displayName: "Zeus Greene" })).toEqual({ firstName: "Zeus", lastName: "Greene", preferredName: null });
    expect(namePartsFromClaims({ givenName: "<\u202E>", displayName: "Zeus Greene" })).toEqual({ firstName: "Zeus", lastName: "Greene", preferredName: null });
    expect(namePartsFromClaims({ givenName: "Z".repeat(100) })!.firstName).toHaveLength(50);
    expect(namePartsFromClaims({ givenName: "𝒵".repeat(26) })!.firstName).toBe("𝒵".repeat(25));
    expect(namePartsFromClaims({ displayName: "  " })).toBeNull();
  });
});

describe("increment 18 (R26): new or changed customer IDs", () => {
  it("refuses reserved device names and internal-id-shaped values; existing-ID validation is unchanged", async () => {
    const { customerRefSchema, newCustomerRefSchema } = await import("./normalize.js");
    for (const value of ["CON", "prn", "AUX", "NUL", "COM1", "LPT9", "01J00000000000000000000001", "01hzzzzzzzzzzzzzzzzzzzzzzz"]) {
      expect(newCustomerRefSchema.safeParse(value).success).toBe(false);
      expect(customerRefSchema.safeParse(value).success).toBe(true);
    }
    for (const value of ["CONTOSO", "COM10X", "RPCUS-ZEUGREE-A1B2CJJG", "ACME-1", "01J0000000000000000000000"])
      expect(newCustomerRefSchema.safeParse(value).success).toBe(true);
    expect(newCustomerRefSchema.parse(" acme-1 ")).toBe("ACME-1");
  });
});
