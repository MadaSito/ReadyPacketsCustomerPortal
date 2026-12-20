/**
 * Increment 21 (R24, R31): Bulk policy upload limits & preview/commit flow, plus /terms publicTerms wiring.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as UiModule from "@/ui";
import { ToastProvider } from "@/ui";

vi.mock("@/ui", async () => {
  const actual = await vi.importActual<typeof UiModule>("@/ui");
  return {
    ...actual,
    useStepUp: () => ({ run: <T,>(fn: () => Promise<T>) => fn() }),
  };
});
import TermsPage from "@/features/auth/pages/TermsPage";
import {
  BulkPoliciesDialog,
  MAX_BULK_FILE_BODY_BYTES,
  MAX_BULK_POLICY_FILES,
  validateBulkPolicyLimits,
  type PreparedBulkPolicyFile,
} from "./BulkPoliciesDialog";

import type * as TrpcModule from "@/lib/trpc";

let mockTrpc: unknown = null;

vi.mock("@/lib/trpc", async () => {
  const actual = await vi.importActual<typeof TrpcModule>("@/lib/trpc");
  return {
    ...actual,
    useTRPC: () => mockTrpc,
  };
});

vi.mock("@/lib/session", () => ({
  useSession: () => ({ me: null, view: { status: "anonymous" }, isLoading: false }),
}));

vi.mock("@/lib/docconvert", () => ({
  MAX_DOCCONVERT_BYTES: 10 * 1024 * 1024,
  importDocumentFile: vi.fn(async (file: File) => ({
    sourceFormat: file.name.endsWith(".pdf") ? "pdf" : "markdown",
    sourceKind: file.name.endsWith(".pdf") ? "pdf" : "markdown",
    fileName: file.name,
    sanitizedHtml: "",
    plainText: `Policy body for ${file.name} with enough content to be valid.`,
    markdown: `# Policy\n\nBody for ${file.name} with enough content to be valid.`,
    warnings: [],
  })),
}));

afterEach(() => {
  cleanup();
  mockTrpc = null;
  vi.clearAllMocks();
});

function setTrpcMock(handlers: {
  publicTerms?: () => unknown;
  bulkPreview?: (input: unknown) => unknown;
  bulkCreate?: (input: unknown) => unknown;
}) {
  mockTrpc = {
    compliance: {
      policies: {
        publicTerms: {
          queryOptions: () => ({
            queryKey: ["compliance.policies.publicTerms"],
            queryFn: async () => (handlers.publicTerms ? handlers.publicTerms() : null),
          }),
        },
        admin: {
          listDocuments: {
            queryKey: () => ["compliance.policies.admin.listDocuments"],
          },
          bulkPreview: {
            mutationOptions: () => ({
              mutationFn: async (input: unknown) =>
                handlers.bulkPreview ? handlers.bulkPreview(input) : { items: [] },
            }),
          },
          bulkCreate: {
            mutationOptions: () => ({
              mutationFn: async (input: unknown) =>
                handlers.bulkCreate ? handlers.bulkCreate(input) : { documents: [], versions: [], skipped: [] },
            }),
          },
        },
      },
    },
  };
}

function wrap(ui: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>{ui}</ToastProvider>
    </QueryClientProvider>,
  );
}

describe("validateBulkPolicyLimits (R24 pre-flight limits)", () => {
  it("rejects more than 50 files", () => {
    const files: PreparedBulkPolicyFile[] = Array.from({ length: MAX_BULK_POLICY_FILES + 1 }, (_, i) => ({
      fileName: `policy-${i}.md`,
      contentFormat: "safe_markdown",
      bodyText: "Valid policy text.",
    }));
    expect(validateBulkPolicyLimits(files)).toMatch(/at most 50 files/i);
  });

  it("rejects a single file exceeding 180,000 UTF-8 bytes", () => {
    const files: PreparedBulkPolicyFile[] = [
      {
        fileName: "huge.txt",
        contentFormat: "plain_text",
        bodyText: "a".repeat(MAX_BULK_FILE_BODY_BYTES + 1),
      },
    ];
    expect(validateBulkPolicyLimits(files)).toMatch(/180,000 byte/i);
  });

  it("rejects total extracted UTF-8 text exceeding 3 MB", () => {
    const files: PreparedBulkPolicyFile[] = Array.from({ length: 20 }, (_, i) => ({
      fileName: `part-${i}.txt`,
      contentFormat: "plain_text",
      bodyText: "a".repeat(170_000),
    }));
    expect(validateBulkPolicyLimits(files)).toMatch(/3 MB/i);
  });

  it("accepts valid files within all limits", () => {
    const files: PreparedBulkPolicyFile[] = [
      { fileName: "terms.md", contentFormat: "safe_markdown", bodyText: "# Terms\n\nValid body text." },
    ];
    expect(validateBulkPolicyLimits(files)).toBeNull();
  });
});

describe("BulkPoliciesDialog (R24 preview and commit)", () => {
  it("refuses >50 files before calling bulkPreview", async () => {
    const bulkPreview = vi.fn();
    setTrpcMock({ bulkPreview });
    wrap(<BulkPoliciesDialog onClose={vi.fn()} />);
    const input = screen.getByLabelText("Choose policy files");
    const files = Array.from({ length: 51 }, (_, i) => new File(["hello"], `p-${i}.txt`, { type: "text/plain" }));
    fireEvent.change(input, { target: { files } });
    await waitFor(() => {
      expect(screen.getByText(/at most 50 files/i)).toBeTruthy();
    });
    expect(bulkPreview).not.toHaveBeenCalled();
  });

  it("previews files and commits selected choices", async () => {
    const onClose = vi.fn();
    const bulkPreview = vi.fn().mockResolvedValue({
      items: [
        {
          index: 0,
          fileName: "privacy.md",
          sha256: "a".repeat(64),
          title: "Privacy",
          slug: "privacy",
          status: "new",
          issues: [],
          existingDocument: null,
          defaultAction: "create",
          allowedActions: ["create", "skip"],
        },
        {
          index: 1,
          fileName: "terms.txt",
          sha256: "b".repeat(64),
          title: "Terms",
          slug: "terms",
          status: "slug_exists",
          issues: [],
          existingDocument: { id: "doc-1", slug: "terms", title: "Terms of Use" },
          defaultAction: "new_version",
          allowedActions: ["new_version", "skip"],
        },
      ],
    });
    const bulkCreate = vi.fn().mockResolvedValue({
      documents: [{ id: "d1", slug: "privacy", title: "Privacy", versionId: "v1", versionLabel: "1.0" }],
      versions: [{ id: "v2", documentId: "doc-1", slug: "terms", versionLabel: "1.1" }],
      skipped: [],
    });

    setTrpcMock({ bulkPreview, bulkCreate });
    wrap(<BulkPoliciesDialog onClose={onClose} />);
    const input = screen.getByLabelText("Choose policy files");
    const files = [
      new File(["# Privacy"], "privacy.md", { type: "text/markdown" }),
      new File(["Terms"], "terms.txt", { type: "text/plain" }),
    ];
    fireEvent.change(input, { target: { files } });

    await waitFor(() => {
      expect(screen.getAllByText("privacy.md").length).toBeGreaterThan(0);
      expect(screen.getAllByText("terms.txt").length).toBeGreaterThan(0);
    });

    fireEvent.click(screen.getByRole("button", { name: "Create drafts" }));
    await waitFor(() => {
      expect(bulkCreate).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(bulkCreate.mock.calls[0]?.[0]).toMatchObject({
      choices: [
        { index: 0, sha256: "a".repeat(64), action: "create" },
        { index: 1, sha256: "b".repeat(64), action: "new_version" },
      ],
    });
  });

  it("rejects any file whose file.size exceeds the per-file limit BEFORE reading it (L-C2)", async () => {
    const bulkPreview = vi.fn();
    setTrpcMock({ bulkPreview });
    const { importDocumentFile } = await import("@/lib/docconvert");
    wrap(<BulkPoliciesDialog onClose={() => {}} />);

    const input = screen.getByLabelText("Choose policy files");

    const hugeTxt = new File(["x"], "huge-policy.txt", { type: "text/plain" });
    Object.defineProperty(hugeTxt, "size", { value: MAX_BULK_FILE_BODY_BYTES + 1 });
    const txtReadSpy = vi.spyOn(hugeTxt, "text");

    fireEvent.change(input, { target: { files: [hugeTxt] } });

    await waitFor(() => {
      expect(screen.getByText(/huge-policy\.txt.*exceeds the 180,000-byte per-file limit/i)).toBeTruthy();
    });
    expect(txtReadSpy).not.toHaveBeenCalled();
    expect(bulkPreview).not.toHaveBeenCalled();

    const hugeMd = new File(["x"], "huge-terms.md", { type: "text/markdown" });
    Object.defineProperty(hugeMd, "size", { value: MAX_BULK_FILE_BODY_BYTES + 1 });
    fireEvent.change(input, { target: { files: [hugeMd] } });

    await waitFor(() => {
      expect(screen.getByText(/huge-terms\.md.*exceeds the 180,000-byte per-file limit/i)).toBeTruthy();
    });
    expect(importDocumentFile).not.toHaveBeenCalled();
    expect(bulkPreview).not.toHaveBeenCalled();

    // L-C5: 400 KB .docx with a logo and a few pages of text must be accepted (goes to docconvert + text limit).
    const logoDocx = new File(["x"], "illustrated-policy.docx", {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
    Object.defineProperty(logoDocx, "size", { value: 400 * 1024 });
    fireEvent.change(input, { target: { files: [logoDocx] } });

    await waitFor(() => {
      expect(importDocumentFile).toHaveBeenCalledWith(logoDocx);
    });

    // Over-limit .docx (> 10 MB MAX_DOCCONVERT_BYTES) is rejected BEFORE reading.
    vi.mocked(importDocumentFile).mockClear();
    const hugeDocx = new File(["x"], "oversized-policy.docx", {
      type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
    Object.defineProperty(hugeDocx, "size", { value: 10 * 1024 * 1024 + 1 });
    fireEvent.change(input, { target: { files: [hugeDocx] } });

    await waitFor(() => {
      expect(screen.getByText(/oversized-policy\.docx.*10 MB/i)).toBeTruthy();
    });
    expect(importDocumentFile).not.toHaveBeenCalled();
  });
});

describe("TermsPage (R31 publicTerms wiring & fallback)", () => {
  it("renders published publicTerms via SafePolicyText without raw HTML execution", async () => {
    const publicTerms = vi.fn().mockResolvedValue({
      title: "Portal Terms of Service",
      versionLabel: "2.0",
      effectiveAt: "2026-12-01T00:00:00.000Z",
      bodyText: "## Rules\n\nPlease follow <script>alert(1)</script> the rules.",
      contentFormat: "safe_markdown",
    });
    setTrpcMock({ publicTerms });
    const { container } = wrap(<TermsPage />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Portal Terms of Service" })).toBeTruthy();
    });
    expect(screen.getByText(/Version 2\.0/)).toBeTruthy();
    expect(container.querySelector("script")).toBeNull();
  });

  it("falls back to built-in /terms page with S24 when publicTerms returns null", async () => {
    const publicTerms = vi.fn().mockResolvedValue(null);
    setTrpcMock({ publicTerms });
    wrap(<TermsPage />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Portal terms of use" })).toBeTruthy();
    });
    expect(screen.getByText(/may change these terms at any time, with or without notice/i)).toBeTruthy();
  });
});
