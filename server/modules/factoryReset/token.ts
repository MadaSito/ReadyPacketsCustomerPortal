/**
 * Increment 25 (D3, L3): the preview token. `payload` is base64url JSON; the MAC is the keyed token hash (the
 * existing token-hash key through FieldCrypto.hashToken) over a domain-separated string, compared in constant time.
 * Single use: SHA-256 of the whole token is stored in the run row under a unique index.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { FieldCrypto } from "../../core/types.js";

export const ACKNOWLEDGEMENTS = ["evidence_exported", "no_off_box_evidence", "evidence_channels_changed"] as const;
export type Acknowledgement = (typeof ACKNOWLEDGEMENTS)[number];

export const resetOptions = z.strictObject({ staff: z.boolean(), backups: z.boolean(), configuration: z.boolean() });
export type ResetOptions = z.infer<typeof resetOptions>;

const payloadSchema = z.strictObject({
  v: z.literal(1),
  actorUserId: z.number().int().positive(),
  sessionId: z.string().min(1).max(64),
  options: resetOptions,
  requiredAcknowledgements: z.array(z.enum(ACKNOWLEDGEMENTS)).max(ACKNOWLEDGEMENTS.length),
  counts: z.record(z.string().max(40), z.number().int().nonnegative()),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
  issuedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{22}$/u),
});
export type PreviewPayload = z.infer<typeof payloadSchema>;

const DOMAIN = "rp.factory_reset.preview/1|";
const MAX_TOKEN_LENGTH = 4096;

const b64 = (value: string | Buffer) => Buffer.from(value).toString("base64url");

export function signPreviewToken(crypto: Pick<FieldCrypto, "hashToken">, payload: Omit<PreviewPayload, "v" | "nonce">): string {
  const body = b64(JSON.stringify({ v: 1, ...payload, nonce: randomBytes(16).toString("base64url") }));
  return `${body}.${b64(crypto.hashToken(DOMAIN + body))}`;
}

/** The verified payload, or null for any malformed, forged or altered token. Expiry is the caller's check. */
export function verifyPreviewToken(crypto: Pick<FieldCrypto, "hashToken">, token: string): PreviewPayload | null {
  if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [body, mac] = parts as [string, string];
  if (!/^[A-Za-z0-9_-]+$/u.test(body) || !/^[A-Za-z0-9_-]+$/u.test(mac)) return null;
  const expected = Buffer.from(b64(crypto.hashToken(DOMAIN + body)));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")); } catch { return null; }
  const result = payloadSchema.safeParse(parsed);
  return result.success ? result.data : null;
}

export function previewTokenHash(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}
