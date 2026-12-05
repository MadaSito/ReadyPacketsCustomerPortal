import type { Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { applySecurityHeaders, setPageCsp } from "./headers.js";

describe("SPA mail preview frame CSP", () => {
  it.each(["https://my.readypackets.test", "http://localhost:3000"])(
    "adds only the single canonical preview source for %s",
    (origin) => {
      const setHeader = vi.fn();
      const response = { setHeader } as unknown as Response;
      applySecurityHeaders(response, "synthetic-nonce", { https: true, noStore: false, preview: null });
      const initial = String(setHeader.mock.calls.find(([name]) => name === "Content-Security-Policy")?.[1]).split("; ");
      setHeader.mockClear();
      setPageCsp(response, "synthetic-nonce", null, new URL(origin));
      expect(setHeader).toHaveBeenCalledTimes(1);
      const [name, value] = setHeader.mock.calls[0]!;
      expect(name).toBe("Content-Security-Policy");
      const directives = String(value).split("; ");
      expect(directives.filter((directive) => directive.startsWith("frame-src "))).toEqual([
        `frame-src ${origin}/api/mail/preview/`,
      ]);
      expect(directives.filter((directive) => !directive.startsWith("frame-src "))).toEqual(initial);
    },
  );

  it("does not interpolate a URL hostname outside the supported CSP source syntax", () => {
    const setHeader = vi.fn();
    const response = { setHeader } as unknown as Response;
    setPageCsp(response, "synthetic-nonce", null, new URL("https://candidate;malformed.example.test"));
    expect(String(setHeader.mock.calls[0]?.[1]).split("; ").filter((directive) => directive.startsWith("frame-src ")))
      .toEqual(["frame-src 'none'"]);
    expect(setHeader.mock.calls[0]?.[1]).not.toContain("malformed");
  });
});
