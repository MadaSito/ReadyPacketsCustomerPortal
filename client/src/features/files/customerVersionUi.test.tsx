/**
 * Increment 21 (R22/R23): Staff customer-version choice on replace upload, "Shown to customer" badge,
 * and "Show this version" action on OrderFilesTab.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/ui";
import { FileUploadPanel } from "./FileUploadPanel";

const fetchMock = vi.fn();

vi.mock("@/lib/sessionTransport", () => ({
  sessionFetch: (...args: unknown[]) => fetchMock(...args),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const basePolicy = {
  maxFileBytes: 10 * 1024 * 1024,
  maxRequestBytes: 25 * 1024 * 1024,
  maxFiles: 5,
  extensions: ["pdf", "docx"] as ("pdf" | "docx")[],
};

function wrap(ui: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>{ui}</ToastProvider>
    </QueryClientProvider>,
  );
}

describe("FileUploadPanel R22 staff customer-version choice on replace", () => {
  it("shows the staff choice and sends customerVersion=original and customerVersionLock on upload", async () => {
    fetchMock.mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          results: [
            {
              index: 0,
              outcome: "completed",
              file: {
                publicId: "01JFILE0000000000000000002",
                logicalPublicId: "01JFILE0000000000000000001",
                displayName: "updated.pdf",
                extension: "pdf",
                contentType: "application/pdf",
                size: 12,
                category: "deliverable",
                visibility: "staff_only",
                version: 2,
                createdAt: "2026-12-20T00:00:00.000Z",
                supersededAt: null,
                deletedAt: null,
                stageKey: null,
                groupStageKey: null,
                statusKey: null,
                slotKey: null,
                conversionState: null,
                conversionReason: null,
                derivedFromPublicId: null,
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    wrap(
      <FileUploadPanel
        orderId="01JORDER000000000000000001"
        staff
        policy={basePolicy}
        replace={{
          id: "01JFILE0000000000000000001",
          category: "deliverable",
          visibility: "customer_visible",
          customerVersionLock: 2,
          canChangeCustomerVersion: true,
        }}
        onChanged={vi.fn()}
      />,
    );

    expect(screen.getByText("Which version should the customer see?")).toBeTruthy();
    const keepOriginal = screen.getByRole("radio", { name: /Keep original for customer/i });
    fireEvent.click(keepOriginal);

    const input = document.querySelector<HTMLInputElement>("input[type='file']");
    expect(input).toBeTruthy();
    const file = new File(["%PDF-1.4\n..."], "updated.pdf", { type: "application/pdf" });
    fireEvent.change(input!, { target: { files: [file] } });

    const uploadBtn = await screen.findByRole("button", { name: /Upload/i });
    fireEvent.click(uploadBtn);

    await waitFor(() => {
      expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("/api/files/upload/"))).toBe(true);
    });
    const uploadCall = fetchMock.mock.calls.find((call) => String(call[0]).includes("/api/files/upload/"));
    const calledUrl = String(uploadCall?.[0] ?? "");
    expect(calledUrl).toContain("versionOf=01JFILE0000000000000000001");
    expect(calledUrl).toContain("visibility=staff_only");
    expect(calledUrl).toContain("customerVersion=original");
    expect(calledUrl).toContain("customerVersionLock=2");
  });

  it("hides the chooser and sends visibility=staff_only without customerVersion when replacing a staff_only source", async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ results: [{ index: 0, outcome: "completed" }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));

    wrap(
      <FileUploadPanel
        orderId="01JORDER000000000000000001"
        staff
        policy={basePolicy}
        replace={{
          id: "01JFILE0000000000000000002",
          category: "deliverable",
          visibility: "staff_only",
          customerVersionLock: 1,
          canChangeCustomerVersion: true,
        }}
        onChanged={vi.fn()}
      />,
    );

    expect(screen.queryByText("Which version should the customer see?")).toBeNull();
    expect(screen.queryByRole("radio", { name: /Show updated version to customer/i })).toBeNull();

    const input = document.querySelector<HTMLInputElement>("input[type='file']");
    const file = new File(["%PDF-1.4\n..."], "v3.pdf", { type: "application/pdf" });
    fireEvent.change(input!, { target: { files: [file] } });

    const uploadBtn = await screen.findByRole("button", { name: "Upload new version as Staff only" });
    fireEvent.click(uploadBtn);
    await waitFor(() => {
      expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("/api/files/upload/"))).toBe(true);
    });
    const calledUrl = String(fetchMock.mock.calls.find((call) => String(call[0]).includes("/api/files/upload/"))?.[0] ?? "");
    expect(calledUrl).toContain("versionOf=01JFILE0000000000000000002");
    expect(calledUrl).toContain("visibility=staff_only");
    expect(calledUrl).not.toContain("customerVersion=");
    expect(calledUrl).not.toContain("customerVersionLock=");
  });

  it("updates submit label and sends visibility=customer_visible with customerVersion=updated for a customer_visible source", async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ results: [{ index: 0, outcome: "completed" }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));

    wrap(
      <FileUploadPanel
        orderId="01JORDER000000000000000001"
        staff
        policy={basePolicy}
        replace={{
          id: "01JFILE0000000000000000004",
          category: "deliverable",
          visibility: "customer_visible",
          customerVersionLock: 3,
          canChangeCustomerVersion: true,
        }}
        onChanged={vi.fn()}
      />,
    );

    const input = document.querySelector<HTMLInputElement>("input[type='file']");
    fireEvent.change(input!, { target: { files: [new File(["%PDF-1.4\n..."], "v4.pdf", { type: "application/pdf" })] } });

    const uploadBtn = await screen.findByRole("button", { name: "Upload new version as Customer-visible" });
    fireEvent.click(screen.getByRole("radio", { name: /Keep original for customer/i }));
    expect(screen.getByRole("button", { name: "Upload new version as Staff only" })).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: /Show updated version to customer/i }));
    expect(screen.getByRole("button", { name: "Upload new version as Customer-visible" })).toBeTruthy();

    fireEvent.click(uploadBtn);
    await waitFor(() => {
      expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("/api/files/upload/"))).toBe(true);
    });
    const calledUrl = String(fetchMock.mock.calls.find((call) => String(call[0]).includes("/api/files/upload/"))?.[0] ?? "");
    expect(calledUrl).toContain("visibility=customer_visible");
    expect(calledUrl).toContain("customerVersion=updated");
    expect(calledUrl).toContain("customerVersionLock=3");
  });

  it("tells staff that replacing a task/slot file always uploads as customer visible and omits the keep-original radio", async () => {
    wrap(
      <FileUploadPanel
        orderId="01JORDER000000000000000001"
        staff
        policy={basePolicy}
        slot={{
          key: "doc_task",
          label: "Signed form",
          kind: "document",
          statusKey: "intake",
          maxCount: 1,
          allowedTypes: ["pdf"],
          acceptsUpload: true,
          capture: "upload",
        }}
        replace={{
          id: "01JFILE0000000000000000003",
          category: "supporting",
          visibility: "customer_visible",
          customerVersionLock: null,
          canChangeCustomerVersion: false,
        }}
        onChanged={vi.fn()}
      />,
    );

    expect(
      screen.getByText("Task files always show customers the latest version, so this new version will be customer visible."),
    ).toBeTruthy();
    expect(screen.queryByText("Which version should the customer see?")).toBeNull();
    expect(screen.queryByRole("radio", { name: /Keep original for customer/i })).toBeNull();

    const input = document.querySelector<HTMLInputElement>("input[type='file']");
    fireEvent.change(input!, { target: { files: [new File(["%PDF-1.4\n..."], "slot-v2.pdf", { type: "application/pdf" })] } });
    expect(await screen.findByRole("button", { name: "Upload new version as Customer-visible" })).toBeTruthy();
  });
});
