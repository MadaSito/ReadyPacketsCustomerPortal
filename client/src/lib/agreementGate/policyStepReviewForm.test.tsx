// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectNoAxeViolations } from "@/ui/testing";
import { PolicyStepReviewForm } from "./PolicyStepReviewForm";

afterEach(cleanup);

describe("PolicyStepReviewForm", () => {
  it("supports checkbox acceptance, sanitises hostile links, and passes axe", async () => {
    const user = userEvent.setup();
    const onAccept = vi.fn();
    const onDecline = vi.fn();

    const { container } = render(
      <PolicyStepReviewForm
        title="Terms of Service"
        versionLabel="2.0"
        text={"# Terms\n\nSafe [terms](https://example.com/terms) and [bad](javascript:alert(1))."}
        contentFormat="safe_markdown"
        signatureMode="checkbox"
        onAccept={onAccept}
        onDecline={onDecline}
        declineLabel="Decline and sign out"
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByRole("checkbox", { name: "I have read and agree to Terms of Service (version 2.0)." }),
      ).toBeEnabled();
    });

    expect(screen.getAllByRole("link").map((el) => el.getAttribute("href"))).toEqual([
      "https://example.com/terms",
    ]);

    const acceptBtn = screen.getByRole("button", { name: "Accept and continue" });
    expect(acceptBtn).toBeDisabled();

    await expectNoAxeViolations(container);

    await user.click(
      screen.getByRole("checkbox", { name: "I have read and agree to Terms of Service (version 2.0)." }),
    );
    expect(acceptBtn).toBeEnabled();

    await user.click(acceptBtn);
    expect(onAccept).toHaveBeenCalledTimes(1);
    expect(onAccept).toHaveBeenCalledWith({});

    await user.click(screen.getByRole("button", { name: "Decline and sign out" }));
    expect(onDecline).toHaveBeenCalledTimes(1);
  });

  it("requires typed full name in typed_name mode, renders expectedNameHint and error, and passes axe", async () => {
    const user = userEvent.setup();
    const onAccept = vi.fn();

    const { container, rerender } = render(
      <PolicyStepReviewForm
        title="Refund Policy"
        versionLabel="1.1"
        text="Refund terms for Ice Queen orders."
        contentFormat="plain_text"
        signatureMode="typed_name"
        expectedNameHint="Zeus Greene"
        onAccept={onAccept}
      />,
    );

    await waitFor(() => {
      expect(
        screen.getByRole("checkbox", { name: "I have read and agree to Refund Policy (version 1.1)." }),
      ).toBeEnabled();
    });

    expect(screen.getByText(/Enter your name as shown on your account: Zeus Greene\./)).toBeInTheDocument();

    const acceptBtn = screen.getByRole("button", { name: "Accept and continue" });
    await user.click(
      screen.getByRole("checkbox", { name: "I have read and agree to Refund Policy (version 1.1)." }),
    );
    expect(acceptBtn).toBeDisabled();

    await user.type(screen.getByLabelText(/Type your full name to sign/), "  Zeus Greene  ");
    expect(acceptBtn).toBeEnabled();

    await expectNoAxeViolations(container);

    await user.click(acceptBtn);
    expect(onAccept).toHaveBeenCalledWith({ signerName: "Zeus Greene" });

    rerender(
      <PolicyStepReviewForm
        title="Refund Policy"
        versionLabel="1.1"
        text="Refund terms for Ice Queen orders."
        contentFormat="plain_text"
        signatureMode="typed_name"
        expectedNameHint="Zeus Greene"
        error="Typed name did not match the name on your account."
        onAccept={onAccept}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent("Typed name did not match the name on your account.");
    expect(screen.getByRole("alert")).toHaveTextContent("Expected account name: Zeus Greene.");
  });

  it("enforces scroll-to-end review gate with keyboard bypass button when content overflows", async () => {
    const user = userEvent.setup();
    const onAccept = vi.fn();

    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
    try {
      render(
        <PolicyStepReviewForm
          title="Custom Project Acceptance"
          versionLabel="1.0"
          text="Long policy body"
          contentFormat="plain_text"
          signatureMode="checkbox"
          onAccept={onAccept}
        />,
      );

      const checkbox = screen.getByRole("checkbox", {
        name: "I have read and agree to Custom Project Acceptance (version 1.0).",
      });
      expect(checkbox).toBeDisabled();

      const bypassBtn = screen.getByRole("button", { name: "Go to end of policy" });
      await user.click(bypassBtn);

      expect(checkbox).toBeEnabled();
    } finally {
      rafSpy.mockRestore();
    }
  });
});
