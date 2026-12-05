// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectNoAxeViolations, fakeAuthApi, renderUi } from "@/ui/testing";
import {
  HOSTED_PREVIEW_FALLBACK_NOTE,
  isMailPreviewId,
  MAIL_PREVIEW_MAX_AUTO_RENEWALS,
  MAIL_PREVIEW_RENEW_AFTER_MS,
  MAIL_PREVIEW_TTL_MS,
  MailPreviewFrame,
  mailPreviewSrc,
} from "./index";

const SAMPLE_ID_A = "AbCdEfGhIjKlMnOpQrStUvWxYz012345";
const SAMPLE_ID_B = "ZyXwVuTsRqPoNmLkJiHgFeDcBa987654";

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe("mailPreviewSrc and isMailPreviewId", () => {
  it("accepts only exact 32-character base64url preview identifiers", () => {
    expect(isMailPreviewId(SAMPLE_ID_A)).toBe(true);
    expect(mailPreviewSrc(SAMPLE_ID_A)).toBe(`/api/mail/preview/${SAMPLE_ID_A}`);

    expect(isMailPreviewId("")).toBe(false);
    expect(isMailPreviewId("short")).toBe(false);
    expect(isMailPreviewId(`${SAMPLE_ID_A}x`)).toBe(false);
    expect(isMailPreviewId("../etc/passwd0000000000000000000")).toBe(false);
    expect(isMailPreviewId("AbCdEfGhIjKlMnOpQrStUvWxYz0123?a")).toBe(false);
    expect(mailPreviewSrc("invalid")).toBeNull();
    expect(mailPreviewSrc(null)).toBeNull();
  });
});

describe("MailPreviewFrame", () => {
  it("renders a sandboxed no-referrer iframe for a valid previewId, switches width and dark framing, and exposes keyboard plain text", async () => {
    const user = userEvent.setup();
    function Harness() {
      const [phone, setPhone] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setPhone((v) => !v)}>Toggle layout</button>
          <MailPreviewFrame
            title="Live e-mail branding preview"
            previewId={SAMPLE_ID_A}
            text={"Hello Zeus Greene,\n\nOpen ReadyPackets"}
            frameWidthPx={phone ? 360 : 640}
            darkFraming={phone}
            helperNote={phone ? "Gmail and Outlook display Arial or Helvetica." : undefined}
            previewProfile={false}
          />
        </>
      );
    }
    const { container } = renderUi(<Harness />);

    const frame = screen.getByTitle("Live e-mail branding preview");
    expect(frame.tagName).toBe("IFRAME");
    expect(frame).toHaveAttribute("sandbox", "");
    expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(frame).toHaveAttribute("src", `/api/mail/preview/${SAMPLE_ID_A}`);
    expect(screen.getByText("Gmail and Outlook display Arial or Helvetica.")).toBeInTheDocument();

    const framingWrapper = container.querySelector("[data-preview-framing]");
    expect(framingWrapper).toHaveAttribute("data-preview-framing", "dark");
    const widthWrapper = container.querySelector("[data-preview-width]");
    expect(widthWrapper).toHaveStyle({ width: "360px" });

    await user.click(screen.getByRole("button", { name: "Toggle layout" }));
    expect(container.querySelector("[data-preview-framing]")).toHaveAttribute("data-preview-framing", "light");
    expect(container.querySelector("[data-preview-width]")).toHaveStyle({ width: "640px" });

    await user.click(screen.getByRole("tab", { name: "Plain text" }));
    const plainRegion = screen.getByRole("region", { name: "Live e-mail branding preview, plain text" });
    expect(plainRegion).toHaveAttribute("tabindex", "0");
    expect(plainRegion).toHaveTextContent("Hello Zeus Greene,");
    await expectNoAxeViolations(container);
  });

  it("renews previews proactively with a bounded count and shows Preview expired after TTL", () => {
    vi.useFakeTimers();
    const ids = [
      SAMPLE_ID_A,
      SAMPLE_ID_B,
      "11111111111111111111111111111111",
      "22222222222222222222222222222222",
    ];
    const onRenewSpy = vi.fn();

    function Harness() {
      const [index, setIndex] = useState(0);
      return (
        <MailPreviewFrame
          title="Live e-mail branding preview"
          previewId={ids[index]!}
          text="Plain fallback"
          previewProfile={false}
          onRefresh={() => {
            onRenewSpy();
            setIndex((prev) => Math.min(prev + 1, ids.length - 1));
          }}
        />
      );
    }

    renderUi(<Harness />);
    expect(screen.getByTitle("Live e-mail branding preview")).toHaveAttribute(
      "src",
      `/api/mail/preview/${ids[0]}`,
    );

    for (let i = 1; i <= MAIL_PREVIEW_MAX_AUTO_RENEWALS; i++) {
      act(() => {
        vi.advanceTimersByTime(MAIL_PREVIEW_RENEW_AFTER_MS);
      });
      expect(onRenewSpy).toHaveBeenCalledTimes(i);
      expect(screen.getByTitle("Live e-mail branding preview")).toHaveAttribute(
        "src",
        `/api/mail/preview/${ids[i]}`,
      );
    }

    // Once the auto-renewal cap is reached, no further background refresh fires and the frame expires cleanly at TTL.
    act(() => {
      vi.advanceTimersByTime(MAIL_PREVIEW_TTL_MS);
    });
    expect(onRenewSpy).toHaveBeenCalledTimes(MAIL_PREVIEW_MAX_AUTO_RENEWALS);
    expect(screen.queryByTitle("Live e-mail branding preview")).toBeNull();
    expect(screen.getByText("Preview expired")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Refresh preview" }));
    expect(onRenewSpy).toHaveBeenCalledTimes(MAIL_PREVIEW_MAX_AUTO_RENEWALS + 1);
  });

  it("caps auto-renewals at three even when previewId transiently goes null while a mutation is pending", () => {
    vi.useFakeTimers();
    const ids = [
      SAMPLE_ID_A,
      SAMPLE_ID_B,
      "11111111111111111111111111111111",
      "22222222222222222222222222222222",
      "33333333333333333333333333333333",
    ];
    const onRenewSpy = vi.fn();

    function PendingNullHarness() {
      const [currentId, setCurrentId] = useState<string | null>(ids[0]!);
      const [loading, setLoading] = useState(false);
      const stepRef = useRef(0);
      return (
        <MailPreviewFrame
          title="Mutation pending preview"
          previewId={currentId}
          text="Plain fallback"
          loading={loading}
          previewProfile={false}
          onRefresh={() => {
            onRenewSpy();
            // Simulate TanStack useMutation clearing data -> null while pending, then resolving 50 ms later
            setCurrentId(null);
            setLoading(true);
            window.setTimeout(() => {
              stepRef.current += 1;
              setCurrentId(ids[Math.min(stepRef.current, ids.length - 1)]!);
              setLoading(false);
            }, 50);
          }}
        />
      );
    }

    renderUi(<PendingNullHarness />);

    for (let i = 1; i <= MAIL_PREVIEW_MAX_AUTO_RENEWALS; i++) {
      act(() => {
        vi.advanceTimersByTime(MAIL_PREVIEW_RENEW_AFTER_MS);
      });
      expect(onRenewSpy).toHaveBeenCalledTimes(i);
      act(() => {
        vi.advanceTimersByTime(50);
      });
    }

    // Advance well past multiple TTL cycles: no 4th auto-renewal may ever fire, and the frame expires cleanly.
    act(() => {
      vi.advanceTimersByTime(MAIL_PREVIEW_TTL_MS * 3);
    });
    expect(onRenewSpy).toHaveBeenCalledTimes(MAIL_PREVIEW_MAX_AUTO_RENEWALS);
    expect(screen.getByText("Preview expired")).toBeInTheDocument();
  });

  it("preserves focus when the iframe is active during renewal/expiry and announces loading status", () => {
    vi.useFakeTimers();
    const onRefresh = vi.fn();

    const { unmount } = renderUi(
      <MailPreviewFrame
        title="Loading preview test"
        previewId={null}
        text="Plain fallback"
        loading
        previewProfile={false}
      />,
    );
    const loadingStatus = screen.getByText("Loading preview…");
    expect(loadingStatus).toHaveAttribute("role", "status");
    unmount();

    renderUi(
      <MailPreviewFrame
        title="Focused frame test"
        previewId={SAMPLE_ID_A}
        text="Plain fallback"
        previewProfile={false}
        onRefresh={onRefresh}
      />,
    );
    const frame = screen.getByTitle("Focused frame test");
    frame.focus();
    expect(document.activeElement).toBe(frame);

    // Auto-renewal must NOT swap out a focused iframe mid-reading
    act(() => {
      vi.advanceTimersByTime(MAIL_PREVIEW_RENEW_AFTER_MS);
    });
    expect(onRefresh).not.toHaveBeenCalled();

    // When TTL expires while focused in the frame, focus moves cleanly to "Refresh preview"
    act(() => {
      vi.advanceTimersByTime(MAIL_PREVIEW_TTL_MS - MAIL_PREVIEW_RENEW_AFTER_MS);
    });
    expect(screen.getByText("Preview expired")).toBeInTheDocument();
    expect(screen.getByText("Refresh the preview to load a new frame.")).toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Refresh preview" }));
  });

  it("skips the iframe and renders plain text plus the installed-portal note in the hosted preview profile", async () => {
    const { container } = renderUi(
      <MailPreviewFrame
        title="Live e-mail branding preview"
        previewId={SAMPLE_ID_A}
        text={"Hello Zeus Greene,\n\nReady Packets Consulting LLC"}
      />,
      {
        api: fakeAuthApi({
          presentation: async () => ({
            slides: [],
            slideshow: { autoAdvance: false, intervalSeconds: 8 },
            supportText: "",
            announcement: null,
            preview: true,
          }),
        }),
      },
    );

    await waitFor(() => {
      expect(screen.getByText(HOSTED_PREVIEW_FALLBACK_NOTE)).toBeInTheDocument();
    });
    expect(container.querySelector("iframe")).toBeNull();
    expect(screen.getByRole("region", { name: "Live e-mail branding preview, plain text" })).toHaveTextContent(
      "Ready Packets Consulting LLC",
    );
    await expectNoAxeViolations(container);
  });

  it("exposes iframe tabIndex=0, visible tabpanel focus ring, labelled horizontal-scroll region on overflow, and persistent loading status", async () => {
    const origRO = globalThis.ResizeObserver;
    let resizeCb: ResizeObserverCallback | null = null;
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCb = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    try {
      function Harness() {
        const [loading, setLoading] = useState(false);
        const [id, setId] = useState<string | null>(null);
        return (
          <div>
            <button type="button" onClick={() => setLoading(true)}>
              start-loading
            </button>
            <button
              type="button"
              onClick={() => {
                setLoading(false);
                setId(SAMPLE_ID_A);
              }}
            >
              finish-loading
            </button>
            <MailPreviewFrame
              title="Live e-mail branding preview"
              previewId={id}
              text="Plain fallback"
              frameWidthPx={640}
              loading={loading}
              previewProfile={false}
            />
          </div>
        );
      }

      const user = userEvent.setup();
      renderUi(<Harness />);

      // R2: persistent status node stays mounted and updates text "" -> "Loading preview…" -> ""
      const statusNode = screen.getAllByRole("status")[0]!;
      expect(statusNode).toHaveTextContent("");
      await user.click(screen.getByRole("button", { name: "start-loading" }));
      expect(statusNode.isConnected).toBe(true);
      expect(statusNode).toHaveTextContent("Loading preview…");

      await user.click(screen.getByRole("button", { name: "finish-loading" }));
      expect(statusNode.isConnected).toBe(true);
      expect(statusNode).toHaveTextContent("");

      // F4: tabpanel has focus-visible ring and iframe omits explicit tabIndex (focus target lives inside preview document)
      const panel = screen.getByRole("tabpanel", { name: "Message preview" });
      expect(panel.className).toContain("focus-visible:ring-2");
      const frame = screen.getByTitle("Live e-mail branding preview");
      expect(frame).not.toHaveAttribute("tabindex");

      // Before overflow, no horizontal scroll region is exposed
      expect(
        screen.queryByRole("region", { name: "Live e-mail branding preview (scrolls horizontally)" }),
      ).not.toBeInTheDocument();

      // R1: when container width (300 px) < frameWidthPx (640 px), scroll box becomes focusable labelled region
      act(() => {
        resizeCb?.(
          [{ contentRect: { width: 300 } } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      });

      const scrollRegion = screen.getByRole("region", {
        name: "Live e-mail branding preview (scrolls horizontally)",
      });
      expect(scrollRegion).toHaveAttribute("tabindex", "0");
      expect(scrollRegion.className).toContain("focus-visible:ring-2");
      expect(
        screen.getByText("Scroll horizontally inside the preview box to inspect the full 640 px layout."),
      ).toBeInTheDocument();
    } finally {
      globalThis.ResizeObserver = origRO;
    }
  });
});
