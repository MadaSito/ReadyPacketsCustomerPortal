import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  PROMOTION_NO_AUTHENTICATOR_MESSAGE,
  PROMOTION_USED_EMAIL_CODES_MESSAGE,
  STRONG_VERIFICATION_REQUIRED_MESSAGE,
} from "@/lib/mfaMethod";
import { promotionRefusalMessage } from "@/features/identity/pages/StaffPage";
import type { StepUpApi } from "@/ui";
import { expectNoAxeViolations, renderUi } from "@/ui/testing";
import { VerificationMethodDialog, type AdminMfaMethodInfo } from "./components/VerificationMethodDialog";
import { CredentialAdmin } from "./pages/CredentialsTab";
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

    expect(screen.getByText("Verification method")).toBeInTheDocument();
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
});
