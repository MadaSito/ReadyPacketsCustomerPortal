/**
 * Test helper for "no six-digit code" checks on serialized values. Random identifiers can contain six digits in
 * a row by chance (for example a ULID like 01M7WD7TG0Z78HX367716HAXKQ). This helper replaces only tokens with an
 * identifier's exact shape with a placeholder, and leaves every other character of the serialized value
 * subject to the check. No fields are removed.
 *
 * Shapes masked:
 * - ULID: 26 Crockford base32 characters (public ids, request ids, event ids, job ids).
 * - W3C trace id (32 lowercase hex) and span id (16 lowercase hex), as made by newRequestContext.
 */
const ULID_TOKEN = /\b[0-9A-HJKMNP-TV-Z]{26}\b/gi;
const TRACE_OR_SPAN_TOKEN = /\b(?:[0-9a-f]{32}|[0-9a-f]{16})\b/g;

export const SIX_DIGIT_CODE = /(?<!\d)\d{6}(?!\d)/;

export function maskRandomIds(serialised: string): string {
  return serialised.replace(ULID_TOKEN, "<ulid>").replace(TRACE_OR_SPAN_TOKEN, "<hex_id>");
}

/** True when the serialized value, with random identifiers masked, still contains a six-digit run. */
export function containsSixDigitCode(value: unknown): boolean {
  const serialised = typeof value === "string" ? value : JSON.stringify(value);
  return SIX_DIGIT_CODE.test(maskRandomIds(serialised));
}
