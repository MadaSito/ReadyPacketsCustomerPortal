import { describe, expect, it } from "vitest";
import { containsSixDigitCode, maskRandomIds } from "./helpers/digitRuns.js";

// Synthetic ULID containing the six-digit run 367716 (the shape that made a CI run fail by chance).
const ULID_WITH_DIGITS = "01M7WD7TG0Z78HX367716HAXKQ";

describe("six-digit code check with random ids masked", () => {
  it("passes when the only six-digit run is inside a ULID, trace id or span id", () => {
    expect(containsSixDigitCode({ publicId: ULID_WITH_DIGITS })).toBe(false);
    expect(containsSixDigitCode({ requestId: ULID_WITH_DIGITS.toLowerCase() })).toBe(false);
    expect(containsSixDigitCode({ traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067123456a902" })).toBe(false);
  });

  it("still catches a planted six-digit code next to an id", () => {
    expect(containsSixDigitCode({ publicId: ULID_WITH_DIGITS, code: "123456" })).toBe(true);
    expect(containsSixDigitCode({ publicId: ULID_WITH_DIGITS, text: `code ${"654321"} expires` })).toBe(true);
    expect(containsSixDigitCode(`${ULID_WITH_DIGITS}:123456`)).toBe(true);
    expect(containsSixDigitCode({ n: 123456 })).toBe(true);
  });

  it("masks only whole id-shaped tokens", () => {
    expect(maskRandomIds(`a ${ULID_WITH_DIGITS} b`)).toBe("a <ulid> b");
    // Not 26 characters: not masked, so the run is still checked.
    expect(containsSixDigitCode("01M7WD7TG0Z78HX367716HAXK")).toBe(true);
    // A 27-character token is not a ULID either.
    expect(containsSixDigitCode(`${ULID_WITH_DIGITS}Q`)).toBe(true);
  });
});
