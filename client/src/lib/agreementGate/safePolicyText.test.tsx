// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { htmlToMarkdown, markdownToHtml } from "../docconvert/markdown";
import { splitPipeRow } from "../pipeTable";
import { SafePolicyText } from "./SafePolicyText";

afterEach(cleanup);

describe("splitPipeRow", () => {
  it("splits plain rows exactly as before", () => {
    expect(splitPipeRow("| Term | Two years |")).toEqual(["Term", "Two years"]);
    expect(splitPipeRow("Term | Two years")).toEqual(["Term", "Two years"]);
    expect(splitPipeRow("| Term | |")).toEqual(["Term", ""]);
    expect(splitPipeRow("| --- | --- |")).toEqual(["---", "---"]);
  });

  it("keeps an escaped pipe and an escaped backslash inside one cell", () => {
    expect(splitPipeRow("| a \\| b | c |")).toEqual(["a | b", "c"]);
    expect(splitPipeRow("| path C:\\\\temp | c |")).toEqual(["path C:\\temp", "c"]);
    // An escaped backslash directly before a separator must not swallow the separator.
    expect(splitPipeRow("| ends with \\\\| next |")).toEqual(["ends with \\", "next"]);
    // A lone backslash before ordinary text is literal.
    expect(splitPipeRow("| a\\b | c |")).toEqual(["a\\b", "c"]);
  });
});

describe("imported table round trip", () => {
  it("renders cells containing pipes and backslashes exactly as authored", () => {
    const html =
      "<table><tr><th>Key</th><th>Value</th></tr><tr><td>A | B</td><td>C:\\temp\\</td></tr></table>";
    // The literal is asserted against the importer's output and then rendered, so both halves of the
    // round trip are pinned to the same text.
    const expected = "| Key | Value |\n| --- | --- |\n| A \\| B | C:\\\\temp\\\\ |";
    expect(htmlToMarkdown(html)).toBe(expected);
    render(<SafePolicyText bodyText={expected} format="safe_markdown" />);
    const cells = screen.getAllByRole("cell").map((cell) => cell.textContent);
    expect(cells).toEqual(["A | B", "C:\\temp\\"]);
    expect(screen.getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual(["Key", "Value"]);
  });

  it("imports a Markdown table with escaped pipes without splitting the cell", async () => {
    const res = await markdownToHtml("| Key | Value |\n| --- | --- |\n| A \\| B | C |\n");
    const doc = new DOMParser().parseFromString(res.sanitizedHtml, "text/html");
    expect(Array.from(doc.querySelectorAll("td")).map((cell) => cell.textContent)).toEqual(["A | B", "C"]);
  });
});

describe("link allow-list", () => {
  it("renders https and same-origin links and leaves everything else as plain text", () => {
    render(
      <SafePolicyText
        format="safe_markdown"
        bodyText={[
          "[ok](https://example.com/terms)",
          "[path](/policies)",
          "[script](javascript:alert(1))",
          "[protocol-relative](//evil.example/x)",
          "[backslash](/\\evil.example/x)",
          "[data](data:text/html,x)",
        ].join("\n\n")}
      />,
    );
    expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
      "https://example.com/terms",
      "/policies",
    ]);
  });

  it("needs the scheme spelled out in lower case as well as a parsed allowed scheme", () => {
    render(
      <SafePolicyText
        format="safe_markdown"
        bodyText={[
          "[mail](mailto:support@example.com)",
          "[plain](http://example.com/a)",
          "[upper](HTTPS://example.com/a)",
          "[one-slash](https:/example.com/a)",
          "[no-slash](https:example.com/a)",
          "[upper-script](JAVASCRIPT:alert(1))",
          "[vb](vbscript:msgbox(1))",
        ].join("\n\n")}
      />,
    );
    expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
      "mailto:support@example.com",
      "http://example.com/a",
    ]);
    expect(screen.getByText("upper")).toBeInTheDocument();
  });

  it("encodes characters that may not appear literally in a link and keeps existing escapes", () => {
    render(
      <SafePolicyText
        format="safe_markdown"
        bodyText={[
          '[encoded](https://example.com/a%20b?q=\u00fc|"x"&r=<y>#top)',
          "[same-origin](/policies/caf\u00e9?x=%2F)",
          "[ipv6](https://[2001:db8::1]/a)",
        ].join("\n\n")}
      />,
    );
    expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
      "https://example.com/a%20b?q=%C3%BC%7C%22x%22&r=%3Cy%3E#top",
      "/policies/caf%C3%A9?x=%2F",
    ]);
    expect(screen.getByText("ipv6")).toBeInTheDocument();
  });
});
