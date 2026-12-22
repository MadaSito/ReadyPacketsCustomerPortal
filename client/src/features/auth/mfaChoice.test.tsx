import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ME_QUERY_KEY, type MeResult } from "@/lib/authApi";
import { createTestQueryClient, expectNoAxeViolations, fakeAuthApi, renderUi } from "@/ui/testing";
import MfaChallengePage from "./pages/MfaChallengePage";
import MfaChoicePage from "./pages/MfaChoicePage";
import MfaEnrolPage from "./pages/MfaEnrolPage";

function makeChoosingMe(overrides: Partial<MeResult> = {}): MeResult {
  return {
    user: {
      publicId: "usr_01",
      role: "customer",
      name: "Alex Sample",
      email: "alex@example.test",
      status: "active",
    },
    state: "remediation",
    pendingSteps: ["choose_mfa_method"],
    nextStep: "choose_mfa_method",
    mfa: {
      storedMethod: "authenticator",
      effectiveMethod: "authenticator",
      authenticatorAllowed: true,
      emailAllowed: true,
      emailVerified: true,
      emailAvailable: true,
      authenticatorEnrolled: false,
      sessionProof: null,
      adminRule: false,
      choice: {
        methods: [
          { method: "authenticator", available: true, unavailableReason: null },
          { method: "email", available: true, unavailableReason: null },
        ],
      },
      pending: null,
    },
    ...overrides,
  };
}

describe("Increment 23: first sign-in MFA method choice", () => {
  it("renders authenticator and e-mail code options with weaker-option notice, never offers both, and passes axe", async () => {
    const user = userEvent.setup();
    let currentMe = makeChoosingMe();
    const chooseMfaMethod = vi.fn().mockImplementation(async () => {
      currentMe = makeChoosingMe({
        pendingSteps: ["mfa_challenge"],
        nextStep: "mfa_challenge",
        mfa: {
          ...currentMe.mfa!,
          effectiveMethod: "email",
          choice: null,
          pending: { kind: "first_choice", method: "email" },
        },
      });
      return { nextStep: "mfa_challenge" };
    });
    const api = fakeAuthApi({
      me: vi.fn(async () => currentMe),
      chooseMfaMethod,
      signOut: vi.fn().mockResolvedValue({}),
    });
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(ME_QUERY_KEY, currentMe);

    const { container, location } = renderUi(<MfaChoicePage />, {
      api,
      path: "/mfa/choose",
      queryClient,
    });

    const group = await screen.findByRole("group", { name: "Sign-in verification method" });
    const radios = within(group).getAllByRole("radio");
    expect(radios).toHaveLength(2);
    expect(within(group).getByRole("radio", { name: /Authenticator app/i })).toBeEnabled();
    expect(within(group).getByRole("radio", { name: /E-mail code/i })).toBeEnabled();
    expect(within(group).queryByRole("radio", { name: /both/i })).not.toBeInTheDocument();
    expect(screen.getByText(/E-mail codes are the weaker option/i)).toBeInTheDocument();
    await expectNoAxeViolations(container);

    await user.click(screen.getByRole("radio", { name: /E-mail code/i }));
    await user.click(screen.getByRole("button", { name: "Continue" }));

    await waitFor(() => expect(chooseMfaMethod).toHaveBeenCalledWith({ method: "email" }));
    await waitFor(() => expect(location.history).toContain("/mfa"));
  });

  it("disables unavailable e-mail option with the server's reason in plain words", async () => {
    const user = userEvent.setup();
    const me = makeChoosingMe({
      mfa: {
        ...makeChoosingMe().mfa!,
        choice: {
          methods: [
            { method: "authenticator", available: true, unavailableReason: null },
            { method: "email", available: false, unavailableReason: "MAIL_NOT_READY" },
          ],
        },
      },
    });
    const chooseMfaMethod = vi.fn().mockResolvedValue({});
    const api = fakeAuthApi({
      me: vi.fn(async () => me),
      chooseMfaMethod,
      signOut: vi.fn().mockResolvedValue({}),
    });
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(ME_QUERY_KEY, me);

    const { container } = renderUi(<MfaChoicePage />, { api, path: "/mfa/choose", queryClient });

    const emailRadio = await screen.findByRole("radio", { name: /E-mail code/i });
    expect(emailRadio).toBeDisabled();
    expect(screen.getByText(/E-mail codes are not available right now\./i)).toBeInTheDocument();
    await expectNoAxeViolations(container);

    await user.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(chooseMfaMethod).toHaveBeenCalledWith({ method: "authenticator" }));
  });

  it("offers 'Choose a different method' on MfaEnrolPage and MfaChallengePage while pending.kind = first_choice", async () => {
    const user = userEvent.setup();
    let enrolMe = makeChoosingMe({
      pendingSteps: ["enroll_mfa"],
      nextStep: "enroll_mfa",
      mfa: {
        ...makeChoosingMe().mfa!,
        choice: null,
        pending: { kind: "first_choice", method: "authenticator" },
      },
    });
    const resetMfaChoice = vi.fn().mockImplementation(async () => {
      enrolMe = makeChoosingMe();
      return { nextStep: "choose_mfa_method" };
    });
    const enrolApi = fakeAuthApi({
      me: vi.fn(async () => enrolMe),
      beginTotpEnrollment: vi.fn().mockResolvedValue({
        secret: "JBSWY3DPEHPK3PXP",
        otpauthUri: "otpauth://totp/ReadyPackets:alex@example.test?secret=JBSWY3DPEHPK3PXP",
        qrDataUrl: "data:image/png;base64,iVBORw0KGgo=",
      }),
      resetMfaChoice,
    });
    const enrolQc = createTestQueryClient();
    enrolQc.setQueryData(ME_QUERY_KEY, enrolMe);

    const enrolView = renderUi(<MfaEnrolPage />, { api: enrolApi, path: "/mfa/enrol", queryClient: enrolQc });
    const changeBtn = await screen.findByRole("button", { name: "Choose a different method" });
    await user.click(changeBtn);
    await waitFor(() => expect(resetMfaChoice).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(enrolView.location.history).toContain("/mfa/choose"));
    enrolView.unmount();

    const challengeMe = makeChoosingMe({
      pendingSteps: ["mfa_challenge"],
      nextStep: "mfa_challenge",
      mfa: {
        ...makeChoosingMe().mfa!,
        effectiveMethod: "email",
        choice: null,
        pending: { kind: "first_choice", method: "email" },
      },
    });
    const resetChallenge = vi.fn().mockResolvedValue({});
    const challengeApi = fakeAuthApi({
      me: vi.fn(async () => challengeMe),
      assuranceState: vi.fn().mockResolvedValue({
        mfaEnrolled: false,
        recoveryCodesAcknowledged: false,
        passkeyCount: 0,
        totpEnrolled: false,
        recoveryCodesRemaining: 0,
        method: "email",
        emailCodeAvailable: true,
        pending: { kind: "first_choice", method: "email" },
      }),
      resetMfaChoice: resetChallenge,
      signOut: vi.fn().mockResolvedValue({}),
    });
    const challengeQc = createTestQueryClient();
    challengeQc.setQueryData(ME_QUERY_KEY, challengeMe);

    renderUi(<MfaChallengePage />, { api: challengeApi, path: "/mfa", queryClient: challengeQc });
    const challengeBtn = await screen.findByRole("button", { name: "Choose a different method" });
    await user.click(challengeBtn);
    await waitFor(() => expect(resetChallenge).toHaveBeenCalledTimes(1));
  });
});
