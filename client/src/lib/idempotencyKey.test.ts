import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CRYPTO_UNAVAILABLE_MESSAGE,
  CryptoUnavailableError,
  createIdempotencyKey,
} from "./idempotencyKey";

describe("createIdempotencyKey (security review L5)", () => {
  const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, "crypto");

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalCrypto) {
      Object.defineProperty(globalThis, "crypto", originalCrypto);
    }
  });

  it("generates a 32-char URL-safe key using crypto.getRandomValues", () => {
    const key = createIdempotencyKey();
    expect(key).toMatch(/^[A-Za-z0-9_-]{32}$/);
  });

  it("falls back to crypto.randomUUID when getRandomValues is missing", () => {
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      value: { randomUUID: () => "11111111-2222-4333-8444-555555555555" },
    });
    expect(createIdempotencyKey()).toBe("11111111-2222-4333-8444-555555555555");
  });

  it("throws CryptoUnavailableError instead of falling back to Math.random", () => {
    const mathRandomSpy = vi.spyOn(Math, "random");
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      value: undefined,
    });
    expect(() => createIdempotencyKey()).toThrow(CryptoUnavailableError);
    expect(() => createIdempotencyKey()).toThrow(CRYPTO_UNAVAILABLE_MESSAGE);
    expect(mathRandomSpy).not.toHaveBeenCalled();
  });
});
