import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ThemeProvider } from "@/ui/theme";
import { expectNoAxeViolations, renderUi } from "@/ui/testing";
import { WelcomeSlideContent, slideBodyForDisplay } from "./WelcomeSlideContent";

const BODY = [
  "Welcome, Zeus Greene. Read the [service guide](https://example.test/guide) before your first order.",
  "",
  "Old link: [plain http](http://example.test/old), [mail us](mailto:help@example.test), [inside](/orders), [bad](javascript:alert(1)).",
  "",
  "- **Project Ice Queen** starts here",
].join("\n");

function renderSlide(linksAsText: boolean, theme: "light" | "dark" = "light") {
  return renderUi(
    <ThemeProvider initial={theme}>
      <main>
        <h1>Welcome to ReadyPackets</h1>
        <WelcomeSlideContent title="Your portal" body={BODY} highlights={["Track orders", " ", "Download files"]} linksAsText={linksAsText} />
      </main>
    </ThemeProvider>,
  );
}

describe("increment 12 D7: WelcomeSlideContent", () => {
  it("keeps only https links, opened safely; http, mailto, same-origin and javascript become plain text", () => {
    renderSlide(false);
    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute("href", "https://example.test/guide");
    expect(links[0]).toHaveAttribute("rel", "noopener noreferrer");
    for (const label of ["plain http", "mail us", "inside", "bad"]) expect(screen.getByText(new RegExp(label))).toBeInTheDocument();
    expect(document.querySelector("a[href^='http:'], a[href^='mailto:'], a[href^='/'], a[href^='javascript']")).toBeNull();
  });

  it("before MFA every link is plain text", () => {
    renderSlide(true);
    expect(screen.queryAllByRole("link")).toHaveLength(0);
    expect(screen.getByText(/service guide/)).toBeInTheDocument();
  });

  it("hostile content never becomes markup: raw HTML, images, scripts and event handlers stay text", () => {
    const hostile = '<script>alert(1)</script> <img src=x onerror=alert(1)> ![pic](https://example.test/a.png) <a href="https://evil.test">x</a>';
    renderUi(<WelcomeSlideContent title="Hostile" body={hostile} linksAsText={false} />);
    expect(document.querySelector("script, img, iframe, object, embed, [onerror]")).toBeNull();
    expect(document.querySelector("a[href='https://evil.test']")).toBeNull();
  });

  it("heading is focusable for the runner, highlights skip blanks", () => {
    renderSlide(false);
    const heading = screen.getByRole("heading", { level: 2, name: "Your portal" });
    expect(heading).toHaveAttribute("tabindex", "-1");
    expect(screen.getByRole("list", { name: "Highlights" }).querySelectorAll("li")).toHaveLength(2);
  });

  it("rewrite helper", () => {
    expect(slideBodyForDisplay("[a](https://x.test) [b](http://x.test)", false)).toBe("[a](https://x.test) b");
    expect(slideBodyForDisplay("[a](https://x.test)", true)).toBe("a");
  });

  for (const theme of ["light", "dark"] as const)
    it(`axe (${theme})`, async () => {
      renderSlide(false, theme);
      await expectNoAxeViolations();
    });
});
