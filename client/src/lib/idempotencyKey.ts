/**
 * Shared CSPRNG idempotency-key helper (Increment 18 security review L5).
 * Uses Web Crypto (`crypto.getRandomValues` or `crypto.randomUUID`) only — never
 * falls back to `Math.random()`. Throws `CryptoUnavailableError` when neither
 * cryptographic source is available so callers can show a plain error state.
 */

const KEY_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";

export const CRYPTO_UNAVAILABLE_MESSAGE =
  "Your browser cannot generate a secure request token. Use a modern browser over HTTPS and try again.";

export class CryptoUnavailableError extends Error {
  constructor(message = CRYPTO_UNAVAILABLE_MESSAGE) {
    super(message);
    this.name = "CryptoUnavailableError";
  }
}

/**
 * Generates a URL-safe CSPRNG idempotency key matching `/^[A-Za-z0-9_-]{16,80}$/`.
 */
export function createIdempotencyKey(): string {
  const cryptoObj = globalThis.crypto;
  if (typeof cryptoObj?.getRandomValues === "function") {
    const bytes = new Uint8Array(32);
    cryptoObj.getRandomValues(bytes);
    let out = "";
    for (let i = 0; i < bytes.length; i += 1) {
      out += KEY_ALPHABET[bytes[i]! & 63]!;
    }
    return out;
  }
  if (typeof cryptoObj?.randomUUID === "function") {
    return cryptoObj.randomUUID();
  }
  throw new CryptoUnavailableError();
}
