import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { MeResult } from "@/lib/authApi";
import {
  EMAIL_CODE_RESEND_READY_ANNOUNCEMENT,
  EMAIL_CODE_SENT_ANNOUNCEMENT,
  EMAIL_CODE_UNIFORM_ERROR,
} from "@/lib/mfaMethod";
import { retryDelaySeconds } from "@/lib/RateLimitCountdown";
import { Button, useStepUp } from "@/ui";
import { expectNoAxeViolations, fakeAuthApi, renderUi } from "@/ui/testing";
import MfaChallengePage from "./pages/MfaChallengePage";

const challengeMe: MeResult = {
  user: {
    publicId: "u-email-1",
    role: "customer",
    name: "Zeus Greene",
    email: "zeus.greene@example.test",
    status: "active",
  },
  state: "remediation",
  pendingSteps: ["mfa_challenge"],
  nextStep: "mfa_challenge",
};

describe("Increment 17 — e-mail code sign-in challenge", () => {
  it("never sends a code on page load, sends on click, focuses input, announces politely without address, and handles resend cooldown", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const sendEmailCode = vi.fn(async () => ({
        sent: true as const,
        expiresInSeconds: 600,
        resendAfterSeconds: 2,
      }));
      const challenge = vi.fn(async () => ({ ok: true as const }));
      const api = fakeAuthApi({
        me: async () => challengeMe,
        assuranceState: async () => ({
          mfaEnrolled: false,
          totpEnrolled: false,
          passkeyCount: 0,
          recoveryCodesAcknowledged: false,
          recoveryCodesRemaining: 0,
          method: "email",
          emailCodeAvailable: true,
          emailCodeUnavailableReason: null,
        }),
        sendEmailCode,
        challenge,
      });

      const { container } = renderUi(<MfaChallengePage />, { path: "/mfa", api });
      const sendBtn = await screen.findByRole("button", { name: "Send code" });

      // Never auto-sent on mount; no method radio group for email-only users.
      expect(sendEmailCode).not.toHaveBeenCalled();
      expect(screen.queryByRole("radiogroup", { name: "Verification method" })).not.toBeInTheDocument();

      // Analytics masking on form and code input.
      const codeInput = screen.getByLabelText("6-digit code");
      expect(codeInput).toHaveAttribute("autocomplete", "one-time-code");
      expect(codeInput).toHaveAttribute("inputmode", "numeric");
      expect(codeInput).toHaveAttribute("data-clarity-mask", "true");
      expect(codeInput.className).toContain("ph-no-capture");

      // Click Send code -> calls server, announces politely without displaying email address.
      fireEvent.click(sendBtn);
      await waitFor(() => expect(sendEmailCode).toHaveBeenCalledWith({ purpose: "challenge" }));
      const status = screen.getByText(EMAIL_CODE_SENT_ANNOUNCEMENT);
      expect(status).toHaveAttribute("role", "status");
      expect(status).toHaveAttribute("aria-live", "polite");
      expect(container.textContent).not.toContain("zeus.greene@example.test");

      // Focus moves to the 6-digit code input.
      await act(async () => {
        vi.advanceTimersByTime(10);
      });
      expect(document.activeElement).toBe(codeInput);

      // Resend button stays focusable with aria-disabled and aria-describedby during cooldown.
      const resendBtn = screen.getByRole("button", { name: "Send a new code" });
      expect(resendBtn).toHaveAttribute("aria-disabled", "true");
      expect(resendBtn).not.toBeDisabled();
      expect(resendBtn.getAttribute("aria-describedby")).toBeTruthy();

      // Clicking during cooldown does not re-send.
      fireEvent.click(resendBtn);
      expect(sendEmailCode).toHaveBeenCalledTimes(1);

      // After cooldown finishes, polite announcement fires once and button becomes active.
      await act(async () => {
        vi.advanceTimersByTime(2100);
      });
      expect(screen.getByText(EMAIL_CODE_RESEND_READY_ANNOUNCEMENT)).toHaveAttribute("role", "status");
      expect(resendBtn).not.toHaveAttribute("aria-disabled", "true");

      // Pasting code with spaces/dashes does NOT auto-submit; submitting strips spaces/dashes.
      fireEvent.change(codeInput, { target: { value: "123-456" } });
      expect(challenge).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Verify" }));
      await waitFor(() =>
        expect(challenge).toHaveBeenCalledWith({ method: "email_code", code: "123456" }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows uniform error on wrong/expired code and server countdown on lock/cooldown", async () => {
    const challenge = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error("bad"), {
          data: { safe: { domainCode: "UNAUTHENTICATED", reasonCode: "AUTHENTICATION_PROOF_INVALID", safeMessage: "Internal mismatch detail" } },
        }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error("locked"), {
          data: {
            safe: {
              domainCode: "RATE_LIMITED",
              reasonCode: "EMAIL_CODE_COOLDOWN",
              safeMessage: "Too many wrong codes. Wait before trying again.",
              details: { retryAfterSeconds: 45 },
            },
          },
        }),
      );
    const api = fakeAuthApi({
      me: async () => challengeMe,
      assuranceState: async () => ({
        mfaEnrolled: false,
        totpEnrolled: false,
        passkeyCount: 0,
        recoveryCodesAcknowledged: false,
        recoveryCodesRemaining: 0,
        method: "email",
        emailCodeAvailable: true,
        emailCodeUnavailableReason: null,
      }),
      sendEmailCode: async () => ({ sent: true, expiresInSeconds: 600, resendAfterSeconds: 60 }),
      challenge,
    });

    const { container } = renderUi(<MfaChallengePage />, { path: "/mfa", api });
    const input = await screen.findByLabelText("6-digit code");
    fireEvent.change(input, { target: { value: "000 000" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));

    expect(await screen.findByText(EMAIL_CODE_UNIFORM_ERROR)).toBeInTheDocument();
    expect(container.textContent).not.toContain("Internal mismatch detail");

    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    expect(await screen.findByText("Too many wrong codes. Wait before trying again.")).toBeInTheDocument();
    expect(await screen.findByText(/Try again in 45 sec\./)).toBeInTheDocument();
  });

  it("both method defaults to app when enrolled and e-mail when not enrolled; app keeps working when e-mail is unavailable", async () => {
    const apiEnrolled = fakeAuthApi({
      me: async () => challengeMe,
      assuranceState: async () => ({
        mfaEnrolled: true,
        totpEnrolled: true,
        passkeyCount: 0,
        recoveryCodesAcknowledged: true,
        recoveryCodesRemaining: 8,
        method: "both",
        emailCodeAvailable: false,
        emailCodeUnavailableReason: "MAIL_NOT_READY",
      }),
      sendEmailCode: async () => ({ sent: true, expiresInSeconds: 600, resendAfterSeconds: 60 }),
    });

    const first = renderUi(<MfaChallengePage />, { path: "/mfa", api: apiEnrolled });
    const appRadio = await screen.findByRole("radio", { name: "Authenticator app" });
    expect(appRadio).toBeChecked();
    expect(screen.getByRole("button", { name: "Verify" })).toBeInTheDocument();

    // Switching to e-mail code shows unavailable callout (never QR page).
    fireEvent.click(screen.getByRole("radio", { name: "E-mail code" }));
    expect(await screen.findByText("E-mail codes unavailable")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Verify" })).not.toBeInTheDocument();
    await expectNoAxeViolations(first.container);
    first.unmount();

    // When no app is enrolled, defaults to e-mail code.
    const apiEmailDefault = fakeAuthApi({
      me: async () => challengeMe,
      assuranceState: async () => ({
        mfaEnrolled: false,
        totpEnrolled: false,
        passkeyCount: 1,
        recoveryCodesAcknowledged: false,
        recoveryCodesRemaining: 0,
        method: "both",
        emailCodeAvailable: true,
        emailCodeUnavailableReason: null,
      }),
      sendEmailCode: async () => ({ sent: true, expiresInSeconds: 600, resendAfterSeconds: 60 }),
    });
    const second = renderUi(<MfaChallengePage />, { path: "/mfa", api: apiEmailDefault });
    expect(await screen.findByRole("radio", { name: "E-mail code" })).toBeChecked();
    await expectNoAxeViolations(second.container);
  });

  it("extracts retryAfterSeconds from tRPC error details for email-code cooldowns", () => {
    const err = {
      data: {
        safe: {
          domainCode: "RATE_LIMITED",
          reasonCode: "EMAIL_CODE_RESEND_TOO_SOON",
          details: { retryAfterSeconds: 30 },
        },
      },
    };
    expect(retryDelaySeconds(err)).toBe(30);
  });
});

describe("Increment 17 — StepUpDialog with e-mail codes", () => {
  function StepUpTrigger({ onDone }: { onDone: () => void }) {
    const stepUp = useStepUp();
    return (
      <Button
        onClick={() => {
          void stepUp.run(async () => {
            onDone();
          });
        }}
      >
        Sensitive action
      </Button>
    );
  }

  it("requires password before sending step-up code and submits email_code factor", async () => {
    const sendEmailCode = vi.fn(async () => ({
      sent: true as const,
      expiresInSeconds: 600,
      resendAfterSeconds: 60,
    }));
    const stepUpCall = vi.fn(async () => ({ ok: true as const }));
    let calls = 0;
    const actionDone = vi.fn(() => {
      calls += 1;
      if (calls === 1) {
        throw Object.assign(new Error("step up"), { data: { safe: { domainCode: "STEP_UP_REQUIRED" } } });
      }
    });

    const api = fakeAuthApi({
      assuranceState: async () => ({
        mfaEnrolled: false,
        totpEnrolled: false,
        passkeyCount: 0,
        recoveryCodesAcknowledged: false,
        recoveryCodesRemaining: 0,
        method: "email",
        emailCodeAvailable: true,
        emailCodeUnavailableReason: null,
      }),
      sendEmailCode,
      stepUp: stepUpCall,
    });

    const { container } = renderUi(<StepUpTrigger onDone={actionDone} />, { api });
    fireEvent.click(screen.getByRole("button", { name: "Sensitive action" }));

    const sendBtn = await screen.findByRole("button", { name: "Send code" });
    // Clicking Send code without a password shows validation error and does not call server.
    fireEvent.click(sendBtn);
    expect(await screen.findByText("Enter your password before requesting a code.")).toBeInTheDocument();
    expect(sendEmailCode).not.toHaveBeenCalled();

    // Enter password, click Send code -> sends with purpose: step_up and password.
    fireEvent.change(screen.getByLabelText(/Password/i), { target: { value: "correct horse battery staple" } });
    fireEvent.click(sendBtn);
    await waitFor(() =>
      expect(sendEmailCode).toHaveBeenCalledWith({ purpose: "step_up", password: "correct horse battery staple" }),
    );

    // Enter code and submit -> calls stepUp with email_code factor and retries action.
    fireEvent.change(screen.getByLabelText(/6-digit code/i), { target: { value: "654 321" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    await waitFor(() =>
      expect(stepUpCall).toHaveBeenCalledWith({
        password: "correct horse battery staple",
        factor: { method: "email_code", code: "654321" },
      }),
    );
    await waitFor(() => expect(actionDone).toHaveBeenCalledTimes(2));
    await expectNoAxeViolations(container);
  });
});
