/**
 * Increment 21 (R25, R28, LA3, S21, S23): Customer and staff stamped accepted-copy UI wiring.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as TrpcModule from "@/lib/trpc";
import { ToastProvider } from "@/ui";
import { MyPoliciesPage } from "./customer/PolicyPages";
import { AcceptanceEvidenceDialog } from "./pages/acceptances/AcceptanceEvidenceDialog";

let mockTrpc: unknown = null;

vi.mock("@/lib/trpc", async () => {
  const actual = await vi.importActual<typeof TrpcModule>("@/lib/trpc");
  return {
    ...actual,
    useTRPC: () => mockTrpc,
  };
});

afterEach(() => {
  cleanup();
  mockTrpc = null;
  vi.clearAllMocks();
});

function wrap(ui: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>{ui}</ToastProvider>
    </QueryClientProvider>,
  );
}

describe("MyPoliciesPage R28 stamped accepted copy", () => {
  it("opens Your accepted copy dialog for available copies and notes erased copies", async () => {
    const myAcceptedCopy = vi.fn().mockResolvedValue({
      acceptancePublicId: "01JACC00000000000000000001",
      state: "available",
      copyPublicId: "01JCPY00000000000000000001",
      sourceContentHash: "a".repeat(64),
      createdAt: "2026-12-20T09:00:00.000Z",
      erasedAt: null,
      fingerprint: "f".repeat(64),
      copy: {
        bodyText: "## Terms\n\nMutual confidentiality applies.",
        contentFormat: "safe_markdown",
        title: "Mutual NDA",
        versionLabel: "1.0",
        legalEntity: "ReadyPackets LLC",
        signerName: "Alex Rivera",
        acceptedAtUtc: "2026-12-20T09:00:00.000Z",
        displayTimeZone: "America/New_York",
        displayedAt: "December 20, 2026, 4:00 AM EST (UTC-05:00)",
        method: "typed_signature",
      },
    });

    mockTrpc = {
      compliance: {
        policies: {
          myStatus: {
            queryOptions: () => ({
              queryKey: ["compliance.policies.myStatus"],
              queryFn: async () => ({
                pendingRequired: [],
                published: [],
                acceptances: [
                  {
                    acceptancePublicId: "01JACC00000000000000000001",
                    title: "Mutual NDA",
                    versionNumber: 1,
                    versionLabel: "1.0",
                    acceptedAt: "2026-12-20T09:00:00.000Z",
                    method: "typed_signature",
                    origin: "portal",
                    acceptedCopy: "available",
                  },
                  {
                    acceptancePublicId: "01JACC00000000000000000002",
                    title: "Older Policy",
                    versionNumber: 1,
                    versionLabel: "1.0",
                    acceptedAt: "2026-12-19T09:00:00.000Z",
                    method: "portal_checkbox",
                    origin: "portal",
                    acceptedCopy: "erased",
                  },
                ],
              }),
            }),
          },
          myAcceptedCopy: {
            queryOptions: (input: { acceptancePublicId: string }) => ({
              queryKey: ["compliance.policies.myAcceptedCopy", input.acceptancePublicId],
              queryFn: async () => myAcceptedCopy(input),
            }),
          },
        },
      },
    };

    wrap(<MyPoliciesPage />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "View accepted copy" })).toBeTruthy();
    });
    expect(screen.getByText(/Accepted copy text was erased/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "View accepted copy" }));

    await waitFor(() => {
      expect(screen.getByText("Client: Alex Rivera")).toBeTruthy();
    });
    expect(screen.getByText("ReadyPackets LLC")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Print or save as PDF/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Copy fingerprint/i })).toBeTruthy();
    expect(myAcceptedCopy).toHaveBeenCalledWith({ acceptancePublicId: "01JACC00000000000000000001" });
  });
});

describe("AcceptanceEvidenceDialog staff stamped copy & earlier copies", () => {
  it("loads the latest stamped copy and lets staff open an earlier copy", async () => {
    const acceptedCopyFn = vi.fn(async (input: { acceptancePublicId: string; copyPublicId?: string }) => ({
      acceptancePublicId: input.acceptancePublicId,
      state: "available" as const,
      copyPublicId: input.copyPublicId ?? "01JCPY00000000000000000002",
      sequence: input.copyPublicId ? 1 : 2,
      method: input.copyPublicId ? "portal_checkbox" : "typed_signature",
      superseded: Boolean(input.copyPublicId),
      sourceContentHash: "a".repeat(64),
      createdAt: "2026-12-20T09:05:00.000Z",
      erasedAt: null,
      fingerprint: input.copyPublicId ? "1".repeat(64) : "2".repeat(64),
      copy: {
        bodyText: "Confidentiality terms.",
        contentFormat: "plain_text",
        title: "Mutual NDA",
        versionLabel: "1.0",
        legalEntity: "ReadyPackets LLC",
        signerName: input.copyPublicId ? "Alex (checkbox)" : "Alex Rivera",
        acceptedAtUtc: "2026-12-20T09:05:00.000Z",
        displayTimeZone: "America/New_York",
        displayedAt: "December 20, 2026, 4:05 AM EST (UTC-05:00)",
        method: input.copyPublicId ? "portal_checkbox" : "typed_signature",
      },
      history: [
        {
          copyPublicId: "01JCPY00000000000000000001",
          sequence: 1,
          method: "portal_checkbox",
          createdAt: "2026-12-20T09:00:00.000Z",
          erased: false,
        },
      ],
    }));

    mockTrpc = {
      compliance: {
        policies: {
          admin: {
            acceptanceLog: {
              detail: {
                queryOptions: (input: { publicId: string }, opts?: { enabled?: boolean }) => ({
                  queryKey: ["acceptanceLog.detail", input.publicId],
                  enabled: opts?.enabled,
                  queryFn: async () => ({
                    publicId: input.publicId,
                    evidenceKind: "account",
                    acceptedAt: "2026-12-20T09:05:00.000Z",
                    customer: {
                      userPublicId: "01JUSR00000000000000000001",
                      name: "Alex Rivera",
                      email: "alex@example.test",
                      customerRef: "CUST-1",
                    },
                    policyDocumentPublicId: "01JDOC00000000000000000001",
                    policySlug: "mutual-nda",
                    policyTitle: "Mutual NDA",
                    versionPublicId: "01JVER00000000000000000001",
                    versionNumber: 1,
                    versionLabel: "1.0",
                    contentHash: "a".repeat(64),
                    shortContentHash: "aaaaaaaa",
                    source: "portal_acceptance",
                    method: "typed_signature",
                    origin: "portal",
                    hasTypedSignature: true,
                    typedSignerName: "Alex Rivera",
                    signerNameRedacted: false,
                    signatureMatch: "exact",
                    freshness: "current",
                    supersededByVersionPublicId: null,
                    supersededByVersionLabel: null,
                    orderPublicId: null,
                    orderReference: null,
                    gateKey: null,
                    stageKey: null,
                    phaseName: null,
                    effectiveAt: "2026-12-01T00:00:00.000Z",
                    publishedAt: "2026-12-01T00:00:00.000Z",
                    addressPseudonym: "pseudo-1",
                    correlationId: "corr-1",
                    bodyText: "Confidentiality terms.",
                    contentFormat: "plain_text",
                  }),
                }),
              },
              acceptedCopy: {
                queryOptions: (
                  input: { acceptancePublicId: string; copyPublicId?: string },
                  opts?: { enabled?: boolean },
                ) => ({
                  queryKey: ["acceptanceLog.acceptedCopy", input.acceptancePublicId, input.copyPublicId ?? "latest"],
                  enabled: opts?.enabled,
                  queryFn: async () => acceptedCopyFn(input),
                }),
              },
            },
          },
        },
      },
    };

    wrap(<AcceptanceEvidenceDialog publicId="01JACC00000000000000000001" onClose={() => {}} />);

    const viewBtn = await screen.findByRole("button", { name: "View stamped copy" });
    fireEvent.click(viewBtn);

    await waitFor(() => {
      expect(screen.getByText("Client: Alex Rivera")).toBeTruthy();
    });
    expect(screen.getByText("Earlier copies")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open copy" }));

    await waitFor(() => {
      expect(screen.getByText("Client: Alex (checkbox)")).toBeTruthy();
    });
    expect(acceptedCopyFn).toHaveBeenLastCalledWith({
      acceptancePublicId: "01JACC00000000000000000001",
      copyPublicId: "01JCPY00000000000000000001",
    });
  });
});
