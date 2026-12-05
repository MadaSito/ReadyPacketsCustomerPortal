// @vitest-environment jsdom
import { contrastRatio, MAIL_BRANDING_DEFAULT, type MailBranding } from "@shared/mailBranding";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssuranceState, MeResult, PublicPresentation } from "@/lib/authApi";
import { pageA11y } from "@/test/a11y";
import { expectNoAxeViolations, fakeAuthApi, renderUi } from "@/ui/testing";
import EmailBrandingPage, { EMAIL_BRANDING_FONT_NOTE } from "./EmailBrandingPage";
import type { PlatformSettingRow } from "./model";
import { mailFeature } from "./routes";

const PREVIEW_ID_1 = "BrAnDiNgPrEvIeW00000000000000001";
const PREVIEW_ID_2 = "BrAnDiNgPrEvIeW00000000000000002";

const {
  mockState,
  updatePlatformSetting,
  previewBranding,
  sendBrandingTest,
} = vi.hoisted(() => ({
  mockState: {
    savedBranding: {
      enabled: true, headerStyle: "navy", logoDelivery: "linked", accentColor: "#137568", fontFamily: "brand",
      loadWebFont: true, showTagline: true, showPortalLink: true, supportEmail: "", footerNote: "",
    } as MailBranding,
    version: 3,
    invalidStored: false,
  },
  updatePlatformSetting: vi.fn(),
  previewBranding: vi.fn(),
  sendBrandingTest: vi.fn(),
}));

vi.mock("@/lib/trpc", () => {
  let verifiedStepUp = false;
  const updatedAt = new Date("2026-12-05T06:00:00Z");

  function stepUpGate() {
    return {
      message: "Step-up authentication required",
      data: {
        safe: {
          domainCode: "STEP_UP_REQUIRED",
          reasonCode: "STEP_UP_REQUIRED",
          safeMessage: "Confirm your identity to continue.",
        },
      },
    };
  }

  const makeSettings = (): PlatformSettingRow[] => [
    {
      key: "jobs.mail.branding",
      label: "E-mail branding",
      description: "Company branding for outgoing e-mail.",
      group: "jobs",
      kind: "value",
      value: mockState.invalidStored ? { broken: true } : { ...mockState.savedBranding },
      invalidStored: mockState.invalidStored,
      version: mockState.version,
      updatedAt,
    },
  ];

  const trpcProxy = {
    platform: {
      admin: {
        settings: {
          list: {
            queryOptions: () => ({
              queryKey: ["platform", "admin", "settings", "list"] as const,
              queryFn: async () => makeSettings(),
            }),
            queryKey: () => ["platform", "admin", "settings", "list"] as const,
          },
          update: {
            mutationOptions: (opts?: Record<string, unknown>) => ({
              ...opts,
              mutationFn: (input: unknown) => updatePlatformSetting(input),
            }),
          },
        },
      },
    },
    integrations: {
      admin: {
        smtp: {
          get: {
            queryOptions: () => ({ queryKey: ["smtp"] as const, queryFn: async () => ({}) }),
            queryKey: () => ["smtp"] as const,
          },
          update: { mutationOptions: () => ({ mutationFn: async () => ({}) }) },
          sendTest: { mutationOptions: () => ({ mutationFn: async () => ({}) }) },
        },
        graph: {
          get: {
            queryOptions: () => ({ queryKey: ["graph"] as const, queryFn: async () => ({}) }),
            queryKey: () => ["graph"] as const,
          },
          update: { mutationOptions: () => ({ mutationFn: async () => ({}) }) },
          testConnection: { mutationOptions: () => ({ mutationFn: async () => ({}) }) },
          sendTest: { mutationOptions: () => ({ mutationFn: async () => ({}) }) },
        },
      },
    },
    jobs: {
      mail: {
        branding: {
          preview: {
            mutationOptions: (opts?: Record<string, unknown>) => ({
              ...opts,
              mutationFn: (input: unknown) => previewBranding(input),
            }),
          },
          sendTest: {
            mutationOptions: (opts?: Record<string, unknown>) => ({
              ...opts,
              mutationFn: (input: unknown) => sendBrandingTest(input),
            }),
          },
        },
        auditCopy: {
          status: {
            queryOptions: () => ({ queryKey: ["audit"] as const, queryFn: async () => ({ verified: true }) }),
            queryKey: () => ["audit"] as const,
          },
          requestVerification: { mutationOptions: () => ({ mutationFn: async () => ({ queued: true }) }) },
          confirmVerification: { mutationOptions: () => ({ mutationFn: async () => ({ verified: true }) }) },
        },
      },
    },
  };

  const clientProxy = {
    platform: {
      admin: {
        settings: {
          update: {
            mutate: async (input: { key: string; value: MailBranding; expectedVersion: number }) => {
              if (!verifiedStepUp) {
                verifiedStepUp = true;
                throw stepUpGate();
              }
              const res = await updatePlatformSetting(input);
              mockState.savedBranding = { ...input.value };
              mockState.version = input.expectedVersion + 1;
              return res;
            },
          },
        },
      },
    },
    integrations: {
      admin: {
        smtp: { update: { mutate: async () => ({}) }, sendTest: { mutate: async () => ({}) } },
        graph: {
          update: { mutate: async () => ({}) },
          testConnection: { mutate: async () => ({}) },
          sendTest: { mutate: async () => ({}) },
        },
      },
    },
    jobs: {
      mail: {
        branding: {
          preview: {
            mutate: (input: unknown) => previewBranding(input),
          },
          sendTest: {
            mutate: async (input: unknown) => {
              if (!verifiedStepUp) {
                verifiedStepUp = true;
                throw stepUpGate();
              }
              return sendBrandingTest(input);
            },
          },
        },
        auditCopy: {
          requestVerification: { mutate: async () => ({ queued: true }) },
          confirmVerification: { mutate: async () => ({ verified: true }) },
        },
      },
    },
    __resetStepUp: () => {
      verifiedStepUp = false;
    },
  };

  return {
    useTRPC: () => trpcProxy,
    useTRPCClient: () => clientProxy,
    safeError: (err: { data?: { safe?: unknown } }) => err?.data?.safe,
    errorMessage: (err: { data?: { safe?: { safeMessage?: string } }; message?: string }, fallback = "Failed") =>
      err?.data?.safe?.safeMessage ?? err?.message ?? fallback,
  };
});

function installedPresentation(): PublicPresentation {
  return {
    slides: [],
    slideshow: { autoAdvance: false, intervalSeconds: 8 },
    supportText: "",
    announcement: null,
    preview: false,
  };
}

function totpAssurance(): AssuranceState {
  return {
    mfaEnrolled: true,
    recoveryCodesAcknowledged: true,
    passkeyCount: 0,
    totpEnrolled: true,
    recoveryCodesRemaining: 8,
  };
}

function adminSession(): MeResult {
  return {
    state: "full",
    pendingSteps: [],
    nextStep: null,
    user: {
      publicId: "01JAFJ8VEGZ9GPVRR2S9KTYZMA",
      email: "admin@readypackets.example.test",
      name: "Portal Admin",
      role: "admin",
      status: "active",
    },
  };
}

async function completeStepUpDialog() {
  const dialog = await screen.findByRole("dialog", { name: "Confirm it's you" });
  fireEvent.change(within(dialog).getByLabelText(/^Password/), {
    target: { value: "correct-horse-battery-staple" },
  });
  fireEvent.change(within(dialog).getByLabelText(/6-digit code/), {
    target: { value: "123456" },
  });
  fireEvent.click(within(dialog).getByRole("button", { name: "Verify" }));
}

describe("E-mail branding administration UI (/admin/email-branding)", () => {
  beforeEach(async () => {
    mockState.savedBranding = { ...MAIL_BRANDING_DEFAULT };
    mockState.version = 3;
    mockState.invalidStored = false;

    let previewCalls = 0;
    previewBranding.mockReset().mockImplementation(async () => {
      previewCalls += 1;
      return {
        previewId: previewCalls === 1 ? PREVIEW_ID_1 : PREVIEW_ID_2,
        text: "Hello Zeus Greene,\n\nThere is an update for project Ice Queen (RPCUS-A1B2CJJG5).",
      };
    });
    updatePlatformSetting.mockReset().mockResolvedValue({ ok: true });
    sendBrandingTest.mockReset().mockResolvedValue({ queued: true });

    const trpcMod = await import("@/lib/trpc");
    (trpcMod.useTRPCClient() as unknown as { __resetStepUp: () => void }).__resetStepUp();
  });

  afterEach(() => {
    cleanup();
  });

  it("registers /admin/email-branding beside E-mail delivery and E-mail templates with mail.manage", () => {
    const brandingRoute = mailFeature.routes.find((r) => r.path === "/admin/email-branding");
    expect(brandingRoute).toMatchObject({
      path: "/admin/email-branding",
      title: "E-mail branding",
      access: "admin",
      capability: "mail.manage",
    });

    const brandingNav = mailFeature.nav?.find((n) => n.href === "/admin/email-branding");
    expect(brandingNav).toMatchObject({
      label: "E-mail branding",
      href: "/admin/email-branding",
      area: "console",
      group: "Integrations",
      order: 61.5,
      access: "admin",
      capability: "mail.manage",
    });
  });

  pageA11y("E-mail branding page", async () => {
    const user = userEvent.setup();
    document.title = "E-mail branding — ReadyPackets";
    renderUi(
      <main>
        <EmailBrandingPage />
      </main>,
      {
        path: "/admin/email-branding",
        api: fakeAuthApi({
          me: async () => adminSession(),
          presentation: async () => installedPresentation(),
        }),
      },
    );
    expect(await screen.findByRole("heading", { level: 1, name: "E-mail branding" })).toBeVisible();
    await screen.findByTitle("Live e-mail branding preview");
    // Switch to Plain text tab so jsdom axe does not probe a cross-origin sandboxed iframe window.
    await user.click(screen.getByRole("tab", { name: "Plain text" }));
  });

  it("renders controls, live sandboxed preview, sample/width/dark framing switches, and font fallback note", async () => {
    const user = userEvent.setup();
    renderUi(<EmailBrandingPage />, {
      path: "/admin/email-branding",
      api: fakeAuthApi({
        me: async () => adminSession(),
        presentation: async () => installedPresentation(),
      }),
    });

    expect(await screen.findByRole("heading", { level: 1, name: "E-mail branding" })).toBeInTheDocument();
    expect(await screen.findByText("Branding on")).toBeInTheDocument();
    expect(screen.getByText(EMAIL_BRANDING_FONT_NOTE)).toBeInTheDocument();

    const frame = await screen.findByTitle("Live e-mail branding preview");
    expect(frame).toHaveAttribute("sandbox", "");
    expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(frame).toHaveAttribute("src", `/api/mail/preview/${PREVIEW_ID_1}`);
    expect(previewBranding).toHaveBeenCalledWith({
      branding: MAIL_BRANDING_DEFAULT,
      sample: "button",
    });

    // Sample, width, and dark framing switches
    await user.click(screen.getByRole("radio", { name: "Long update" }));
    await waitFor(() => {
      expect(previewBranding).toHaveBeenCalledWith({
        branding: MAIL_BRANDING_DEFAULT,
        sample: "long",
      });
    });

    expect(document.querySelector("[data-preview-width]")).toHaveStyle({ width: "640px" });
    await user.click(screen.getByRole("radio", { name: "Phone (360 px)" }));
    expect(document.querySelector("[data-preview-width]")).toHaveStyle({ width: "360px" });

    await user.click(screen.getByRole("switch", { name: /^Dark background framing/ }));
    expect(document.querySelector("[data-preview-framing]")).toHaveAttribute("data-preview-framing", "dark");

    // Switching font family to system disables the web-font checkbox
    const interCheckbox = screen.getByRole("checkbox", {
      name: /^Load Inter from the portal for mail apps that support it/,
    });
    expect(interCheckbox).not.toBeDisabled();
    await user.click(screen.getByRole("radio", { name: /^System sans-serif stack/ }));
    expect(interCheckbox).toBeDisabled();
  });

  it("enforces 4.5:1 accent contrast and field validation with per-field + polite summary errors and focus links", async () => {
    const user = userEvent.setup();
    const { container } = renderUi(<EmailBrandingPage />, {
      path: "/admin/email-branding",
      api: fakeAuthApi({
        me: async () => adminSession(),
        presentation: async () => installedPresentation(),
      }),
    });

    const accentInput = await screen.findByLabelText(/^Accent colour/);
    expect(accentInput).toHaveValue("#137568");
    const expectedRatio = contrastRatio("#137568", "#FFFFFF").toFixed(2);
    expect(screen.getByText(`Contrast against white: ${expectedRatio}:1 (meets 4.5:1 minimum)`)).toBeInTheDocument();

    // Low-contrast teal (#7FE5D8) fails 4.5:1 against white
    fireEvent.change(accentInput, { target: { value: "#7FE5D8" } });
    expect(screen.getByText(/below 4\.5:1 minimum/)).toBeInTheDocument();
    expect(screen.getByText("Choose a colour with at least 4.5:1 contrast against white.")).toBeInTheDocument();

    // Invalid support e-mail address
    const supportInput = screen.getByLabelText(/^Support e-mail address/);
    fireEvent.change(supportInput, { target: { value: "not-an-email" } });

    // Submit form -> blocks save, renders polite error summary, focuses first invalid field
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(updatePlatformSetting).not.toHaveBeenCalled();

    const summaryHeading = await screen.findByText("Fix the highlighted branding settings before saving");
    expect(summaryHeading).toBeInTheDocument();
    expect(accentInput).toHaveFocus();

    // Clicking the support e-mail error link in the summary moves focus to the support input
    const summaryLink = screen.getByRole("link", { name: /^Support e-mail address:/ });
    await user.click(summaryLink);
    expect(supportInput).toHaveFocus();

    // Switch preview to Plain text tab before running axe in jsdom
    await user.click(screen.getByRole("tab", { name: "Plain text" }));
    await expectNoAxeViolations(container);

    // "Reset to brand colour" restores #137568 and clears the accent error
    await user.click(screen.getByRole("button", { name: "Reset to brand colour" }));
    expect(accentInput).toHaveValue("#137568");
    expect(screen.queryByText("Choose a colour with at least 4.5:1 contrast against white.")).toBeNull();
  });

  it("saves with step-up MFA, queues Send a test to me, resets to brand defaults, and guards unsaved navigation", async () => {
    const stepUp = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    const { location } = renderUi(<EmailBrandingPage />, {
      path: "/admin/email-branding",
      api: fakeAuthApi({
        me: async () => adminSession(),
        assuranceState: async () => totpAssurance(),
        stepUp,
        presentation: async () => installedPresentation(),
      }),
    });

    const accentInput = await screen.findByLabelText(/^Accent colour/);
    const footerNoteInput = screen.getByLabelText(/^Footer note/);

    // Edit accent colour (lowercase normalised to uppercase on save), header style, and footer note
    fireEvent.change(accentInput, { target: { value: "#0d4f46" } });
    await user.click(screen.getByRole("radio", { name: /^Light white header/ }));
    fireEvent.change(footerNoteInput, { target: { value: "a".repeat(285) } });
    expect(screen.getByText(/Footer note near 300-character limit: 15 characters remaining/)).toBeInTheDocument();
    fireEvent.change(footerNoteInput, { target: { value: "Questions? Reach out anytime." } });
    const countSpan = screen.getByText("29 / 300");
    expect(countSpan).not.toHaveAttribute("aria-live");
    expect(footerNoteInput.getAttribute("aria-describedby")).toContain(countSpan.id);

    // Unsaved-changes guard intercepts clicking the header link to /admin/email-delivery
    await user.click(screen.getByRole("link", { name: "E-mail delivery" }));
    const leaveDialog = await screen.findByRole("alertdialog", { name: "Leave without saving?" });
    await user.click(within(leaveDialog).getByRole("button", { name: "Stay on page" }));
    expect(location.history.at(-1)).toBe("/admin/email-branding");

    // Save changes with step-up MFA
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await completeStepUpDialog();

    await waitFor(() => {
      expect(stepUp).toHaveBeenCalledTimes(1);
      expect(updatePlatformSetting).toHaveBeenCalledWith({
        key: "jobs.mail.branding",
        expectedVersion: 3,
        value: expect.objectContaining({
          enabled: true,
          headerStyle: "light",
          accentColor: "#0D4F46",
          footerNote: "Questions? Reach out anytime.",
        }),
      });
    });

    // Send a test to me
    await user.click(screen.getByRole("button", { name: "Send a test to me" }));
    await waitFor(() => {
      expect(sendBrandingTest).toHaveBeenCalledWith({ sample: "button" });
    });
    expect((await screen.findAllByText("Test e-mail queued")).length).toBeGreaterThan(0);

    // Reset all to brand defaults via confirmation dialog
    await user.click(screen.getByRole("button", { name: "Reset all to brand defaults" }));
    const resetDialog = await screen.findByRole("alertdialog", { name: "Reset all to brand defaults?" });
    await user.click(within(resetDialog).getByRole("button", { name: "Reset to brand defaults" }));

    await waitFor(() => {
      expect(updatePlatformSetting).toHaveBeenLastCalledWith({
        key: "jobs.mail.branding",
        expectedVersion: 4,
        value: MAIL_BRANDING_DEFAULT,
      });
    });
  });

  it("offers inline step-up verification when live preview requires fresh verification", async () => {
    const user = userEvent.setup();
    let verified = false;
    previewBranding.mockImplementation(async () => {
      if (!verified) {
        const err = new Error("Confirm your password and authentication code to continue.") as Error & {
          data: { safe: { domainCode: string; safeMessage: string } };
        };
        err.data = {
          safe: {
            domainCode: "STEP_UP_REQUIRED",
            safeMessage: "Confirm your password and authentication code to continue.",
          },
        };
        throw err;
      }
      return { previewId: PREVIEW_ID_1, text: "Verified plain-text preview" };
    });

    const stepUp = vi.fn(async () => {
      verified = true;
      return { ok: true as const };
    });

    renderUi(<EmailBrandingPage />, {
      path: "/admin/email-branding",
      api: fakeAuthApi({
        me: async () => adminSession(),
        assuranceState: async () => totpAssurance(),
        stepUp,
        presentation: async () => installedPresentation(),
      }),
    });

    expect(await screen.findByText("Verification required for live preview")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Verify identity" }));
    await completeStepUpDialog();

    const frame = await screen.findByTitle("Live e-mail branding preview");
    expect(frame).toHaveAttribute("src", `/api/mail/preview/${PREVIEW_ID_1}`);
  });

  it("pins expectedVersion to the draft baseline across background refetches and retains edits on conflict", async () => {
    const user = userEvent.setup();
    const stepUp = vi.fn(async () => ({ ok: true as const }));
    updatePlatformSetting.mockRejectedValueOnce({
      data: {
        safe: {
          domainCode: "CONFLICT",
          safeMessage: "This setting was modified by another administrator. Refresh and try again.",
        },
      },
      message: "Conflict",
    });

    const { queryClient } = renderUi(<EmailBrandingPage />, {
      path: "/admin/email-branding",
      api: fakeAuthApi({
        me: async () => adminSession(),
        assuranceState: async () => totpAssurance(),
        stepUp,
        presentation: async () => installedPresentation(),
      }),
    });

    const footerNoteInput = await screen.findByLabelText(/^Footer note/);
    // Start a draft while row version is 3
    fireEvent.change(footerNoteInput, { target: { value: "My local draft note" } });
    expect(footerNoteInput).toHaveValue("My local draft note");

    // Simulate another admin saving version 5 (turning off remote logo/font) and a background refetch completing
    mockState.savedBranding = {
      ...MAIL_BRANDING_DEFAULT,
      logoDelivery: "none",
      loadWebFont: false,
    };
    mockState.version = 5;
    await queryClient.invalidateQueries({ queryKey: ["platform", "admin", "settings", "list"] });

    expect(await screen.findByText("Settings changed in another session")).toBeInTheDocument();

    // Saving must submit the pinned baseline version (3), NEVER silently overwrite version 5!
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await completeStepUpDialog();

    await waitFor(() => {
      expect(updatePlatformSetting).toHaveBeenCalledWith(
        expect.objectContaining({
          key: "jobs.mail.branding",
          expectedVersion: 3,
        }),
      );
    });

    // Server refuses with CONFLICT, banner surfaces error, and local draft edits are preserved until explicitly discarded
    expect(
      await screen.findByText("This setting was modified by another administrator. Refresh and try again."),
    ).toBeInTheDocument();
    expect(footerNoteInput).toHaveValue("My local draft note");
  });

  it("moves focus to the first form control after confirming Discard changes, starts at 360 px below 768 px, and gates sticky preview by viewport height", async () => {
    const prevInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 375 });
    try {
      const user = userEvent.setup();
      renderUi(<EmailBrandingPage />, {
        path: "/admin/email-branding",
        api: fakeAuthApi({
          me: async () => adminSession(),
          assuranceState: async () => totpAssurance(),
          presentation: async () => installedPresentation(),
        }),
      });

      // F6: on viewports < 768 px, preview starts on "Phone (360 px)", and later user selection wins
      const phoneRadio = await screen.findByRole("radio", { name: "Phone (360 px)" });
      const desktopRadio = screen.getByRole("radio", { name: "Desktop (640 px)" });
      expect(phoneRadio).toBeChecked();
      const frame = await screen.findByTitle("Live e-mail branding preview");
      expect(frame.parentElement).toHaveStyle({ width: "360px" });

      await user.click(desktopRadio);
      expect(desktopRadio).toBeChecked();
      expect(frame.parentElement).toHaveStyle({ width: "640px" });

      // R3: preview section only sticks when both width >= 1360px and height >= 64rem, with max-h cap
      const previewHeading = screen.getByRole("heading", { name: "Live preview" });
      const previewSection = previewHeading.closest("section");
      expect(previewSection?.className).toContain("[@media(min-width:1360px)_and_(min-height:64rem)]:sticky");
      expect(previewSection?.className).toContain(
        "[@media(min-width:1360px)_and_(min-height:64rem)]:max-h-[calc(100vh-6rem)]",
      );
      expect(previewSection?.className).not.toContain("min-[1360px]:sticky");

      // F3: after confirming "Discard changes", focus lands on "Brand outgoing e-mails" switch, never <body>
      const footerNoteInput = screen.getByLabelText(/^Footer note/);
      fireEvent.change(footerNoteInput, { target: { value: "Temporary draft edit" } });
      await user.click(screen.getByRole("button", { name: "Discard changes" }));
      const discardDialog = await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" });
      await user.click(within(discardDialog).getByRole("button", { name: "Discard changes" }));

      await waitFor(() => {
        expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
      });
      expect(footerNoteInput).toHaveValue("");
      expect(screen.getByText("Discarded unsaved e-mail branding changes.")).toBeInTheDocument();
      const brandSwitch = screen.getByRole("switch", { name: /^Brand outgoing e-mails/ });
      expect(document.activeElement).toBe(brandSwitch);
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: prevInnerWidth });
    }
  });
});
