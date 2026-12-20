// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AcceptedCopyView,
  NO_STAMPED_COPY_MESSAGE,
  PRE_ACCEPTANCE_STAMP_NOTE,
  PRINTING_ACCEPTED_COPY_CLASS,
  PreAcceptanceStampPlaceholder,
  type StampedAcceptedCopyData,
} from "./AcceptedCopyView";

afterEach(cleanup);

function makeCopy(overrides: Partial<StampedAcceptedCopyData> = {}): StampedAcceptedCopyData {
  return {
    bodyText: "# Mutual NDA\n\nBoth parties agree to keep shared records confidential.",
    contentFormat: "safe_markdown",
    title: "Mutual NDA",
    versionLabel: "v2.0",
    legalEntity: "ReadyPackets Demo LLC",
    signerName: "Jordan Patel",
    acceptedAtUtc: "2026-12-20T15:30:00Z",
    displayTimeZone: "America/New_York",
    displayedAt: "Dec 20, 2026, 10:30 AM EST (UTC-05:00)",
    method: "checkbox",
    ...overrides,
  };
}

describe("AcceptedCopyView (Increment 21 R28 / LA3 / T7)", () => {
  it("renders the body via SafePolicyText and the LA3 signature block as labelled lines at the end", () => {
    const printSpy = vi.spyOn(window, "print").mockImplementation(() => {});
    const sha = "a".repeat(64);
    render(<AcceptedCopyView copy={makeCopy()} copySha256={sha} />);

    expect(screen.getByRole("heading", { name: "Your accepted copy" })).toBeTruthy();
    expect(screen.getByText("Accepted and agreed")).toBeTruthy();
    expect(screen.getByText("ReadyPackets Demo LLC")).toBeTruthy();
    expect(screen.getByText("Client: Jordan Patel")).toBeTruthy();
    expect(screen.getByText("Date: Dec 20, 2026, 10:30 AM EST (UTC-05:00)")).toBeTruthy();
    expect(screen.getByText("2026-12-20T15:30:00Z UTC")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy fingerprint" })).toBeTruthy();

    let sawPrintClassDuringPrint = false;
    printSpy.mockImplementation(() => {
      sawPrintClassDuringPrint = document.body.classList.contains(PRINTING_ACCEPTED_COPY_CLASS);
    });
    fireEvent.click(screen.getByRole("button", { name: "Print or save as PDF" }));
    expect(printSpy).toHaveBeenCalledTimes(1);
    expect(sawPrintClassDuringPrint).toBe(true);
    expect(document.body.classList.contains(PRINTING_ACCEPTED_COPY_CLASS)).toBe(true);
    window.dispatchEvent(new Event("afterprint"));
    expect(document.body.classList.contains(PRINTING_ACCEPTED_COPY_CLASS)).toBe(false);
    printSpy.mockRestore();
  });

  it("escapes hostile signer names and legal entity values as plain literal text (T7)", () => {
    const hostileName = "**bold** [click](javascript:alert(1)) <img src=x onerror=alert(1)>";
    const { container } = render(
      <AcceptedCopyView
        copy={makeCopy({ signerName: hostileName, legalEntity: "<script>alert(1)</script> Corp" })}
      />,
    );

    expect(screen.getByText(`Client: ${hostileName}`)).toBeTruthy();
    expect(screen.getByText("<script>alert(1)</script> Corp")).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("a[href^='javascript:']")).toBeNull();
  });

  it("renders S23 message when no stamped copy exists", () => {
    render(<AcceptedCopyView copy={null} />);
    expect(screen.getByText(NO_STAMPED_COPY_MESSAGE)).toBeTruthy();
  });

  it("renders LA3 pre-acceptance placeholder", () => {
    render(<PreAcceptanceStampPlaceholder />);
    expect(screen.getByText(PRE_ACCEPTANCE_STAMP_NOTE)).toBeTruthy();
  });
});
