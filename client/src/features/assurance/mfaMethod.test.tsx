import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
  PROMOTION_NO_AUTHENTICATOR_MESSAGE,
  PROMOTION_USED_EMAIL_CODES_MESSAGE,
  STRONG_VERIFICATION_REQUIRED_MESSAGE,
  selfChangeRefusalMessage,
} from "@/lib/mfaMethod";
import { promotionRefusalMessage } from "@/features/identity/pages/StaffPage";
import type { StepUpApi } from "@/ui";
import { expectNoAxeViolations, renderUi } from "@/ui/testing";
import { VerificationMethodDialog, type AdminMfaMethodInfo } from "./components/VerificationMethodDialog";
import { CredentialAdmin, type CredentialsActions } from "./pages/CredentialsTab";
import { SecuritySettings, type SecurityActions, type SecurityState } from "./pages/SecurityPage";

const noopStepUp: StepUpApi = {
  run: async (action) => action(),
  request: async () => true,
};

const baseSecurityActions: SecurityActions = {
  beginTotp: vi.fn(async () => ({ secret: "JBSWY3DPEHPK3PXP", otpauthUri: "otpauth://totp/x", qrDataUrl: "data:image/png;base64,iVBORw0KGgo=" })),
  confirmTotp: vi.fn(async () => ({ recoveryCodes: ["AAAA-BBBB"], recoverySetId: "set-1" })),
  disableTotp: vi.fn(async () => ({ ok: true })),
  regenerate: vi.fn(async () => ({ recoveryCodes: ["CCCC-DDDD"], recoverySetId: "set-2" })),
  acknowledge: vi.fn(async () => ({ ok: true })),
  beginPasskey: vi.fn(async () => ({ challengeId: "c1", options: {} as never })),
  finishPasskey: vi.fn(async () => ({ ok: true })),
  renamePasskey: vi.fn(async () => ({ ok: true })),
  removePasskey: vi.fn(async () => ({ ok: true })),
};

const baseInfo: AdminMfaMethodInfo = {
  method: "authenticator",
  effectiveMethod: "authenticator",
  role: "customer",
  external: false,
  emailVerified: true,
  mailReady: true,
  totpEnrolled: true,
  passkeyCount: 0,
  self: false,
  emailMethodsAllowed: true,
};

describe("Increment 17 — SecurityPage verification method states", () => {
  it("hides authenticator, passkey, and recovery code cards for email-only accounts and shows read-only method card", async () => {
    const state: SecurityState = {
      mfaEnrolled: false,
      strongFactorEnrolled: false,
      totpEnrolled: false,
      passkeyCount: 0,
      recoveryCodesAcknowledged: false,
      recoveryCodesPending: false,
      recoveryCodesRemaining: 0,
      method: "email",
      emailCodeAvailable: true,
      emailCodeUnavailableReason: null,
      sessionProof: { mfa: "email", stepUp: null },
      pending: null,
      selfChange: { allowed: false, reason: "SETTING_OFF", maskedEmail: null, options: [] },
    };
    const { container } = renderUi(
      <SecuritySettings
        state={state}
        passkeys={[]}
        actions={baseSecurityActions}
        stepUp={noopStepUp}
        refresh={vi.fn()}
        passkeysSupported
        onUnacknowledgedExit={vi.fn()}
      />,
    );

    expect(screen.getByText("Sign-in verification")).toBeInTheDocument();
    expect(screen.getByText("Set by your administrator.")).toBeInTheDocument();
    expect(screen.getByText("E-mail code")).toBeInTheDocument();
    expect(screen.getByText(/authenticator apps and passkeys are not enabled/i)).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Authenticator app" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Passkeys" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Recovery codes" })).not.toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("allows removing the last authenticator app for 'both' accounts and hides recovery codes for email-verified sessions", async () => {
    const state: SecurityState = {
      mfaEnrolled: true,
      strongFactorEnrolled: true,
      totpEnrolled: true,
      passkeyCount: 0,
      recoveryCodesAcknowledged: true,
      recoveryCodesPending: false,
      recoveryCodesRemaining: 10,
      method: "both",
      emailCodeAvailable: true,
      emailCodeUnavailableReason: null,
      sessionProof: { mfa: "email", stepUp: null },
      pending: null,
      selfChange: { allowed: false, reason: "SETTING_OFF", maskedEmail: null, options: [] },
    };
    const { container } = renderUi(
      <SecuritySettings
        state={state}
        passkeys={[]}
        actions={baseSecurityActions}
        stepUp={noopStepUp}
        refresh={vi.fn()}
        passkeysSupported
        onUnacknowledgedExit={vi.fn()}
      />,
    );

    const removeBtn = screen.getByRole("button", { name: "Remove authenticator app" });
    expect(removeBtn).not.toBeDisabled();
    expect(screen.getByText(/e-mail codes will still work/i)).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Recovery codes" })).not.toBeInTheDocument();
    await expectNoAxeViolations(container);
  });
});

describe("Increment 17 — VerificationMethodDialog & CredentialsTab", () => {
  it("shows staff target warning including verbatim never-admin sentence and readiness problems before submit", async () => {
    const onSave = vi.fn(async () => ({ ok: true }));
    const { container } = renderUi(
      <VerificationMethodDialog
        open
        onOpenChange={vi.fn()}
        accountName="Zeus Greene"
        info={{ ...baseInfo, role: "staff", emailVerified: false, mailReady: false }}
        stepUp={noopStepUp}
        onSave={onSave}
        onSaved={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("radio", { name: /^E-mail code/ }));
    expect(screen.getByText(/This account can then never be made an administrator\./)).toBeInTheDocument();
    expect(screen.getByText(/e-mail address is not verified yet/i)).toBeInTheDocument();
    expect(screen.getByText(/Outgoing e-mail delivery is not ready/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save verification method" })).toBeDisabled();
    await expectNoAxeViolations(container);
  });

  it("shows plain-language server refusal for STRONG_VERIFICATION_REQUIRED", async () => {
    const onSave = vi.fn(async () => {
      throw Object.assign(new Error("denied"), {
        data: { safe: { domainCode: "FORBIDDEN", reasonCode: "STRONG_VERIFICATION_REQUIRED", safeMessage: "raw" } },
      });
    });
    renderUi(
      <VerificationMethodDialog
        open
        onOpenChange={vi.fn()}
        accountName="Zeus Greene"
        info={baseInfo}
        stepUp={noopStepUp}
        onSave={onSave}
        onSaved={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("radio", { name: /Authenticator app or e-mail code/i }));
    fireEvent.click(screen.getByRole("button", { name: "Save verification method" }));

    expect(await screen.findByText(STRONG_VERIFICATION_REQUIRED_MESSAGE)).toBeInTheDocument();
    await waitFor(() => expect(onSave).toHaveBeenCalledWith("both"));
  });

  it("CredentialAdmin shows administrator rule, external rule, and hides card for self", () => {
    const actions = { setCredential: vi.fn(), resetMfa: vi.fn(), setMfaMethod: vi.fn() };
    const first = renderUi(
      <CredentialAdmin
        customerId="c-admin"
        stepUp={noopStepUp}
        actions={actions}
        email={{ state: "ready" }}
        mfaInfo={{ ...baseInfo, role: "admin" }}
      />,
    );
    expect(screen.getByText("Administrators always use an authenticator app or passkey.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Change" })).not.toBeInTheDocument();
    first.unmount();

    renderUi(
      <CredentialAdmin
        customerId="c-self"
        stepUp={noopStepUp}
        actions={actions}
        email={{ state: "ready" }}
        mfaInfo={{ ...baseInfo, self: true }}
      />,
    );
    expect(screen.queryByRole("heading", { name: "Verification method" })).not.toBeInTheDocument();
  });

  it("maps PROMOTION_REQUIRES_AUTHENTICATOR reasons to exact plain-language messages", () => {
    const usedEmailErr = {
      data: { safe: { domainCode: "CONFLICT", reasonCode: "PROMOTION_REQUIRES_AUTHENTICATOR", details: { reason: "used_email_codes" } } },
    };
    const noAuthErr = {
      data: { safe: { domainCode: "CONFLICT", reasonCode: "PROMOTION_REQUIRES_AUTHENTICATOR", details: { reason: "no_authenticator" } } },
    };
    expect(promotionRefusalMessage(usedEmailErr)).toBe(PROMOTION_USED_EMAIL_CODES_MESSAGE);
    expect(promotionRefusalMessage(noAuthErr)).toBe(PROMOTION_NO_AUTHENTICATOR_MESSAGE);
  });

  describe("Increment 23: customer self-change on SecurityPage and admin CredentialsTab status", () => {
    it("hides self-change controls for SETTING_OFF and shows short explanation for other disallowed reasons", async () => {
      const base: SecurityState = {
        mfaEnrolled: true,
        strongFactorEnrolled: true,
        totpEnrolled: true,
        passkeyCount: 0,
        recoveryCodesAcknowledged: true,
        recoveryCodesPending: false,
        recoveryCodesRemaining: 10,
        method: "authenticator",
        emailCodeAvailable: true,
        emailCodeUnavailableReason: null,
        sessionProof: { mfa: "strong", stepUp: null },
        pending: null,
        selfChange: { allowed: false, reason: "SETTING_OFF", maskedEmail: null, options: [] },
      };
      const view = renderUi(
        <SecuritySettings
          state={base}
          passkeys={[]}
          actions={baseSecurityActions}
          stepUp={noopStepUp}
          refresh={vi.fn()}
          passkeysSupported
          onUnacknowledgedExit={vi.fn()}
        />,
      );
      expect(screen.queryByRole("group", { name: "Switch to a different method" })).not.toBeInTheDocument();
      expect(screen.queryByText(/Only customer accounts/i)).not.toBeInTheDocument();
      view.unmount();

      renderUi(
        <SecuritySettings
          state={{
            ...base,
            selfChange: { allowed: false, reason: "NOT_A_CUSTOMER", maskedEmail: null, options: [] },
          }}
          passkeys={[]}
          actions={baseSecurityActions}
          stepUp={noopStepUp}
          refresh={vi.fn()}
          passkeysSupported
          onUnacknowledgedExit={vi.fn()}
        />,
      );
      expect(screen.getByText(/Only customer accounts can change their own sign-in verification method/i)).toBeInTheDocument();
    });

    it("warns before moving to e-mail only, offers safer both alternative, proves via e-mail code, and passes axe", async () => {
      const user = userEvent.setup();
      const beginChange = vi.fn().mockResolvedValue({
        ok: true as const,
        method: "email" as const,
        committed: false,
        needsProof: "email" as const,
        sessionsRevoked: 0,
      });
      const cancelChange = vi.fn().mockResolvedValue({ ok: true });
      const commitChange = vi.fn().mockResolvedValue({ ok: true });
      const sendMethodChangeCode = vi.fn().mockResolvedValue({
        sent: true as const,
        expiresInSeconds: 600,
        resendAfterSeconds: 60,
      });
      const refresh = vi.fn();

      const state: SecurityState = {
        mfaEnrolled: true,
        strongFactorEnrolled: true,
        totpEnrolled: true,
        passkeyCount: 1,
        recoveryCodesAcknowledged: true,
        recoveryCodesPending: false,
        recoveryCodesRemaining: 10,
        method: "authenticator",
        emailCodeAvailable: true,
        emailCodeUnavailableReason: null,
        sessionProof: { mfa: "strong", stepUp: null },
        pending: null,
        selfChange: {
          allowed: true,
          reason: null,
          maskedEmail: "a***@example.test",
          options: [
            {
              method: "authenticator",
              current: true,
              available: false,
              unavailableReason: null,
              availableAt: null,
              removesFactors: false,
              needsProof: null,
              stepUp: "strong",
            },
            {
              method: "email",
              current: false,
              available: true,
              unavailableReason: null,
              availableAt: null,
              removesFactors: true,
              needsProof: "email",
              stepUp: "strong",
            },
            {
              method: "both",
              current: false,
              available: true,
              unavailableReason: null,
              availableAt: null,
              removesFactors: false,
              needsProof: "email",
              stepUp: "strong",
            },
          ],
        },
      };

      const { container } = renderUi(
        <SecuritySettings
          state={state}
          passkeys={[]}
          actions={{
            ...baseSecurityActions,
            selfChange: {
              beginChange,
              cancelChange,
              commitChange,
              sendMethodChangeCode,
              beginTotp: baseSecurityActions.beginTotp,
              confirmTotp: baseSecurityActions.confirmTotp,
            },
          }}
          stepUp={noopStepUp}
          refresh={refresh}
          passkeysSupported
          onUnacknowledgedExit={vi.fn()}
        />,
      );

      await user.click(screen.getByRole("radio", { name: /^E-mail code/i }));
      expect(
        screen.getByText(
          /Your authenticator app, passkeys and recovery codes will be removed\. You will sign in with a code sent to/i,
        ),
      ).toBeInTheDocument();
      expect(screen.getByText("a***@example.test")).toBeInTheDocument();
      const saferBtn = screen.getByRole("button", { name: "Keep your app and add e-mail codes" });
      await expectNoAxeViolations(container);

      // Clicking the safer alternative switches selection to "both", then switch back to "email" to test downgrade proof.
      await user.click(saferBtn);
      expect(screen.getByRole("radio", { name: /Authenticator app or e-mail code/i })).toBeChecked();
      await user.click(screen.getByRole("radio", { name: /^E-mail code/i }));
      await user.click(screen.getByRole("button", { name: "Switch to E-mail code" }));

      expect(beginChange).toHaveBeenCalledWith("email");
      await screen.findByRole("heading", { name: "Verify your e-mail code to finish switching" });

      await user.click(screen.getByRole("button", { name: "Send code" }));
      expect(sendMethodChangeCode).toHaveBeenCalledTimes(1);

      await user.click(screen.getByRole("button", { name: "Verify and switch" }));
      const codeInput = screen.getByLabelText(/6-digit code/i);
      expect(codeInput).toHaveAttribute("aria-invalid", "true");
      expect(codeInput).toHaveAccessibleDescription(/Enter the 6-digit code sent to your e-mail\./i);

      await user.type(codeInput, "123456");
      await user.click(screen.getByRole("button", { name: "Verify and switch" }));

      expect(commitChange).toHaveBeenCalledWith("123456");
      expect(
        await screen.findByText(/Your other devices were signed out and a security notice was sent to your e-mail address\./i),
      ).toBeInTheDocument();
      expect(refresh).toHaveBeenCalled();
    });

    it("supports TOTP proof with Cancel calling cancelMfaMethodChange, cooling/limit availableAt, and immediate both->authenticator", async () => {
      const user = userEvent.setup();
      const beginChange = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true as const,
          method: "authenticator" as const,
          committed: false,
          needsProof: "totp" as const,
          sessionsRevoked: 0,
        })
        .mockResolvedValueOnce({
          ok: true as const,
          method: "authenticator" as const,
          committed: true,
          needsProof: null,
          sessionsRevoked: 1,
        });
      const cancelChange = vi.fn().mockResolvedValue({ ok: true });
      const commitChange = vi.fn().mockResolvedValue({ ok: true });
      const beginTotp = vi.fn().mockResolvedValue({
        secret: "JBSWY3DPEHPK3PXP",
        otpauthUri: "otpauth://totp/ReadyPackets:alex@example.test?secret=JBSWY3DPEHPK3PXP",
        qrDataUrl: "data:image/png;base64,iVBORw0KGgo=",
      });

      const coolingView = renderUi(
        <SecuritySettings
          state={{
            mfaEnrolled: false,
            strongFactorEnrolled: false,
            totpEnrolled: false,
            passkeyCount: 0,
            recoveryCodesAcknowledged: true,
            recoveryCodesPending: false,
            recoveryCodesRemaining: 0,
            method: "email",
            emailCodeAvailable: true,
            emailCodeUnavailableReason: null,
            sessionProof: { mfa: "email", stepUp: null },
            pending: null,
            selfChange: {
              allowed: true,
              reason: null,
              maskedEmail: "a***@example.test",
              options: [
                {
                  method: "authenticator",
                  current: false,
                  available: true,
                  unavailableReason: null,
                  availableAt: null,
                  removesFactors: false,
                  needsProof: "totp",
                  stepUp: "any",
                },
                {
                  method: "both",
                  current: false,
                  available: false,
                  unavailableReason: "COOLING",
                  availableAt: "2026-12-22T15:30:00.000Z",
                  removesFactors: false,
                  needsProof: "totp",
                  stepUp: "any",
                },
              ],
            },
          }}
          passkeys={[]}
          actions={{
            ...baseSecurityActions,
            selfChange: {
              beginChange,
              cancelChange,
              commitChange,
              sendMethodChangeCode: vi.fn(),
              beginTotp,
              confirmTotp: baseSecurityActions.confirmTotp,
            },
          }}
          stepUp={noopStepUp}
          refresh={vi.fn()}
          passkeysSupported
          onUnacknowledgedExit={vi.fn()}
        />,
      );

      expect(screen.getByRole("radio", { name: /Authenticator app or e-mail code/i })).toBeDisabled();
      expect(screen.getByText(/You can switch after/i)).toBeInTheDocument();

      await user.click(screen.getByRole("radio", { name: /Authenticator app \(QR code\)/i }));
      await user.click(screen.getByRole("button", { name: "Switch to Authenticator app (QR code)" }));
      expect(beginChange).toHaveBeenCalledWith("authenticator");
      expect(beginTotp).toHaveBeenCalledTimes(1);
      await screen.findByRole("heading", { name: "Set up your authenticator app to finish switching" });

      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(cancelChange).toHaveBeenCalledTimes(1);
      coolingView.unmount();

      // Immediate both -> authenticator (needsProof: null)
      renderUi(
        <SecuritySettings
          state={{
            mfaEnrolled: true,
            strongFactorEnrolled: true,
            totpEnrolled: true,
            passkeyCount: 0,
            recoveryCodesAcknowledged: true,
            recoveryCodesPending: false,
            recoveryCodesRemaining: 10,
            method: "both",
            emailCodeAvailable: true,
            emailCodeUnavailableReason: null,
            sessionProof: { mfa: "strong", stepUp: null },
            pending: null,
            selfChange: {
              allowed: true,
              reason: null,
              maskedEmail: "a***@example.test",
              options: [
                {
                  method: "authenticator",
                  current: false,
                  available: true,
                  unavailableReason: null,
                  availableAt: null,
                  removesFactors: false,
                  needsProof: null,
                  stepUp: "strong_or_recovery",
                },
              ],
            },
          }}
          passkeys={[]}
          actions={{
            ...baseSecurityActions,
            selfChange: {
              beginChange,
              cancelChange,
              commitChange,
              sendMethodChangeCode: vi.fn(),
              beginTotp,
              confirmTotp: baseSecurityActions.confirmTotp,
            },
          }}
          stepUp={noopStepUp}
          refresh={vi.fn()}
          passkeysSupported
          onUnacknowledgedExit={vi.fn()}
        />,
      );

      await user.click(screen.getByRole("radio", { name: /Authenticator app \(QR code\)/i }));
      await user.click(screen.getByRole("button", { name: "Switch to Authenticator app (QR code)" }));
      expect(commitChange).not.toHaveBeenCalled();
      expect(
        await screen.findByText(/Your other devices were signed out and a security notice was sent to your e-mail address\./i),
      ).toBeInTheDocument();
    });

    it("shows waiting-to-choose status and last change on admin CredentialsTab and passes axe", async () => {
      const actions: CredentialsActions = {
        setCredential: vi.fn(),
        resetMfa: vi.fn(),
        setMfaMethod: vi.fn().mockResolvedValue({ ok: true }),
      };
      const { container } = renderUi(
        <CredentialAdmin
          customerId="c-waiting"
          stepUp={noopStepUp}
          actions={actions}
          email={{ state: "ready" }}
          mfaInfo={{
            ...baseInfo,
            choicePending: true,
            lastChange: { at: "2026-12-21T18:00:00.000Z", source: "self_service" },
          }}
        />,
      );
      expect(screen.getByText("Waiting for the customer to choose at next sign-in")).toBeInTheDocument();
      expect(screen.getByText(/Last changed/i)).toBeInTheDocument();
      expect(screen.getByText(/by Customer\./i)).toBeInTheDocument();
      await expectNoAxeViolations(container);
    });

    it("shows plain fallback copy on admin CredentialsTab when lastChange is null (LA2)", async () => {
      const actions: CredentialsActions = {
        setCredential: vi.fn(),
        resetMfa: vi.fn(),
        setMfaMethod: vi.fn().mockResolvedValue({ ok: true }),
      };
      const { container } = renderUi(
        <CredentialAdmin
          customerId="c-existing"
          stepUp={noopStepUp}
          actions={actions}
          email={{ state: "ready" }}
          mfaInfo={{
            ...baseInfo,
            choicePending: false,
            lastChange: null,
          }}
        />,
      );
      expect(
        screen.getByText("No change recorded since this feature was installed"),
      ).toBeInTheDocument();
      expect(screen.queryByText(/Waiting for the customer to choose/i)).not.toBeInTheDocument();
      await expectNoAxeViolations(container);
    });

    it("maps TOTP_ENROLLMENT_REQUIRED to clear customer copy", () => {
      expect(selfChangeRefusalMessage("TOTP_ENROLLMENT_REQUIRED", "fallback")).toBe(
        "Set up an authenticator app before completing this change.",
      );
    });
  });
});
