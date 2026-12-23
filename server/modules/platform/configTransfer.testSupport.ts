/**
 * Test support for configuration transfer. Production code cannot import this file (eslint `testSupport` rule).
 *
 * Signs a legacy v1 body the way increments 05..23 did (HMAC-SHA-256 under the scrypt-derived MAC key), so tests
 * can prove an older, authenticated, secret-free file still imports (C6, L11).
 */
import { randomBytes } from "node:crypto";
import { deriveConfigKeys, legacyV1Mac, type LegacyV1Body } from "./configTransfer.js";

export async function signLegacyV1DocumentForTests(body: LegacyV1Body, passphrase: string): Promise<string> {
  const salt = randomBytes(16);
  const keys = await deriveConfigKeys(passphrase, salt);
  const value = legacyV1Mac(body, keys.macKey);
  return JSON.stringify({ ...body, integrity: { alg: "hmac-sha256", salt: salt.toString("base64url"), value } });
}

/** A v1 body with the unauthenticated checksum, as the old "no passphrase" export wrote it (refused since C6). */
export async function checksumLegacyV1DocumentForTests(body: LegacyV1Body): Promise<string> {
  const { createHash } = await import("node:crypto");
  const { canonicalJson } = await import("./configTransfer.js");
  const value = createHash("sha256").update(canonicalJson(body)).digest("hex");
  return JSON.stringify({ ...body, integrity: { alg: "sha256", salt: null, value } });
}

const HEADER_FIELDS = ["format", "formatVersion", "exportedAt", "kdf", "cipher"] as const;

/** Decrypts a v2 document the way the importer does, returning the exact plaintext (for scanners). */
export async function decryptConfigDocumentForTests(document: string, passphrase: string): Promise<string> {
  const { createDecipheriv } = await import("node:crypto");
  const { canonicalJson } = await import("./configTransfer.js");
  const doc = JSON.parse(document) as Record<string, unknown> & { kdf: { salt: string }; iv: string; tag: string; ciphertext: string };
  const keys = await deriveConfigKeys(passphrase, Buffer.from(doc.kdf.salt, "base64url"));
  const decipher = createDecipheriv("aes-256-gcm", keys.encKey, Buffer.from(doc.iv, "base64url"));
  decipher.setAAD(Buffer.from(canonicalJson(Object.fromEntries(HEADER_FIELDS.map((k) => [k, doc[k]])))));
  decipher.setAuthTag(Buffer.from(doc.tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(doc.ciphertext, "base64url")), decipher.final()]).toString("utf8");
}

/**
 * Encrypts an arbitrary plaintext as a well-formed v2 document (a "crafted file": correct passphrase, any content).
 * `header` overrides fields of the clear header, which are bound by the AAD.
 */
export async function encryptConfigPlaintextForTests(plaintext: string, passphrase: string, header: Record<string, unknown> = {}): Promise<string> {
  const { createCipheriv } = await import("node:crypto");
  const { canonicalJson, CONFIG_FORMAT } = await import("./configTransfer.js");
  const salt = randomBytes(16);
  const keys = await deriveConfigKeys(passphrase, salt);
  const head = {
    format: CONFIG_FORMAT,
    formatVersion: 2,
    exportedAt: "2026-12-01T00:00:00.000Z",
    kdf: { name: "scrypt", N: 2 ** 15, r: 8, p: 1, salt: salt.toString("base64url") },
    cipher: "aes-256-gcm",
    ...header,
  };
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keys.encKey, iv);
  cipher.setAAD(Buffer.from(canonicalJson(head)));
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(plaintext, "utf8")), cipher.final()]);
  return JSON.stringify({ ...head, iv: iv.toString("base64url"), ciphertext: ciphertext.toString("base64url"), tag: cipher.getAuthTag().toString("base64url") });
}
