import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { MeResult } from "@/lib/authApi";
import { clearRecoveryBatch, stageRecoveryBatch } from "@/lib/recoveryBatch";
import { expectNoAxeViolations, fakeAuthApi, renderUi } from "@/ui/testing";
import { pageA11y } from "@/test/a11y";
import { MfaEnrolmentPanel } from "./components/MfaEnrolmentPanel";
import { recoveryCodesText } from "./components/RecoveryCodesPanel";
import ActivatePage from "./pages/ActivatePage";
import ChangePasswordPage from "./pages/ChangePasswordPage";
import ForgotPasswordPage from "./pages/ForgotPasswordPage";
import MfaChallengePage from "./pages/MfaChallengePage";
import MfaEnrolPage, { groupKey } from "./pages/MfaEnrolPage";
import RecoveryCodesPage from "./pages/RecoveryCodesPage";
import RegisterPage, { BILLING_DISCLOSURE_LABEL } from "./pages/RegisterPage";
import ResetPasswordPage from "./pages/ResetPasswordPage";
import SignInPage, { SIGN_IN_FAILED } from "./pages/SignInPage";
import VerifyEmailPage from "./pages/VerifyEmailPage";

const remediationMe = (nextStep: MeResult["nextStep"]): MeResult => ({
  user: { publicId: "u1", role: "customer", name: "Avery Example", email: "avery@example.test", status: "active" },
  state: "remediation",
  pendingSteps: nextStep ? [nextStep] : [],
  nextStep,
});
const assurance = { mfaEnrolled: true, recoveryCodesAcknowledged: true, passkeyCount: 0, totpEnrolled: true, recoveryCodesRemaining: 10 };
const LONG_PASSWORD = "correct horse battery staple";

function type(label: RegExp | string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

describe("auth screens — accessibility (axe, WCAG 2.2 A/AA rules; contrast covered by tokens.test)", () => {
  const cases: Array<[string, () => React.ReactElement, string]> = [
    ["sign-in", () => <SignInPage />, "/sign-in"],
    ["register", () => <RegisterPage />, "/register"],
    ["forgot-password", () => <ForgotPasswordPage />, "/forgot-password"],
    ["reset-password (token)", () => <ResetPasswordPage />, "/reset-password?token=abc"],
    ["reset-password (no token)", () => <ResetPasswordPage />, "/reset-password"],
    ["activate", () => <ActivatePage />, "/activate?token=abc"],
    ["verify-email (no token)", () => <VerifyEmailPage />, "/verify-email"],
    ["change-password", () => <ChangePasswordPage />, "/change-password"],
  ];
  for (const [name, el, path] of cases) {
    it(`${name} has no axe violations`, async () => {
      const { container } = renderUi(el(), { path, api: fakeAuthApi({ me: async () => remediationMe("change_password") }) });
      await screen.findByRole("heading", { level: 1 });
      await expectNoAxeViolations(container);
    });
  }

  it("mfa challenge and enrolment have no axe violations", async () => {
    const api = fakeAuthApi({
      me: async () => remediationMe("mfa_challenge"),
      assuranceState: async () => ({ ...assurance, passkeyCount: 1 }),
      beginTotpEnrollment: async () => ({ secret: "JBSWY3DPEHPK3PXP", otpauthUri: "otpauth://totp/x", qrDataUrl: "data:image/png;base64,iVBORw0KGgo=" }),
    });
    const a = renderUi(<MfaChallengePage />, { path: "/mfa", api });
    await screen.findByRole("radiogroup");
    await expectNoAxeViolations(a.container);
    a.unmount();
    const b = renderUi(<MfaEnrolPage />, { path: "/mfa/enrol", api: { ...api, me: async () => remediationMe("enroll_mfa") } });
    await screen.findByText("JBSW Y3DP EHPK 3PXP");
    await expectNoAxeViolations(b.container);
  });
});

describe("sign-in behaviour", () => {
  it("shows one uniform, announced message for any credential failure (no account enumeration)", async () => {
    for (const domainCode of ["INVALID_CREDENTIALS", "ACCOUNT_LOCKED", "NOT_FOUND"]) {
      const err = Object.assign(new Error("server text that must not leak"), { data: { safe: { domainCode } } });
      const { unmount } = renderUi(<SignInPage />, { path: "/sign-in", api: fakeAuthApi({ signIn: async () => Promise.reject(err) }) });
      type(/^email/i, "who@example.test");
      type(/^password/i, "x");
      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
      expect(await screen.findByText(SIGN_IN_FAILED)).toBeInTheDocument();
      expect(document.body).not.toHaveTextContent("server text that must not leak");
      unmount();
    }
  });

  it("validates empty fields locally without calling the server", async () => {
    const signIn = vi.fn();
    renderUi(<SignInPage />, { path: "/sign-in", api: fakeAuthApi({ signIn }) });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByText(/enter your email and password/i)).toBeInTheDocument();
    expect(signIn).not.toHaveBeenCalled();
  });

  it("navigates to the next transition step returned by the server", async () => {
    const { location } = renderUi(<SignInPage />, {
      path: "/sign-in",
      api: fakeAuthApi({ signIn: async () => ({ nextStep: "mfa_challenge" }), me: async () => remediationMe("mfa_challenge") }),
    });
    type(/^email/i, "who@example.test");
    type(/^password/i, LONG_PASSWORD);
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(location.history?.at(-1)).toBe("/mfa"));
  });

  it("ignores an unsafe ?next= destination (open-redirect guard)", async () => {
    const me = remediationMe(null);
    const { location } = renderUi(<SignInPage />, {
      path: "/sign-in?next=//evil.example",
      api: fakeAuthApi({ signIn: async () => ({ nextStep: null }), me: async () => ({ ...me, state: "full" }) }),
    });
    type(/^email/i, "who@example.test");
    type(/^password/i, LONG_PASSWORD);
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(location.history?.at(-1)).toBe("/"));
  });

  it("forced change: names the temporary password, and a wrong one is reported on that field, not on the new password", async () => {
    const changePassword = vi.fn(async () => {
      throw Object.assign(new Error("denied"), {
        data: { safe: { domainCode: "VALIDATION", reasonCode: "CURRENT_PASSWORD_INCORRECT", safeMessage: "Your current password is incorrect." } },
      });
    });
    const { container } = renderUi(<ChangePasswordPage />, {
      path: "/change-password",
      api: fakeAuthApi({ me: async () => remediationMe("change_password"), changePassword }),
    });
    await screen.findByRole("heading", { level: 1 });
    expect(screen.queryByText(/haven't used here before/i)).not.toBeInTheDocument();
    const temporary = screen.getByLabelText(/^Temporary password/);
    expect(temporary).toHaveAttribute("autocomplete", "current-password");
    expect(temporary).toHaveAccessibleDescription(/just signed in with/i);
    // The sign-in name is present for password managers, and invisible to everyone else.
    await waitFor(() => expect(container.querySelector('input[autocomplete="username"]')).toHaveValue("avery@example.test"));
    expect(container.querySelector('input[autocomplete="username"]')).toHaveAttribute("aria-hidden", "true");
    type(/^Temporary password/, "a password saved for the old site");
    type(/^New password/, LONG_PASSWORD);
    fireEvent.click(screen.getByRole("button", { name: "Save and continue" }));
    await waitFor(() => expect(changePassword).toHaveBeenCalledWith({ currentPassword: "a password saved for the old site", newPassword: LONG_PASSWORD }));
    await waitFor(() => expect(temporary).toHaveAttribute("aria-invalid", "true"));
    expect(temporary).toHaveAccessibleDescription(/not the temporary password you signed in with/i);
    expect(screen.getByLabelText(/^New password/)).not.toHaveAttribute("aria-invalid", "true");
    await expectNoAxeViolations(container);
  });

  it("password show/hide toggle is a labelled button that flips the input type and allows paste", () => {
    renderUi(<SignInPage />, { path: "/sign-in" });
    const input = screen.getByLabelText(/^password/i);
    expect(input).toHaveAttribute("type", "password");
    expect(input).toHaveAttribute("autocomplete", "current-password");
    expect(input).not.toHaveAttribute("onpaste");
    fireEvent.click(screen.getByRole("button", { name: /show password/i }));
    expect(input).toHaveAttribute("type", "text");
  });

  it("offers a prominent New to ReadyPackets section with an outlined Create an account button link and one h1", () => {
    renderUi(<SignInPage />, { path: "/sign-in" });
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    const heading = screen.getByRole("heading", { level: 2, name: "New to ReadyPackets?" });
    expect(heading).toBeInTheDocument();
    const link = screen.getByRole("link", { name: "Create an account" });
    expect(link).toHaveAttribute("href", "/register");
    expect(link.className).toContain("w-full");
    expect(link.className).toContain("min-h-12");
    expect(link.className).toContain("border-action");
  });
});

describe("account recovery flows", () => {
  it("forgot-password returns the same accepted message and shows the preview link callout", async () => {
    renderUi(<ForgotPasswordPage />, { path: "/forgot-password", api: fakeAuthApi({ requestPasswordReset: async () => ({ accepted: true, previewLink: "/reset-password?token=t1" }) }) });
    type(/^email/i, "who@example.test");
    fireEvent.click(screen.getByRole("button", { name: /send reset link/i }));
    expect(await screen.findByRole("heading", { name: /check your email/i })).toBeInTheDocument();
    expect(screen.getByText(/a password reset link is on its way/i)).toBeInTheDocument();
    expect(screen.getByText(/preview environment/i)).toBeInTheDocument();
  });

  it("reset-password strips the token from the URL and rejects short passwords locally", async () => {
    const resetPassword = vi.fn(async () => ({ accepted: true as const }));
    window.history.replaceState(null, "", "/reset-password?token=secret-token");
    renderUi(<ResetPasswordPage />, { path: "/reset-password?token=secret-token", api: fakeAuthApi({ resetPassword }) });
    await waitFor(() => expect(window.location.search).not.toContain("secret-token"));
    type(/new password/i, "short");
    fireEvent.click(screen.getByRole("button", { name: /update password/i }));
    expect(await screen.findByText(/please choose a longer password/i)).toBeInTheDocument();
    expect(resetPassword).not.toHaveBeenCalled();
    type(/new password/i, LONG_PASSWORD);
    fireEvent.click(screen.getByRole("button", { name: /update password/i }));
    expect(await screen.findByRole("heading", { name: /password updated/i })).toBeInTheDocument();
    expect(resetPassword).toHaveBeenCalledWith({ token: "secret-token", password: LONG_PASSWORD });
  });

  it("verify-email calls the server exactly once per token", async () => {
    const verifyEmail = vi.fn(async () => ({ accepted: true as const }));
    renderUi(<VerifyEmailPage />, { path: "/verify-email?token=v1", api: fakeAuthApi({ verifyEmail }) });
    expect(await screen.findByRole("heading", { name: /email confirmed/i })).toBeInTheDocument();
    expect(verifyEmail).toHaveBeenCalledTimes(1);
  });

  it("verify-email verifies a token that arrives after mount (in-app link to the same route)", async () => {
    const verifyEmail = vi.fn(async (_: { token: string }) => ({ accepted: true as const }));
    const view = renderUi(<VerifyEmailPage />, { path: "/verify-email", api: fakeAuthApi({ verifyEmail }) });
    expect(await screen.findByRole("heading", { name: /confirm your email/i })).toBeInTheDocument();
    expect(verifyEmail).not.toHaveBeenCalled();
    act(() => view.location.navigate("/verify-email?token=late-token"));
    expect(await screen.findByRole("heading", { name: /email confirmed/i })).toBeInTheDocument();
    expect(verifyEmail).toHaveBeenCalledTimes(1);
    expect(verifyEmail).toHaveBeenCalledWith({ token: "late-token" });
  });

  it("verify-email offers Continue, not another link, once the signed-in account no longer needs confirming", async () => {
    const resendVerification = vi.fn(async () => ({ accepted: true as const }));
    renderUi(<VerifyEmailPage />, { path: "/verify-email", api: fakeAuthApi({ me: async () => remediationMe("enroll_mfa"), resendVerification }) });
    expect(await screen.findByRole("heading", { name: /email confirmed/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /send a new link/i })).not.toBeInTheDocument();
  });

  it("verify-email keeps the resend action while the signed-in account still needs confirming", async () => {
    renderUi(<VerifyEmailPage />, { path: "/verify-email", api: fakeAuthApi({ me: async () => remediationMe("verify_email") }) });
    expect(await screen.findByRole("button", { name: /send a new link/i })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /confirm your email/i })).toBeInTheDocument();
  });
});

describe("MFA", () => {
  it("challenge offers passkey only when the user has one", async () => {
    const api = fakeAuthApi({ me: async () => remediationMe("mfa_challenge"), assuranceState: async () => assurance });
    renderUi(<MfaChallengePage />, { path: "/mfa", api });
    await screen.findByRole("radio", { name: /authenticator app/i });
    expect(screen.queryByRole("radio", { name: /passkey/i })).not.toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /authenticator app/i })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /recovery code/i })).toBeInTheDocument();
  });

  it("enrolment → recovery codes shown once → explicit acknowledgment → continue", async () => {
    clearRecoveryBatch();
    const codes = ["AAAAA-BBBBB", "CCCCC-DDDDD"];
    let step: MeResult["nextStep"] = "enroll_mfa";
    const acknowledgeRecoveryCodes = vi.fn(async (_: { recoverySetId: string }) => {
      step = null;
      return { ok: true as const };
    });
    const api = fakeAuthApi({
      me: async () => remediationMe(step),
      beginTotpEnrollment: async () => ({ secret: "JBSWY3DPEHPK3PXP", otpauthUri: "otpauth://totp/x", qrDataUrl: "data:image/png;base64,iVBORw0KGgo=" }),
      confirmTotpEnrollment: async () => {
        step = "acknowledge_recovery_codes";
        return { recoveryCodes: codes, recoverySetId: "set-1" };
      },
      acknowledgeRecoveryCodes,
    });
    const { location } = renderUi(<MfaEnrolPage />, { path: "/mfa/enrol", api });
    await screen.findByAltText(/qr code/i);
    type(/6-digit code/i, "123 456");
    fireEvent.click(screen.getByRole("button", { name: /verify and continue/i }));
    const list = await screen.findByRole("list", { name: /recovery codes/i });
    expect(list).toHaveTextContent("AAAAA-BBBBB");
    // The page title changes to the codes stage: focus moves to it (not left on BODY).
    await waitFor(() => expect(screen.getByRole("heading", { level: 1, name: "Save your recovery codes" })).toHaveFocus());
    const cont = screen.getByRole("button", { name: "Continue" });
    expect(cont).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: /i have saved/i }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    });
    expect(acknowledgeRecoveryCodes).toHaveBeenCalledWith({ recoverySetId: "set-1" });
    await waitFor(() => expect(location.history?.at(-1)).toBe("/"));
  });

  it("increment 12: the shared enrolment panel works embedded (own h2, onComplete after the codes, no navigation)", async () => {
    clearRecoveryBatch();
    const onComplete = vi.fn(async () => {});
    let step: MeResult["nextStep"] = "enroll_mfa";
    const api = fakeAuthApi({
      me: async () => remediationMe(step),
      beginTotpEnrollment: async () => ({ secret: "JBSWY3DPEHPK3PXP", otpauthUri: "otpauth://totp/x", qrDataUrl: "data:image/png;base64,iVBORw0KGgo=" }),
      confirmTotpEnrollment: async () => {
        step = "acknowledge_recovery_codes";
        return { recoveryCodes: ["AAAAA-BBBBB"], recoverySetId: "set-2" };
      },
      acknowledgeRecoveryCodes: async () => ({ ok: true as const }),
    });
    const view = renderUi(<main><h1>Welcome</h1><MfaEnrolmentPanel onComplete={onComplete} showHeading /></main>, { path: "/welcome", api });
    expect(await screen.findByRole("heading", { level: 2, name: "Set up two-step verification" })).toBeInTheDocument();
    await screen.findByAltText(/qr code/i);
    await expectNoAxeViolations(view.container);
    type(/6-digit code/i, "123456");
    fireEvent.click(screen.getByRole("button", { name: /verify and continue/i }));
    expect(await screen.findByRole("heading", { level: 2, name: "Save your recovery codes" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: /i have saved/i }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    });
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(view.location.history?.at(-1) ?? "/welcome").toBe("/welcome");
    view.unmount();
  });

  it("shows a new QR code and says why when the authenticator setup has expired or was replaced", async () => {
    clearRecoveryBatch();
    for (const [reasonCode, opening] of [
      ["TOTP_SETUP_EXPIRED", /^That setup expired, so a new QR code is shown\./],
      ["TOTP_SETUP_REPLACED", /^A newer setup was started from another sign-in, so a new QR code is shown\./],
    ] as const) {
      const secrets = ["JBSWY3DPEHPK3PXP", "KRSXG5CTMVRXEZLU"];
      const beginTotpEnrollment = vi.fn(async () => ({ secret: secrets.shift()!, otpauthUri: "otpauth://totp/x", qrDataUrl: "data:image/png;base64,iVBORw0KGgo=" }));
      const stale = Object.assign(new Error("server text that must not leak"), {
        data: { safe: { domainCode: "CONFLICT", reasonCode, safeMessage: "Start the setup again." } },
      });
      const api = fakeAuthApi({
        me: async () => remediationMe("enroll_mfa"),
        beginTotpEnrollment,
        confirmTotpEnrollment: async () => Promise.reject(stale),
      });
      const view = renderUi(<MfaEnrolPage />, { path: "/mfa/enrol", api });
      await screen.findByText("JBSW Y3DP EHPK 3PXP");
      expect(screen.getByText(/work for 10 minutes/)).toBeInTheDocument();
      type(/6-digit code/i, "123456");
      fireEvent.click(screen.getByRole("button", { name: /verify and continue/i }));
      expect(await screen.findByText("KRSX G5CT MVRX EZLU")).toBeInTheDocument();
      expect(screen.queryByText("JBSW Y3DP EHPK 3PXP")).not.toBeInTheDocument();
      const alert = await screen.findByText(opening);
      expect(alert).toHaveTextContent("Remove the earlier ReadyPackets entry from your authenticator app");
      await waitFor(() => expect(alert.closest("[tabindex]") ?? alert).toHaveFocus());
      expect(screen.getByLabelText(/6-digit code/i)).toHaveValue("");
      expect(beginTotpEnrollment).toHaveBeenCalledTimes(2);
      expect(document.body).not.toHaveTextContent("server text that must not leak");
      await expectNoAxeViolations(view.container);
      view.unmount();
    }
  });

  it("never calls beginTotpEnrollment again after confirmation (remount with a staged batch or TOTP already set)", async () => {
    clearRecoveryBatch();
    let step: MeResult["nextStep"] = "enroll_mfa";
    const beginTotpEnrollment = vi.fn(async () => ({ secret: "JBSWY3DPEHPK3PXP", otpauthUri: "otpauth://totp/x", qrDataUrl: "data:image/png;base64,iVBORw0KGgo=" }));
    const api = fakeAuthApi({
      me: async () => remediationMe(step),
      beginTotpEnrollment,
      confirmTotpEnrollment: async () => {
        step = "acknowledge_recovery_codes";
        return { recoveryCodes: ["AAAAA-BBBBB"], recoverySetId: "set-1" };
      },
    });
    const first = renderUi(<MfaEnrolPage />, { path: "/mfa/enrol", api });
    await screen.findByAltText(/qr code/i);
    type(/6-digit code/i, "123456");
    fireEvent.click(screen.getByRole("button", { name: /verify and continue/i }));
    await screen.findByRole("list", { name: /recovery codes/i });
    first.unmount();
    // Remount (as after the session refresh) while the batch is staged.
    const second = renderUi(<MfaEnrolPage />, { path: "/mfa/enrol", api });
    await screen.findByRole("list", { name: /recovery codes/i });
    second.unmount();
    // Batch gone, but the session says TOTP is already set.
    clearRecoveryBatch();
    const third = renderUi(<MfaEnrolPage />, { path: "/mfa/enrol", api });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    third.unmount();
    expect(beginTotpEnrollment).toHaveBeenCalledTimes(1);
  });

  it("recovers cleanly when identity.me fails after acknowledging recovery codes during enrolment", async () => {
    clearRecoveryBatch();
    let step: MeResult["nextStep"] = "enroll_mfa";
    let failMeOnce = false;
    const beginTotpEnrollment = vi.fn(async () => ({ secret: "JBSWY3DPEHPK3PXP", otpauthUri: "otpauth://totp/x", qrDataUrl: "data:image/png;base64,iVBORw0KGgo=" }));
    const acknowledgeRecoveryCodes = vi.fn(async () => {
      step = null;
      failMeOnce = true;
      return { ok: true as const };
    });
    const me = vi.fn(async () => {
      if (failMeOnce) {
        failMeOnce = false;
        throw new Error("Temporary network error");
      }
      return remediationMe(step);
    });
    const api = fakeAuthApi({
      me,
      beginTotpEnrollment,
      confirmTotpEnrollment: async () => {
        step = "acknowledge_recovery_codes";
        return { recoveryCodes: ["AAAAA-BBBBB", "CCCCC-DDDDD"], recoverySetId: "set-1" };
      },
      acknowledgeRecoveryCodes,
    });
    const view = renderUi(<MfaEnrolPage />, { path: "/mfa/enrol", api });
    await screen.findByAltText(/qr code/i);
    type(/6-digit code/i, "123456");
    fireEvent.click(screen.getByRole("button", { name: /verify and continue/i }));
    await screen.findByText("AAAAA-BBBBB");
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /^continue$/i }));

    const retryButton = await screen.findByRole("button", { name: /^retry$/i });
    const message = screen.getByText(/saved as acknowledged/i);
    expect(message.closest('[role="alert"]')).toBeInTheDocument();
    await waitFor(() => expect(message.closest("[tabindex]") ?? message).toHaveFocus());
    expect(screen.queryByText("AAAAA-BBBBB")).not.toBeInTheDocument();
    expect(screen.queryByAltText(/qr code/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /get new recovery codes/i })).not.toBeInTheDocument();
    expect(view.location.history?.at(-1)).toBe("/mfa/enrol");
    expect(beginTotpEnrollment).toHaveBeenCalledTimes(1);
    expect(acknowledgeRecoveryCodes).toHaveBeenCalledTimes(1);

    fireEvent.click(retryButton);
    await waitFor(() => expect(view.location.history?.at(-1)).toBe("/"));
    expect(acknowledgeRecoveryCodes).toHaveBeenCalledTimes(1);
    expect(beginTotpEnrollment).toHaveBeenCalledTimes(1);
  });

  it("retries session refresh after recovery-code acknowledgment and follows a subsequent step (complete_onboarding)", async () => {
    clearRecoveryBatch();
    stageRecoveryBatch({ recoveryCodes: ["EEEEE-FFFFF", "GGGGG-HHHHH"], recoverySetId: "set-2" });
    let step: MeResult["nextStep"] = "acknowledge_recovery_codes";
    let failMeOnce = false;
    const acknowledgeRecoveryCodes = vi.fn(async () => {
      step = "complete_onboarding";
      failMeOnce = true;
      return { ok: true as const };
    });
    const me = vi.fn(async () => {
      if (failMeOnce) {
        failMeOnce = false;
        throw new Error("Service unavailable");
      }
      return remediationMe(step);
    });
    const api = fakeAuthApi({ me, acknowledgeRecoveryCodes, assuranceState: async () => assurance });
    const view = renderUi(<RecoveryCodesPage />, { path: "/mfa/recovery-codes", api });
    await screen.findByText("EEEEE-FFFFF");
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /^continue$/i }));

    const retryButton = await screen.findByRole("button", { name: /^retry$/i });
    const message = screen.getByText(/saved as acknowledged/i);
    expect(message.closest('[role="alert"]')).toBeInTheDocument();
    await waitFor(() => expect(message.closest("[tabindex]") ?? message).toHaveFocus());
    expect(screen.queryByText("EEEEE-FFFFF")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /get new recovery codes/i })).not.toBeInTheDocument();
    expect(view.location.history?.at(-1)).toBe("/mfa/recovery-codes");

    fireEvent.click(retryButton);
    await waitFor(() => expect(view.location.history?.at(-1)).toBe("/welcome"));
    expect(acknowledgeRecoveryCodes).toHaveBeenCalledTimes(1);
  });

  it("redirects to /sign-in when identity.me returns UNAUTHENTICATED after acknowledgment", async () => {
    clearRecoveryBatch();
    stageRecoveryBatch({ recoveryCodes: ["IIIII-JJJJJ"], recoverySetId: "set-3" });
    let expired = false;
    const api = fakeAuthApi({
      me: async () => {
        if (expired) {
          throw { data: { code: "UNAUTHORIZED", httpStatus: 401, safe: { domainCode: "UNAUTHENTICATED", safeMessage: "Session expired." } } };
        }
        return remediationMe("acknowledge_recovery_codes");
      },
      acknowledgeRecoveryCodes: async () => {
        expired = true;
        return { ok: true as const };
      },
    });
    const view = renderUi(<RecoveryCodesPage />, { path: "/mfa/recovery-codes", api });
    await screen.findByText("IIIII-JJJJJ");
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /^continue$/i }));

    await waitFor(() => expect(view.location.history?.at(-1)).toBe("/sign-in"));
    expect(screen.queryByRole("button", { name: /^retry$/i })).not.toBeInTheDocument();
  });

  it("shows Retry on MfaChallengePage when identity.me fails after verification, without re-submitting the factor", async () => {
    let step: MeResult["nextStep"] = "mfa_challenge";
    let failMeOnce = false;
    const challenge = vi.fn(async () => {
      step = null;
      failMeOnce = true;
      return { ok: true as const };
    });
    const api = fakeAuthApi({
      me: async () => {
        if (failMeOnce) {
          failMeOnce = false;
          throw new Error("Gateway timeout");
        }
        return remediationMe(step);
      },
      assuranceState: async () => ({ ...assurance, factors: [{ kind: "totp", label: "Authenticator" }] }),
      challenge,
    });
    const view = renderUi(<MfaChallengePage />, { path: "/mfa/challenge", api });
    await screen.findByLabelText(/6-digit code/i);
    type(/6-digit code/i, "123456");
    fireEvent.click(screen.getByRole("button", { name: /^verify$/i }));

    const retryButton = await screen.findByRole("button", { name: /^retry$/i });
    const message = screen.getByText(/verification succeeded/i);
    expect(message.closest('[role="alert"]')).toBeInTheDocument();
    await waitFor(() => expect(message.closest("[tabindex]") ?? message).toHaveFocus());
    expect(view.location.history?.at(-1)).toBe("/mfa/challenge");
    expect(challenge).toHaveBeenCalledTimes(1);

    fireEvent.click(retryButton);
    await waitFor(() => expect(view.location.history?.at(-1)).toBe("/"));
    expect(challenge).toHaveBeenCalledTimes(1);
  });

  it("recovery-codes page without a staged batch asks to verify for a reissue", async () => {
    clearRecoveryBatch();
    renderUi(<RecoveryCodesPage />, { path: "/mfa/recovery-codes", api: fakeAuthApi({ assuranceState: async () => assurance }) });
    expect(await screen.findByRole("heading", { name: /get new recovery codes/i })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: /issue new codes/i })).toBeInTheDocument();
  });

  it("helpers format the setup key and the downloadable text file", () => {
    expect(groupKey("JBSWY3DPEHPK3PXP")).toBe("JBSW Y3DP EHPK 3PXP");
    const text = recoveryCodesText(["A", "B"], new Date("2026-01-01T00:00:00Z"));
    expect(text).toContain("2026-01-01T00:00:00.000Z");
    expect(text.split("\n")).toEqual(expect.arrayContaining(["A", "B"]));
  });
});

describe("register — D1 names and D4 optional billing (increment 08)", () => {
  const fillBasics = () => {
    type(/^First name/, "  Zeus ");
    type(/^Last name/, "Greene");
    type(/^Email/, "zeus@example.test");
    type(/^Password/, LONG_PASSWORD);
    fireEvent.click(screen.getByRole("checkbox"));
  };

  it("asks for first, last and preferred name with the right autocomplete tokens; billing is collapsed", async () => {
    renderUi(<RegisterPage />, { path: "/register", api: fakeAuthApi({}) });
    await screen.findByRole("heading", { level: 1 });
    expect(screen.getByLabelText(/^First name/)).toHaveAttribute("autocomplete", "given-name");
    expect(screen.getByLabelText(/^Last name/)).toHaveAttribute("autocomplete", "family-name");
    expect(screen.getByLabelText(/^Preferred name \(optional\)/)).toHaveAttribute("autocomplete", "nickname");
    const toggle = screen.getByRole("button", { name: BILLING_DISCLOSURE_LABEL });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("group", { name: BILLING_DISCLOSURE_LABEL })).toBeNull();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("group", { name: BILLING_DISCLOSURE_LABEL })).toBeVisible();
  });

  it("sends trimmed name parts and no billing when the section is left empty", async () => {
    const register = vi.fn(async () => ({ accepted: true as const }));
    renderUi(<RegisterPage />, { path: "/register", api: fakeAuthApi({ register }) });
    await screen.findByRole("heading", { level: 1 });
    fillBasics();
    fireEvent.click(screen.getByRole("button", { name: "Create account" }));
    await screen.findByRole("heading", { name: /check your email/i });
    expect(register).toHaveBeenCalledWith({ firstName: "Zeus", lastName: "Greene", preferredName: null, email: "zeus@example.test", password: LONG_PASSWORD });
  });

  it("partly filled billing must be complete: the section opens with errors and nothing is sent", async () => {
    const register = vi.fn(async () => ({ accepted: true as const }));
    renderUi(<RegisterPage />, { path: "/register", api: fakeAuthApi({ register }) });
    await screen.findByRole("heading", { level: 1 });
    fillBasics();
    const toggle = screen.getByRole("button", { name: BILLING_DISCLOSURE_LABEL });
    fireEvent.click(toggle);
    fireEvent.change(document.getElementById("register-billing-city")!, { target: { value: "Testville" } });
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: "Create account" }));
    await waitFor(() => expect(toggle).toHaveAttribute("aria-expanded", "true"));
    expect(register).not.toHaveBeenCalled();
    expect(document.getElementById("register-billing-fullName")).toHaveAttribute("aria-invalid", "true");
  });

  it("every failed submit moves focus back to the error summary; success focuses the new heading", async () => {
    const register = vi.fn(async () => ({ accepted: true as const }));
    renderUi(<RegisterPage />, { path: "/register", api: fakeAuthApi({ register }) });
    await screen.findByRole("heading", { level: 1 });
    const submit = screen.getByRole("button", { name: "Create account" });
    fireEvent.click(submit);
    const summary = await screen.findByText("Please fix the highlighted fields.");
    await waitFor(() => expect(summary.closest("[tabindex='-1']")).toHaveFocus());
    submit.focus();
    type(/^First name/, "Zeus");
    fireEvent.click(submit);
    await waitFor(() => expect(summary.closest("[tabindex='-1']")).toHaveFocus());
    fillBasics();
    fireEvent.click(submit);
    const heading = await screen.findByRole("heading", { level: 1, name: /check your email/i });
    await waitFor(() => expect(heading).toHaveFocus());
  });

  it("missing first or last name is reported on the field", async () => {
    const register = vi.fn(async () => ({ accepted: true as const }));
    renderUi(<RegisterPage />, { path: "/register", api: fakeAuthApi({ register }) });
    await screen.findByRole("heading", { level: 1 });
    fireEvent.click(screen.getByRole("button", { name: "Create account" }));
    await waitFor(() => expect(screen.getByLabelText(/^First name/)).toHaveAttribute("aria-invalid", "true"));
    expect(screen.getByLabelText(/^Last name/)).toHaveAttribute("aria-invalid", "true");
    expect(register).not.toHaveBeenCalled();
  });

  pageA11y("Register with billing expanded", async () => {
    document.title = "Create your account · ReadyPackets";
    renderUi(<main><RegisterPage /></main>, { path: "/register", api: fakeAuthApi({}) });
    await screen.findByRole("heading", { level: 1 });
    fireEvent.click(screen.getByRole("button", { name: BILLING_DISCLOSURE_LABEL }));
    expect(screen.getByRole("group", { name: BILLING_DISCLOSURE_LABEL })).toBeVisible();
  });
});
