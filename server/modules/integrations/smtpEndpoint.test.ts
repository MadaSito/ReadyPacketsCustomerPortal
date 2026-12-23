/**
 * Review N12: the owner page and configuration import share one rule for an SMTP endpoint change. Host names are
 * case-insensitive, so a case-only difference is the same endpoint.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_SMTP_CONFIG } from "./settings.js";
import { isSmtpEndpointChange, smtpEndpointKey } from "./smtp.js";

const base = { ...DEFAULT_SMTP_CONFIG, host: "smtp.example.test", username: "mailer" };

describe("SMTP endpoint identity", () => {
  it("treats a case-only host difference as the same endpoint", () => {
    expect(smtpEndpointKey({ ...base, host: "SMTP.Example.TEST" })).toBe(smtpEndpointKey(base));
    expect(isSmtpEndpointChange(base, { ...base, host: "SMTP.Example.TEST" })).toBe(false);
  });

  it("detects a change of host, port, TLS mode or user name", () => {
    expect(isSmtpEndpointChange(base, { ...base, host: "smtp-other.example.test" })).toBe(true);
    expect(isSmtpEndpointChange(base, { ...base, port: base.port === 587 ? 465 : 587 })).toBe(true);
    expect(isSmtpEndpointChange(base, { ...base, tlsMode: base.tlsMode === "starttls" ? "implicit" : "starttls" })).toBe(true);
    expect(isSmtpEndpointChange(base, { ...base, username: "other" })).toBe(true);
  });

  it("ignores sender details", () => {
    expect(isSmtpEndpointChange(base, { ...base, fromAddress: "portal@example.test" })).toBe(false);
  });
});
