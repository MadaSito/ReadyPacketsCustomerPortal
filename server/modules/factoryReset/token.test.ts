/** Increment 25 (D3, L3): the preview token is MAC-bound, closed-schema and single-use by hash. SYNTHETIC data only. */
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { previewTokenHash, signPreviewToken, verifyPreviewToken } from "./token.js";

const crypto = { hashToken: (v: string) => createHmac("sha256", "synthetic-test-key").update(v).digest("hex") };
const other = { hashToken: (v: string) => createHmac("sha256", "another-key").update(v).digest("hex") };
const payload = {
  actorUserId: 7, sessionId: "01JZZZZZZZZZZZZZZZZZZZZZZZ", options: { staff: false, backups: true, configuration: false },
  requiredAcknowledgements: ["no_off_box_evidence" as const], counts: { removed_customers: 3 },
  fingerprint: "a".repeat(64), issuedAt: 1_000, expiresAt: 601_000,
};

describe("factory reset preview token", () => {
  it("round-trips and carries a fresh nonce", () => {
    const a = signPreviewToken(crypto, payload);
    const b = signPreviewToken(crypto, payload);
    expect(a).not.toBe(b);
    expect(verifyPreviewToken(crypto, a)).toMatchObject({ v: 1, ...payload });
    expect(previewTokenHash(a)).toMatch(/^[0-9a-f]{64}$/u);
    expect(previewTokenHash(a)).not.toBe(previewTokenHash(b));
  });

  it("rejects a token signed with another key, an altered body, an altered MAC and malformed input", () => {
    const token = signPreviewToken(crypto, payload);
    expect(verifyPreviewToken(other, token)).toBeNull();
    const [body, mac] = token.split(".") as [string, string];
    const altered = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, "base64url").toString()), options: { ...payload.options, staff: true } })).toString("base64url");
    expect(verifyPreviewToken(crypto, `${altered}.${mac}`)).toBeNull();
    expect(verifyPreviewToken(crypto, `${body}.${mac.slice(0, -1)}${mac.endsWith("A") ? "B" : "A"}`)).toBeNull();
    for (const bad of ["", ".", body, `${body}.${mac}.x`, `${body}+.${mac}`, "x".repeat(5000)]) expect(verifyPreviewToken(crypto, bad)).toBeNull();
  });

  it("rejects a correctly signed body that is outside the closed schema", () => {
    const sign = (value: unknown) => {
      const b = Buffer.from(JSON.stringify(value)).toString("base64url");
      return `${b}.${Buffer.from(crypto.hashToken(`rp.factory_reset.preview/1|${b}`)).toString("base64url")}`;
    };
    const valid = { v: 1, ...payload, nonce: "A".repeat(22) };
    expect(verifyPreviewToken(crypto, sign(valid))).not.toBeNull();
    expect(verifyPreviewToken(crypto, sign({ ...valid, extra: 1 }))).toBeNull();
    expect(verifyPreviewToken(crypto, sign({ ...valid, v: 2 }))).toBeNull();
    expect(verifyPreviewToken(crypto, sign({ ...valid, requiredAcknowledgements: ["skip_everything"] }))).toBeNull();
  });
});
