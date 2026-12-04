import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { isCleanEligibleUrl, isEligibleAnalyticsPath } from "@/features/integrations/consent";
import { ThemeProvider } from "@/ui/theme";
import { expectNoAxeViolations, renderUi } from "@/ui/testing";
import { SIGNED_OUT_COPY, WELCOME_COPY, signedOutReasonOf } from "./copy";
import { BlockedStepView, DeclineDialog, FinishStepView, InfoStepView, LoadErrorStepView, LoadingStepView, WelcomeFrame } from "./RunnerViews";
import SignedOutPage from "./SignedOutPage";

const slide = { title: "Welcome, Zeus Greene", body: "Your project **Ice Queen** is ready. See the [guide](https://example.test/guide).", highlights: ["Track orders"] };

function frame(children: React.ReactNode, props: Partial<React.ComponentProps<typeof WelcomeFrame>> = {}, theme: "light" | "dark" = "light") {
  return renderUi(
    <ThemeProvider initial={theme}>
      <main>
        <WelcomeFrame title="Welcome to ReadyPackets" stepNumber={2} totalSteps={5} onSignOut={vi.fn()} {...props}>
          {children}
        </WelcomeFrame>
      </main>
    </ThemeProvider>,
  );
}

describe("increment 12 D7: runner screens", () => {
  it("frame: wizard title as h1, Step n of m, status region, Sign out always", async () => {
    const user = userEvent.setup();
    const onSignOut = vi.fn();
    frame(<p>content</p>, { status: WELCOME_COPY.versionChanged, onSignOut });
    expect(screen.getByRole("heading", { level: 1, name: "Welcome to ReadyPackets" })).toBeInTheDocument();
    expect(screen.getByText("Step 2 of 5")).toBeInTheDocument();
    const status = document.querySelector("[data-rp-welcome-status]");
    expect(status).toHaveAttribute("role", "status");
    expect(status).toHaveTextContent(WELCOME_COPY.versionChanged);
    const signOut = screen.getByRole("button", { name: "Sign out" });
    expect(signOut.className).toContain("min-h-11");
    await user.click(signOut);
    expect(onSignOut).toHaveBeenCalledOnce();
  });

  it("frame without progress hides the step counter", () => {
    frame(<p>x</p>, { stepNumber: null, totalSteps: null });
    expect(screen.queryByText(/Step \d+ of/)).toBeNull();
  });

  it("info slide: heading focusable, Back only when allowed, custom button label, error as alert", async () => {
    const user = userEvent.setup();
    const onBack = vi.fn();
    const onContinue = vi.fn();
    const { rerender } = frame(<InfoStepView {...slide} buttonLabel="Next" linksAsText={false} canGoBack onBack={onBack} onContinue={onContinue} />);
    expect(screen.getByRole("heading", { level: 2, name: slide.title })).toHaveAttribute("tabindex", "-1");
    await user.click(screen.getByRole("button", { name: "Back" }));
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(onBack).toHaveBeenCalledOnce();
    expect(onContinue).toHaveBeenCalledOnce();
    rerender(
      <ThemeProvider initial="light">
        <WelcomeFrame title="W" onSignOut={vi.fn()}>
          <InfoStepView {...slide} linksAsText canGoBack={false} onContinue={onContinue} error="Please try again." />
        </WelcomeFrame>
      </ThemeProvider>,
    );
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
    expect(screen.getByRole("button", { name: "Continue" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Please try again.");
    const linkHosts = screen
      .queryAllByRole("link")
      .map((a) => new URL(a.getAttribute("href") ?? "/", "https://portal.invalid").hostname);
    expect(linkHosts).not.toContain("example.test");
  });

  it("blocked screen: plain words and Sign out", async () => {
    const user = userEvent.setup();
    const onSignOut = vi.fn();
    frame(<BlockedStepView onSignOut={onSignOut} />, { stepNumber: null });
    expect(screen.getByRole("heading", { level: 2, name: WELCOME_COPY.blockedTitle })).toBeInTheDocument();
    const main = screen.getByRole("main");
    await user.click(within(main.querySelector("[data-rp-welcome-step='blocked']")!).getByRole("button", { name: "Sign out" }));
    expect(onSignOut).toHaveBeenCalledOnce();
    expect(main.textContent).not.toMatch(/ONBOARDING_|POLICY_UNAVAILABLE/);
  });

  it("decline dialog states the consequence for end_session and stay", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn(async () => {});
    const { unmount } = renderUi(<DeclineDialog open onOpenChange={vi.fn()} onDecline="end_session" onConfirm={onConfirm} />);
    const dialog = await screen.findByRole("alertdialog").catch(() => screen.getByRole("dialog"));
    expect(dialog).toHaveTextContent(/you will be signed out/);
    await user.click(within(dialog).getByRole("button", { name: WELCOME_COPY.decline.endSession.confirm }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledOnce());
    unmount();
    renderUi(<DeclineDialog open onOpenChange={vi.fn()} onDecline="stay" onConfirm={onConfirm} />);
    const stay = await screen.findByRole("alertdialog").catch(() => screen.getByRole("dialog"));
    expect(stay).toHaveTextContent(/can't continue setting up your account until you accept/);
    expect(within(stay).getByRole("button", { name: WELCOME_COPY.decline.cancel })).toBeInTheDocument();
  });

  it("signed-out page: fixed text per reason, never echoes the query", () => {
    expect(signedOutReasonOf("?reason=onboarding_declined")).toBe("onboarding_declined");
    expect(signedOutReasonOf("?reason=<script>")).toBe("default");
    expect(signedOutReasonOf("")).toBe("default");
    renderUi(<SignedOutPage />, { path: "/signed-out?reason=onboarding_declined&x=Zeus%20Greene%3Cb%3E" });
    expect(screen.getByRole("heading", { level: 1, name: SIGNED_OUT_COPY.onboarding_declined.title })).toBeInTheDocument();
    expect(screen.getByText(SIGNED_OUT_COPY.onboarding_declined.body)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Zeus|<b>|reason=/);
    expect(screen.getByRole("link", { name: "Sign in again" })).toHaveAttribute("href", "/sign-in");
  });

  it("no third-party analytics on /welcome or /signed-out (loader allows /privacy and /terms only)", () => {
    for (const path of ["/welcome", "/signed-out"]) {
      expect(isEligibleAnalyticsPath(path)).toBe(false);
      expect(isCleanEligibleUrl({ pathname: path, search: "", hash: "" })).toBe(false);
    }
  });

  for (const theme of ["light", "dark"] as const) {
    for (const [name, node] of [
      ["info", <InfoStepView key="i" {...slide} linksAsText={false} canGoBack onBack={vi.fn()} onContinue={vi.fn()} />],
      ["blocked", <BlockedStepView key="b" onSignOut={vi.fn()} />],
      ["finished", <FinishStepView key="f" onEnter={vi.fn()} />],
      ["loading", <LoadingStepView key="l" />],
      ["load error", <LoadErrorStepView key="e" message="Please try again." onRetry={vi.fn()} />],
    ] as const) {
      it(`axe: ${name} (${theme})`, async () => {
        frame(node, {}, theme);
        await expectNoAxeViolations();
      });
    }
  }

  it("axe: signed-out page", async () => {
    renderUi(<SignedOutPage />, { path: "/signed-out?reason=onboarding_declined" });
    await expectNoAxeViolations();
  });
});
