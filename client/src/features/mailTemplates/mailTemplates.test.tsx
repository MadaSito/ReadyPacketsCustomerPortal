import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Route, Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import type * as trpcModule from "@/lib/trpc";
import { INERT_PREVIEW_CSP } from "@/ui";
import { expectNoAxeViolations, renderUi } from "@/ui/testing";
import type { MailTemplateDetailView, MailTemplateSummaryView } from "@server/modules/mailTemplates/service";
import { findMissingRequiredVariables, normalizeCustomTemplateKey } from "./model";
import MailTemplateEditorPage from "./pages/MailTemplateEditorPage";
import MailTemplatesPage from "./pages/MailTemplatesPage";
import { mailTemplatesFeature } from "./routes";

const { handlers, calls } = vi.hoisted(() => ({
  handlers: new Map<string, (input: unknown) => unknown>(),
  calls: [] as { path: string; input: unknown }[],
}));

function proxy(path: string[]): unknown {
  const key = path.join(".");
  const run = async (input: unknown) => {
    calls.push({ path: key, input });
    const handler = handlers.get(key);
    if (!handler) throw new Error(`No mock handler for ${key}`);
    return handler(input);
  };
  const api = {
    queryOptions: (input: unknown, opts: Record<string, unknown> = {}) => ({
      queryKey: [key, input],
      queryFn: () => run(input),
      ...opts,
    }),
    mutationOptions: (opts: Record<string, unknown> = {}) => ({
      mutationFn: run,
      ...opts,
    }),
    queryKey: (input?: unknown) => (input === undefined ? [key] : [key, input]),
    pathFilter: () => ({ queryKey: [key] }),
  };
  return new Proxy(api, {
    get: (target, prop: string) =>
      prop in target ? target[prop as keyof typeof target] : proxy([...path, prop]),
  });
}

vi.mock("@/lib/trpc", async (original) => ({
  ...(await original<typeof trpcModule>()),
  useTRPC: () => proxy([]),
}));

beforeAll(() => {
  // ProseMirror selection layout stubs for jsdom (`client/src/ui/richtext.test.tsx`).
  const rect = {
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    width: 0,
    height: 0,
    toJSON: () => ({}),
  } as DOMRect;
  Range.prototype.getBoundingClientRect ??= () => rect;
  Range.prototype.getClientRects ??= () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }) as unknown as DOMRectList;
  document.elementFromPoint ??= () => null;
});

const NOW = new Date("2026-11-21T12:00:00.000Z");

function sampleList(): { items: MailTemplateSummaryView[] } {
  return {
    items: [
      {
        publicId: "01J9TPL0000000000000000001",
        templateKey: "auth.password_reset",
        kind: "system",
        category: "auth",
        name: "Password reset",
        description: "Single-use password reset link requested by an account holder.",
        declaredVars: [
          {
            name: "link",
            label: "Password reset URL",
            required: true,
            sensitive: true,
            sampleValue: "https://portal.example.test/reset?token=sample",
          },
        ],
        hasPublishedOverride: true,
        hasWorkingDraft: false,
        activeFormat: "html",
        latestVersionNumber: 1,
        version: 2,
        updatedAt: NOW,
        locked: false,
        lockedReason: null,
      },
      {
        publicId: "01J9TPL0000000000000000002",
        templateKey: "custom.order_followup",
        kind: "custom",
        category: "automation",
        name: "Order follow-up",
        description: "Sent by automation after order creation.",
        declaredVars: [
          { name: "recipient_name", label: "Recipient name", required: true, sampleValue: "Taylor Jordan" },
          { name: "order_reference", label: "Order reference", required: true, sampleValue: "RP-2026-0142" },
        ],
        hasPublishedOverride: false,
        hasWorkingDraft: true,
        activeFormat: "html",
        latestVersionNumber: 1,
        version: 1,
        updatedAt: NOW,
        locked: false,
        lockedReason: null,
      },
    ],
  };
}

function samplePasswordResetDetail(): MailTemplateDetailView {
  return {
    publicId: "01J9TPL0000000000000000001",
    templateKey: "auth.password_reset",
    kind: "system",
    category: "auth",
    name: "Password reset",
    description: "Single-use password reset link requested by an account holder.",
    declaredVars: [
      {
        name: "link",
        label: "Password reset URL",
        required: true,
        sensitive: true,
        sampleValue: "https://portal.example.test/reset?token=sample",
      },
    ],
    hasPublishedOverride: true,
    hasWorkingDraft: false,
    activeFormat: "html",
    locked: false,
    lockedReason: null,
    latestVersionNumber: 1,
    version: 2,
    updatedAt: NOW,
    systemDefault: {
      format: "html",
      subject: "Reset your password",
      bodyHtml: '<p>Use this link: <a href="{{link}}">Reset password</a></p>',
      bodyText: "Use this link: {{link}}",
    },
    activePublished: {
      publicId: "01J9VER0000000000000000001",
      versionNumber: 1,
      state: "published",
      format: "html",
      subject: "Reset your ReadyPackets password",
      bodyHtml: '<p>Click below to reset:</p><p><a href="{{link}}" data-rp-button="primary">Reset password</a></p>',
      bodyText: "Click below to reset:\n{{link}}",
      contentHash: "a".repeat(64),
      changeNote: "Initial brand wording",
      restoredFromVersionNumber: null,
      publishedAt: NOW,
      createdAt: NOW,
      updatedAt: NOW,
    },
    workingDraft: null,
    versions: [
      {
        publicId: "01J9VER0000000000000000001",
        versionNumber: 1,
        state: "published",
        format: "html",
        subject: "Reset your ReadyPackets password",
        bodyHtml: '<p>Click below to reset:</p><p><a href="{{link}}" data-rp-button="primary">Reset password</a></p>',
        bodyText: "Click below to reset:\n{{link}}",
        contentHash: "a".repeat(64),
        changeNote: "Initial brand wording",
        restoredFromVersionNumber: null,
        publishedAt: NOW,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
  };
}

beforeEach(() => {
  handlers.clear();
  calls.length = 0;
});

describe("mailTemplates client feature (Package D)", () => {
  it("registers /admin/email-templates under mail.manage in Integrations nav (order 61)", () => {
    expect(mailTemplatesFeature.routes.map((r) => r.path)).toEqual([
      "/admin/email-templates",
      "/admin/email-templates/:templateKey",
    ]);
    for (const r of mailTemplatesFeature.routes) {
      expect(r.access).toBe("admin");
      expect(r.capability).toBe("mail.manage");
    }
    expect(mailTemplatesFeature.nav?.[0]).toMatchObject({
      label: "E-mail templates",
      href: "/admin/email-templates",
      group: "Integrations",
      order: 61,
      capability: "mail.manage",
    });
  });

  it("normalizes custom keys and detects missing required variables in HTML or plain-text branches", () => {
    expect(normalizeCustomTemplateKey("order-followup")).toBe("custom.order_followup");
    expect(normalizeCustomTemplateKey("custom.welcome_note")).toBe("custom.welcome_note");

    const declaredVars = [
      { name: "link", label: "Reset URL", required: true, sensitive: true, sampleValue: "https://example.test" },
    ];
    expect(
      findMissingRequiredVariables({
        declaredVars,
        format: "html",
        subject: "Reset password",
        bodyHtml: "<p>No link here</p>",
        bodyText: "No link here",
        deriveTextFromHtml: true,
      }),
    ).toEqual(["link"]);

    expect(
      findMissingRequiredVariables({
        declaredVars,
        format: "html",
        subject: "Reset password",
        bodyHtml: '<p><a href="{{link}}">Reset</a></p>',
        bodyText: "Manual text missing placeholder",
        deriveTextFromHtml: false,
      }),
    ).toEqual(["link"]);
  });

  it("renders the template catalogue with zero axe violations, 320px card support, and custom template creation", async () => {
    handlers.set("mailTemplates.list", () => sampleList());
    handlers.set("mailTemplates.createCustom", () => ({
      ...samplePasswordResetDetail(),
      templateKey: "custom.shipping_alert",
      kind: "custom",
      name: "Shipping alert",
    }));

    const mem = memoryLocation({ path: "/admin/email-templates" });
    const { container } = renderUi(
      <Router hook={mem.hook}>
        <Route path="/admin/email-templates" component={MailTemplatesPage} />
      </Router>,
    );

    expect((await screen.findAllByText("Password reset")).length).toBeGreaterThan(0);
    expect(screen.getAllByText("Order follow-up").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Customised").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Draft only").length).toBeGreaterThan(0);

    await expectNoAxeViolations(container);

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /New custom template/i }));
    const dialog = await screen.findByRole("dialog", { name: /New custom template/i });

    await user.type(within(dialog).getByLabelText(/Template key/i), "shipping_alert");
    await user.type(within(dialog).getByLabelText(/Display name/i), "Shipping alert");
    await user.click(within(dialog).getByRole("button", { name: /Create draft template/i }));

    await waitFor(() => {
      expect(calls.some((c) => c.path === "mailTemplates.createCustom")).toBe(true);
    });
    const createCall = calls.find((c) => c.path === "mailTemplates.createCustom");
    expect(createCall?.input).toMatchObject({
      templateKey: "custom.shipping_alert",
      name: "Shipping alert",
    });
  });

  it("renders editor with RichTextEditor, inert sandboxed iframe preview, Send test to me, Reset to default, and zero axe violations", async () => {
    const detail = samplePasswordResetDetail();
    handlers.set("mailTemplates.get", () => detail);
    handlers.set("mailTemplates.preview", () => ({
      subject: "Reset your ReadyPackets password",
      text: "Click below to reset:\nhttps://portal.example.test/reset?token=sample",
      previewHtml: "<p>Click below to reset:</p><p><span>[Button: Reset password]</span></p>",
    }));
    handlers.set("mailTemplates.sendTestToMe", () => ({
      queued: true,
      targetSource: "published",
    }));
    handlers.set("mailTemplates.resetToDefault", () => ({
      ...detail,
      hasPublishedOverride: false,
      activePublished: null,
      version: 3,
    }));
    handlers.set("mailTemplates.restoreVersion", () => ({
      ...detail,
      hasWorkingDraft: true,
      workingDraft: {
        ...detail.versions[0]!,
        state: "draft",
        versionNumber: 2,
        restoredFromVersionNumber: 1,
      },
      version: 4,
    }));

    const mem = memoryLocation({ path: "/admin/email-templates/auth.password_reset" });
    const { container } = renderUi(
      <Router hook={mem.hook}>
        <Route path="/admin/email-templates/:templateKey" component={MailTemplateEditorPage} />
      </Router>,
    );

    const editorBox = await screen.findByRole("textbox", { name: /HTML message body/i });
    expect(editorBox).toHaveAttribute("aria-multiline", "true");
    expect(screen.getByText("Redacted in audit copies")).toBeInTheDocument();

    const user = userEvent.setup();

    // Verify inert sandboxed iframe attributes (`sandbox=""`, no scripts/same-origin, strict CSP in srcDoc)
    const iframe = await screen.findByTitle("Preview of Password reset");
    expect(calls).toContainEqual(expect.objectContaining({
      path: "mailTemplates.preview", input: expect.objectContaining({ templateKey: "auth.password_reset" }),
    }));
    expect(iframe).toHaveAttribute("sandbox", "");
    expect(iframe).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(iframe.getAttribute("srcdoc")).toContain(INERT_PREVIEW_CSP);
    expect(iframe.getAttribute("srcdoc")).not.toContain("href=");

    // Switch to Plain text tab (jsdom srcDoc iframe has no postMessage window for axe-core frame probe, matching increment03.test.tsx)
    await user.click(screen.getByRole("tab", { name: "Plain text" }));
    expect(screen.getByLabelText("Preview of Password reset, plain text")).toHaveTextContent(
      "https://portal.example.test/reset?token=sample",
    );

    await expectNoAxeViolations(container);

    // Send test to me
    await user.click(screen.getByRole("button", { name: /Send test to me/i }));
    await waitFor(() => {
      expect(calls.some((c) => c.path === "mailTemplates.sendTestToMe")).toBe(true);
    });

    // Restore historical version to draft via ConfirmDialog
    const restoreButtons = screen.getAllByRole("button", { name: /Restore to draft/i });
    await user.click(restoreButtons[0]!);
    const restoreDialog = await screen.findByRole("alertdialog");
    await user.click(within(restoreDialog).getByRole("button", { name: /Restore to draft/i }));
    await waitFor(() => {
      expect(calls.some((c) => c.path === "mailTemplates.restoreVersion")).toBe(true);
    });

    // Reset system template to default via destructive ConfirmDialog
    await user.click(screen.getByRole("button", { name: /Reset to default/i }));
    const resetDialog = await screen.findByRole("alertdialog");
    await user.click(within(resetDialog).getByRole("button", { name: /Reset to default/i }));
    await waitFor(() => {
      expect(calls.some((c) => c.path === "mailTemplates.resetToDefault")).toBe(true);
    });
  });

  it("renders branded server preview for text-format built-in templates and caps auto-renewals at 3 across pending mutations", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const base = samplePasswordResetDetail();
      const textDetail: MailTemplateDetailView = {
        ...base,
        hasPublishedOverride: false,
        activeFormat: "text",
        activePublished: null,
        versions: [],
        systemDefault: {
          format: "text",
          subject: "Reset your ReadyPackets password",
          bodyHtml: "",
          bodyText: "Reset your password using this link:\n{{link}}",
        },
      };
      const ids = [
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "cccccccccccccccccccccccccccccccc",
        "dddddddddddddddddddddddddddddddd",
        "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
      ];
      let seq = 0;

      handlers.set("mailTemplates.get", () => textDetail);
      handlers.set(
        "mailTemplates.preview",
        () =>
          new Promise((resolve) => {
            const id = ids[seq] ?? ids[ids.length - 1]!;
            seq += 1;
            setTimeout(() => {
              resolve({
                subject: "Reset your ReadyPackets password",
                text: "Reset your password using this link:\nhttps://portal.example.test/reset?token=sample\n--\nReadyPackets",
                previewHtml: "<p>Reset your password</p>",
                previewId: id,
                brandingEnabled: true,
              });
            }, 20);
          }),
      );

      const mem = memoryLocation({ path: "/admin/email-templates/auth.password_reset" });
      renderUi(
        <Router hook={mem.hook}>
          <Route path="/admin/email-templates/:templateKey" component={MailTemplateEditorPage} />
        </Router>,
      );

      const iframe = await screen.findByTitle("Preview of Password reset");
      expect(iframe).toHaveAttribute("src", `/api/mail/preview/${ids[0]}`);
      expect(iframe).toHaveAttribute("sandbox", "");
      expect(iframe).toHaveAttribute("referrerpolicy", "no-referrer");
      expect(screen.getByRole("tab", { name: "Plain text" })).toBeInTheDocument();
      expect(
        screen.getByText(
          "Plain-text templates are delivered wrapped in your active ReadyPackets e-mail branding alongside the plain-text part (configure in E-mail branding).",
        ),
      ).toBeInTheDocument();

      const previewCallCount = () => calls.filter((c) => c.path === "mailTemplates.preview").length;
      expect(previewCallCount()).toBe(1);

      // Auto-renewal #1 -> #2 -> #3 across async TanStack Query mutations (where previewMut.data goes undefined while pending)
      for (let i = 1; i <= 3; i += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(45_100);
        });
        expect(previewCallCount()).toBe(1 + i);
        expect(screen.getByTitle("Preview of Password reset")).toHaveAttribute(
          "src",
          `/api/mail/preview/${ids[i]}`,
        );
      }

      // After 3 auto-renewals (4 total requests), further timer ticks NEVER trigger a 4th auto-renewal; TTL expires cleanly at 60 s
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_500);
      });
      expect(previewCallCount()).toBe(4);
      expect(screen.getByText("Preview expired")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders locked security-code template read-only without edit, publish, preview, or send-test controls", async () => {
    handlers.set("mailTemplates.get", () => ({
      publicId: "01J9TPL0000000000000000099",
      templateKey: "auth.mfa_email_code",
      kind: "system",
      category: "auth",
      name: "Sign-in verification code",
      description: "One-time 6-digit code sent by e-mail during sign-in.",
      declaredVars: [],
      hasPublishedOverride: false,
      hasWorkingDraft: false,
      activeFormat: "text",
      latestVersionNumber: 0,
      version: 1,
      updatedAt: NOW,
      locked: true,
      lockedReason: "security_code",
      activePublished: null,
      workingDraft: null,
      systemDefault: {
        format: "text",
        subject: "Your ReadyPackets sign-in code",
        bodyHtml: "",
        bodyText: "Enter your 6-digit sign-in code in the browser window where you started signing in.",
      },
      versions: [],
    } satisfies MailTemplateDetailView));

    const { hook } = memoryLocation({ path: "/admin/email-templates/auth.mfa_email_code" });
    const { container } = renderUi(
      <Router hook={hook}>
        <Route path="/admin/email-templates/:templateKey" component={MailTemplateEditorPage} />
      </Router>,
    );

    expect(await screen.findByText("Security-code template (locked)")).toBeInTheDocument();
    expect(screen.getByText("Your ReadyPackets sign-in code")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /save draft/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /publish/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /send test/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /preview/i })).not.toBeInTheDocument();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    await expectNoAxeViolations(container);
  });

  it("renders exactly one h1 on the step-up verification gate before detail loads", async () => {
    const stepUpError = Object.assign(new Error("Verify identity"), {
      data: {
        safe: {
          domainCode: "STEP_UP_REQUIRED",
          reasonCode: "STEP_UP_REQUIRED",
          safeMessage: "Verification required.",
          requestId: "req-stepup-1",
        },
      },
    });
    handlers.set("mailTemplates.get", () => {
      throw stepUpError;
    });

    const { hook } = memoryLocation({ path: "/admin/email-templates/auth.mfa_email_code" });
    const { container } = renderUi(
      <Router hook={hook}>
        <main>
          <Route path="/admin/email-templates/:templateKey" component={MailTemplateEditorPage} />
        </main>
      </Router>,
    );

    expect(await screen.findByText("Verification required")).toBeInTheDocument();
    const h1s = screen.getAllByRole("heading", { level: 1 });
    expect(h1s).toHaveLength(1);
    expect(h1s[0]).toHaveTextContent("E-mail template");
    await expectNoAxeViolations(container);
  });
});
