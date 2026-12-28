import { useState } from "react";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link } from "wouter";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FileRecord, UploadPolicy } from "@server/modules/files/index";
import type * as transportModule from "@/lib/sessionTransport";
import type * as trpcModule from "@/lib/trpc";
import { pageA11y } from "@/test/a11y";
import { expectNoAxeViolations, renderUi } from "@/ui/testing";
import { describeFileRefusal, FileUploadPanel, UNKNOWN_FILE_REFUSAL } from "./FileUploadPanel";
import { FilesAdminContent } from "./FilesAdminPage";
import OrderFilesTab from "./OrderFilesTab";
import { PhaseFileItems, PhaseOverviewFiles, PhaseReviewFiles, PhaseUploadedFiles, PhaseUploadPanel } from "./PhaseFiles";
import { RecordingPreflight } from "./RecordingPreflight";
import { formatAudioTimeRemaining } from "./format";

const {
  fetchMock,
  view,
  phasePolicy,
  customerRemoveMock,
  setCustomerVersionMock,
  lockMock,
  unlockMock,
  lockPhaseMock,
  unlockPhaseMock,
  historyMock,
} = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  view: vi.fn(),
  phasePolicy: vi.fn(),
  customerRemoveMock: vi.fn(),
  setCustomerVersionMock: vi.fn<(input: Record<string, unknown>) => Promise<{ filePublicId: string; customerVersionLock: number | null }>>(
    async () => ({ filePublicId: "01JFILE0000000000000000002", customerVersionLock: null }),
  ),
  lockMock: vi.fn(async () => ({ locked: true, source: "manual" as const })),
  unlockMock: vi.fn(async () => ({ unlocked: true })),
  lockPhaseMock: vi.fn(async () => ({ lockedCount: 1, promotedCount: 0, alreadyLockedCount: 0, capped: false, items: [] })),
  unlockPhaseMock: vi.fn(async () => ({ unlockedCount: 1, alreadyUnlockedCount: 0, capped: false, items: [] })),
  historyMock: vi.fn(async () => ({
    filePublicId: "01JTEST0000000000000000000",
    logicalPublicId: "01JTEST0000000000000000000",
    lock: { locked: true, source: "auto_submission" as const, stageKey: "phase_1_intake", lockedAt: "2026-12-28T10:00:00.000Z" },
    lockLabel: "Locked (submitted)",
    hasMore: true,
    versions: [
      { filePublicId: "01JTEST0000000000000000000", version: 1, byteSize: 4096, visibility: "customer_visible" as const, uploadedByLabel: "Zeus Greene (Customer)", deletedAt: null, supersededAt: null, createdAt: "2026-12-28T09:00:00.000Z" },
    ],
    events: [
      { label: "Locked on submission", actorLabel: "Automation", occurredAt: "2026-12-28T10:00:00.000Z", correlationId: null, stageKey: "phase_1_intake" },
    ],
  })),
}));
vi.mock("@/lib/agreementGate", () => ({
  AgreementDialog: ({ onAccepted }: { onAccepted: () => Promise<void> }) => <button type="button" onClick={() => { void onAccepted(); }}>Accept test agreement</button>,
  parseAgreementRequiredDetails: () => null,
}));
vi.mock("@/lib/sessionTransport", async (original) => ({
  ...await original<typeof transportModule>(),
  sessionFetch: fetchMock,
}));
vi.mock("./archives/ArchiveAction", () => ({
  OrderArchiveAction: () => <button type="button">Download all files (ZIP)</button>,
  PhaseArchiveAction: ({ phaseName }: { phaseName: string }) => <button type="button">Download {phaseName} files (ZIP)</button>,
}));
vi.mock("@/lib/trpc", async (original) => ({
  ...await original<typeof trpcModule>(),
  useTRPCClient: () => ({ files: {
    issueDownloadTicket: { mutate: async () => ({ ticket: "synthetic-test-ticket" }) },
    issuePlaybackTicket: { mutate: async () => ({ ticket: "synthetic-playback-ticket" }) },
    readTranscript: { mutate: async () => ({ transcript: "Synthetic transcript" }) },
    setCustomerVersion: { mutate: setCustomerVersionMock },
    lock: { mutate: lockMock },
    unlock: { mutate: unlockMock },
    lockPhase: { mutate: lockPhaseMock },
    unlockPhase: { mutate: unlockPhaseMock },
    history: { query: historyMock },
  } }),
  useTRPC: () => {
    const mutation = { mutationOptions: () => ({ mutationFn: async () => ({}) }) };
    return {
      orders: { requirements: { forOrder: { queryKey: (input: { orderId: string }) => ["requirements", input.orderId] } } },
      files: {
        list: {
          infiniteQueryOptions: (input?: unknown, options?: { getNextPageParam?: (lastPage: { nextCursor: string | null }) => string | null | undefined }) => ({
            queryKey: ["file-tabs", input ?? "fixture"],
            queryFn: ({ pageParam }: { pageParam?: unknown }) => view(input, pageParam),
            initialPageParam: null,
            getNextPageParam: options?.getNextPageParam ?? (() => undefined),
          }),
          pathKey: () => ["file-tabs"],
        },
        phasePolicy: {
          queryOptions: () => ({ queryKey: ["phase-policy"], queryFn: phasePolicy }),
          pathKey: () => ["phase-policy"],
        },
        teamFiles: { pathKey: () => ["team-files"] },
        recording: { preflight: { queryOptions: () => ({ queryKey: ["preflight"], queryFn: async () => ({
          enabled: true, conversionAvailable: false, maxMinutes: 2, maxBytes: policy.maxFileBytes, acceptedTypes: ["wav"],
        }) }) } },
        remove: mutation,
        customerRemove: { mutationOptions: () => ({ mutationFn: (input: unknown) => customerRemoveMock(input) }) },
        restore: mutation,
        setVisibility: mutation,
      },
    };
  },
}));

const orderId = `01JTEST${"0".repeat(19)}`;
const policy: UploadPolicy = { extensions: ["wav", "pdf", "jpg"], maxFiles: 4, maxFileBytes: 1024 * 1024, maxRequestBytes: 4 * 1024 * 1024 };
const sample: FileRecord = {
  publicId: `01JTEST${"0".repeat(18)}1`,
  orderPublicId: orderId,
  logicalPublicId: `01JTEST${"0".repeat(18)}1`,
  phasePublicId: null,
  statusKey: "intake",
  slotKey: null, derivedFromPublicId: null, conversionState: null, conversionReason: null, durationSeconds: null,
  version: 1,
  visibility: "customer_visible",
  category: "supporting",
  displayName: "Example document.pdf",
  size: 8,
  sha256: "0".repeat(64),
  contentType: "application/pdf",
  extension: "pdf",
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  deletedAt: null,
  supersededAt: null,
};

beforeEach(() => {
  fetchMock.mockReset();
  customerRemoveMock.mockReset().mockResolvedValue({ filePublicId: sample.publicId, removedAt: new Date("2026-01-02T00:00:00.000Z") });
  setCustomerVersionMock.mockReset().mockResolvedValue({ filePublicId: sample.publicId, customerVersionLock: null });
  view.mockReset().mockResolvedValue({ items: [sample], nextCursor: null, canUpload: false, uploadPolicy: null });
  phasePolicy.mockReset().mockResolvedValue(null);
});

describe("phase uploader", () => {
  const phaseDefaults = { enabled: true, disabledReason: null, maxSeconds: 60, policy,
    remainingDocuments: 3, remainingAudio: 3, remainingAudioSeconds: 7200 };

  it("reports in-flight customer uploads until results are definitive, never counts refused or failed rows as pending, and clears on unmount", async () => {
    phasePolicy.mockResolvedValue({ ...phaseDefaults, policy: { ...policy, extensions: ["wav", "pdf", "jpg", "docx"] } });
    let finish = (_response: Response) => {};
    fetchMock.mockReturnValue(new Promise<Response>((resolve) => { finish = resolve; }));
    const pending = vi.fn();
    const user = userEvent.setup();
    const props = { orderId, stageKey: "intake_phase", intent: "document", onPendingChange: pending } as const;
    const { container, unmount } = renderUi(<PhaseUploadPanel {...props} />);
    await screen.findByRole("button", { name: "Choose files" });
    expect(screen.getByText(/Files upload as soon as you choose them\./u)).toBeInTheDocument();
    const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const evidence = new File(["synthetic"], "evidence.pdf", { type: "application/pdf" });
    await user.upload(fileInput, [evidence, new File(["synthetic"], "ice-queen-brief.docx", { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" })]);
    await screen.findByRole("progressbar", { name: "Sending and validating selected files…" });
    await waitFor(() => expect(pending).toHaveBeenLastCalledWith(2));
    finish(new Response(JSON.stringify({ results: [
      { index: 0, outcome: "completed" },
      { index: 1, outcome: "refused", reason: "INVALID_FILE_RANGE", message: "The requested byte range is invalid." },
    ] })));
    expect(await screen.findByText("1 of 2 uploads confirmed.")).toBeInTheDocument();
    expect(screen.queryByText("The requested byte range is invalid.")).not.toBeInTheDocument();
    expect(screen.getByText(describeFileRefusal("INVALID_FILE_RANGE"))).toBeInTheDocument();
    await waitFor(() => expect(pending).toHaveBeenLastCalledWith(0));
    fetchMock.mockReturnValueOnce(new Promise<Response>(() => {}));
    await user.upload(fileInput, evidence);
    await waitFor(() => expect(pending).toHaveBeenLastCalledWith(1));
    unmount();
    await waitFor(() => expect(pending).toHaveBeenLastCalledWith(0));
  });

  it("shows the remaining audio allowance as hours and minutes", async () => {
    phasePolicy.mockResolvedValue({ ...phaseDefaults, remainingAudioSeconds: 5400 });
    renderUi(<PhaseUploadPanel orderId={orderId} stageKey="intake_phase" intent="prerecorded_audio" />);
    expect(await screen.findByText("3 files remaining · 1 hour 30 minutes of audio remaining")).toBeInTheDocument();
    expect([7200, 2700, 59, 0].map(formatAudioTimeRemaining)).toEqual(["2 hours", "45 minutes", "less than 1 minute", "0 minutes"]);
  });
});

describe("file upload", () => {
  it("keeps the phase and prerecorded intent distinct from microphone recording and uploads immediately for customers", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ results: [{ index: 0, outcome: "completed" }] })));
    const { container } = renderUi(<FileUploadPanel orderId={orderId} staff={false}
      phase={{ key: "intake_phase", intent: "prerecorded_audio" }} policy={{ ...policy, extensions: ["wav"] }}
      audio={{ enabled: true, maxMinutes: 5 }} onChanged={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Record" })).not.toBeInTheDocument();
    await user.upload(container.querySelector("input[type=file]")!, new File(["synthetic"], "evidence.wav", { type: "audio/wav" }));
    expect(await screen.findByText("1 of 1 uploads confirmed.")).toBeInTheDocument();
    const url = String(fetchMock.mock.calls[0]?.[0]);
    expect(url).toContain("stageKey=intake_phase&intent=prerecorded_audio");
    expect(url).not.toContain("source=recording");
  });

  it("binds the selected workflow status and slot and includes an optional transcript on immediate customer upload", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ results: [{ index: 0, outcome: "completed" }] })));
    const { container } = renderUi(<FileUploadPanel orderId={orderId} staff={false} policy={policy}
      slot={{ key: "voice_evidence", statusKey: "intake", label: "Voice evidence", kind: "audio", maxCount: 1, allowedTypes: ["wav"] }}
      audio={{ enabled: true, maxMinutes: 5 }} onChanged={vi.fn()} />);
    await user.type(screen.getByLabelText("Audio transcript (optional)"), "Synthetic statement for Zeus Greene");
    expect(fetchMock).not.toHaveBeenCalled();
    await user.upload(container.querySelector("input[type=file]")!, new File(["synthetic"], "evidence.wav", { type: "audio/wav" }));
    expect(await screen.findByText("1 of 1 uploads confirmed.")).toBeInTheDocument();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toContain("slotKey=voice_evidence&statusKey=intake");
    expect((init.body as FormData).get("transcript")).toBe("Synthetic statement for Zeus Greene");
  });

  it("shows immediate customer upload progress, plain-language refusal reasons without retry, single polite status, and aria-disabled focus retention (A1, A2, D1, D3)", async () => {
    const changed = vi.fn();
    const user = userEvent.setup();
    let complete: (value: Response) => void = () => {};
    fetchMock.mockReturnValue(new Promise<Response>((resolve) => { complete = resolve; }));
    const { container } = renderUi(<FileUploadPanel orderId={orderId} staff={false} policy={policy} onChanged={changed} />);
    await expectNoAxeViolations(container);
    expect(screen.queryByLabelText("Visibility")).not.toBeInTheDocument();
    const panelRoot = container.firstElementChild as HTMLElement;
    const initialLiveRegions = panelRoot.querySelectorAll('[aria-live="polite"]');
    expect(initialLiveRegions).toHaveLength(1);
    expect(initialLiveRegions[0]).toHaveTextContent("");
    const chooseButton = screen.getByRole("button", { name: "Choose files" });
    chooseButton.focus();
    const input = container.querySelector<HTMLInputElement>("input[type=file]")!;
    await user.upload(input, [new File(["synthetic"], "audio.wav"), new File(["synthetic"], "document.pdf")]);
    expect(screen.queryByText(/file\(s\) selected\./u)).not.toBeInTheDocument();
    expect(chooseButton).toHaveAttribute("aria-disabled", "true");
    expect(chooseButton).not.toBeDisabled();
    expect(await screen.findByRole("progressbar", { name: "Sending and validating selected files…" })).not.toHaveAttribute("value");
    expect(panelRoot.querySelectorAll('[aria-live="polite"]')).toHaveLength(1);
    complete(new Response(JSON.stringify({ results: [
      { index: 0, outcome: "completed" },
      { index: 1, outcome: "refused", reason: "UNMAPPED_REASON_CODE", message: "The requested byte range is invalid." },
    ] }), { status: 200, headers: { "Content-Type": "application/json" } }));
    expect(await screen.findByText("1 of 2 uploads confirmed.")).toBeInTheDocument();
    expect(screen.getByText(UNKNOWN_FILE_REFUSAL)).toBeInTheDocument();
    expect(screen.queryByText("The requested byte range is invalid.")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    expect(chooseButton).not.toHaveAttribute("aria-disabled");
    await waitFor(() => expect(chooseButton).toHaveFocus());
    expect(changed).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining(`/api/files/upload/${orderId}?`),
      expect.objectContaining({ method: "POST", body: expect.any(FormData) }));
  });

  it("keeps a lost connection unknown with Try again, restores focus across customer and staff retries, and reports pendingCount as zero (F2, A3, A4)", async () => {
    const user = userEvent.setup();
    const pending = vi.fn();
    fetchMock
      .mockRejectedValueOnce(new Error("synthetic transport interruption"))
      .mockRejectedValueOnce(new Error("synthetic transport interruption"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ results: [{ index: 0, outcome: "completed" }] })));
    const { container, unmount } = renderUi(<FileUploadPanel orderId={orderId} staff policy={policy} onPendingChange={pending} onChanged={vi.fn()} />);
    expect(screen.getByText(/Selected files are not uploaded until you confirm\./u)).toBeInTheDocument();
    await user.upload(container.querySelector("input[type=file]")!, new File(["synthetic"], "audio.wav"));
    expect(screen.getByText("Not uploaded yet")).toBeInTheDocument();
    const confirmBtn = screen.getByRole("button", { name: "Upload 1 file as Customer-visible" });
    expect(confirmBtn).toHaveAccessibleDescription(/Not uploaded yet/u);
    await waitFor(() => expect(confirmBtn).toHaveFocus());
    await waitFor(() => expect(pending).toHaveBeenLastCalledWith(1));
    await user.click(confirmBtn);
    expect(await screen.findByText("Unknown outcome")).toBeInTheDocument();
    expect(screen.getByText("0 of 1 uploads confirmed.")).toBeInTheDocument();
    await waitFor(() => expect(pending).toHaveBeenLastCalledWith(0));
    const staffRetry = screen.getByRole("button", { name: "Try again" });
    await user.click(staffRetry);
    const staffRetryAgain = await screen.findByRole("button", { name: "Try again" });
    await waitFor(() => expect(staffRetryAgain).toHaveFocus());
    await user.click(staffRetryAgain);
    expect(await screen.findByText("1 of 1 uploads confirmed.")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Clear results" })).toHaveFocus());
    await waitFor(() => expect(pending).toHaveBeenLastCalledWith(0));
    unmount();

    fetchMock
      .mockRejectedValueOnce(new Error("synthetic customer transport drop"))
      .mockRejectedValueOnce(new Error("synthetic customer transport drop"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ results: [{ index: 0, outcome: "completed" }] })));
    const customerRender = renderUi(<FileUploadPanel orderId={orderId} staff={false} policy={policy} onChanged={vi.fn()} />);
    await user.upload(customerRender.container.querySelector("input[type=file]")!, new File(["synthetic"], "zeus-greene.pdf", { type: "application/pdf" }));
    const customerRetry = await screen.findByRole("button", { name: "Try again" });
    await user.click(customerRetry);
    const customerRetryAgain = await screen.findByRole("button", { name: "Try again" });
    await waitFor(() => expect(customerRetryAgain).toHaveFocus());
    await user.click(customerRetryAgain);
    expect(await screen.findByText("1 of 1 uploads confirmed.")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Clear results" })).toHaveFocus());
  });

  it("uses the device capture control for a recording-only task and uploads immediately when captured", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ results: [{ index: 0, outcome: "completed" }] })));
    renderUi(<FileUploadPanel orderId={orderId} staff={false} policy={policy}
      slot={{ key: "voice_evidence", statusKey: "intake", label: "Voice evidence", kind: "audio", maxCount: 1, allowedTypes: ["wav"], capture: "record", maxMinutes: 2 }}
      audio={{ enabled: true, maxMinutes: 30 }} onChanged={vi.fn()} />);
    expect(screen.queryByLabelText("Choose files")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Record" }));
    const dialog = screen.getByRole("dialog", { name: "Check your recording setup" });
    expect(await within(dialog).findByText(/Limit: 2 minutes/u)).toBeInTheDocument();
    expect(within(dialog).getByText(/Warning: browser recorder unavailable/u)).toBeInTheDocument();
    await expectNoAxeViolations(dialog);
    await user.click(within(dialog).getByRole("button", { name: "Use device recorder" }));
    const capture = screen.getByLabelText("Record with your device");
    expect(capture).toHaveAttribute("accept", "audio/*");
    expect(capture).toHaveAttribute("capture");
    await user.upload(capture, new File(["synthetic"], "audio.wav", { type: "audio/wav" }));
    expect(await screen.findByText("1 of 1 uploads confirmed.")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("source=recording&slotKey=voice_evidence"), expect.anything());
  });

  it("keeps keyboard focus on the microphone test through cancel and local playback", async () => {
    class TestRecorder extends EventTarget {
      static isTypeSupported = () => false;
      state: RecordingState = "inactive";
      mimeType = "audio/wav";
      start = vi.fn((timeslice: number) => { expect(timeslice).toBe(1000); this.state = "recording"; });
      stop() {
        this.state = "inactive";
        this.dispatchEvent(Object.assign(new Event("dataavailable"), { data: new Blob(["synthetic"], { type: this.mimeType }) }));
        this.dispatchEvent(new Event("stop"));
      }
    }
    const previous = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
    const trackStop = vi.fn();
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:recording-test");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.stubGlobal("MediaRecorder", TestRecorder);
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: {
      getUserMedia: async () => ({ getTracks: () => [{ stop: trackStop }] }),
      enumerateDevices: async () => [{ deviceId: "default", kind: "audioinput", label: "Sandbox microphone" }],
    } });
    const { unmount } = renderUi(<RecordingPreflight orderId={orderId} deviceId="" onDevice={vi.fn()} onClose={vi.fn()}
      onContinue={vi.fn()} onAgreementRequired={vi.fn()} />);
    try {
      const button = await screen.findByRole("button", { name: "Test microphone" });
      const user = userEvent.setup();
      button.focus();
      await user.keyboard("{Enter}");
      expect(screen.getByRole("button", { name: "Cancel microphone test" })).toHaveFocus();
      await user.keyboard("{Enter}");
      expect(screen.getByRole("button", { name: "Test microphone" })).toHaveFocus();
      await user.keyboard("{Enter}");
      expect(await screen.findByRole("button", { name: "Test again" }, { timeout: 10_000 })).toHaveFocus();
      expect(screen.getByLabelText("Play your microphone test")).toHaveAttribute("src", "blob:recording-test");
      expect(trackStop).toHaveBeenCalledTimes(2);
      expect(create).toHaveBeenCalledOnce();
      expect(fetchMock).not.toHaveBeenCalled();
      unmount();
      expect(revoke).toHaveBeenCalledWith("blob:recording-test");
    } finally {
      create.mockRestore();
      revoke.mockRestore();
      vi.unstubAllGlobals();
      if (previous) Object.defineProperty(navigator, "mediaDevices", previous);
      else Reflect.deleteProperty(navigator, "mediaDevices");
    }
  });

  it("replays only files that the agreement gate refused, never earlier confirmed files", async () => {
    const user = userEvent.setup();
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ results: [
        { index: 0, outcome: "completed" },
        { index: 1, outcome: "refused", reason: "AGREEMENT_REQUIRED", details: { policyPublicId: orderId, signatureMode: "checkbox" } },
      ] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ results: [{ index: 0, outcome: "completed" }] })));
    const { container } = renderUi(<FileUploadPanel orderId={orderId} staff={false} policy={policy} onChanged={vi.fn()} />);
    await user.upload(container.querySelector("input[type=file]")!, [
      new File(["first"], "first.pdf", { type: "application/pdf" }), new File(["second"], "second.pdf", { type: "application/pdf" }),
    ]);
    await user.click(await screen.findByRole("button", { name: "Accept test agreement" }));
    expect(await screen.findByText("2 of 2 uploads confirmed.")).toBeInTheDocument();
    expect((fetchMock.mock.calls[1]![1].body as FormData).getAll("files")).toEqual([expect.objectContaining({ name: "second.pdf" })]);
  });

  it("guards staff queued files on beforeunload and in-app link clicks (cancel then confirm), without history monkey-patching (D2, S1)", async () => {
    const origPushState = window.history.pushState;
    const origReplaceState = window.history.replaceState;
    const user = userEvent.setup();
    const { container, location } = renderUi(
      <div>
        <Link href={`/console/orders/${orderId}/phases`}>Phases tab</Link>
        <FileUploadPanel orderId={orderId} staff policy={policy} onChanged={vi.fn()} />
      </div>,
      { path: `/console/orders/${orderId}/files` },
    );
    await user.upload(container.querySelector<HTMLInputElement>("input[type=file]")!, new File(["synthetic"], "ice-queen-packet.pdf", { type: "application/pdf" }));
    expect(window.history.pushState).toBe(origPushState);
    expect(window.history.replaceState).toBe(origReplaceState);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByText("Not uploaded yet")).toBeInTheDocument();
    const uploadBtn = screen.getByRole("button", { name: "Upload 1 file as Customer-visible" });
    await waitFor(() => expect(uploadBtn).toHaveFocus());

    await user.selectOptions(screen.getByLabelText("Visibility"), "staff_only");
    expect(screen.getByRole("button", { name: "Upload 1 file as Staff only" })).toBeInTheDocument();

    const unloadEvent = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unloadEvent);
    expect(unloadEvent.defaultPrevented).toBe(true);

    const beforePath = location.history.at(-1);
    await user.click(screen.getByRole("link", { name: "Phases tab" }));
    expect(location.history.at(-1)).toBe(beforePath);
    const leaveDialog = await screen.findByRole("alertdialog", { name: "Leave without uploading?" });
    await expectNoAxeViolations(leaveDialog);
    await user.click(within(leaveDialog).getByRole("button", { name: "Stay on page" }));
    expect(location.history.at(-1)).toBe(beforePath);
    expect(screen.getByRole("button", { name: "Upload 1 file as Staff only" })).toBeInTheDocument();

    await user.click(screen.getByRole("link", { name: "Phases tab" }));
    const confirmLeaveDialog = await screen.findByRole("alertdialog", { name: "Leave without uploading?" });
    await user.click(within(confirmLeaveDialog).getByRole("button", { name: "Discard selection and leave" }));
    await waitFor(() => expect(location.history.at(-1)).toBe(`/console/orders/${orderId}/phases`));

    const unloadAfterLeave = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unloadAfterLeave);
    expect(unloadAfterLeave.defaultPrevented).toBe(false);
  });

  it("coordinates leave protection safely across two mounted staff panels and cleans up listeners when nothing is queued (S1)", async () => {
    function DualPanels() {
      const [showFirst, setShowFirst] = useState(true);
      return (
        <div>
          <Link href={`/console/orders/${orderId}/sync`}>SharePoint sync tab</Link>
          <button type="button" onClick={() => setShowFirst(false)}>Close first panel</button>
          {showFirst ? <div data-testid="panel-a"><FileUploadPanel orderId={orderId} staff policy={policy} onChanged={vi.fn()} /></div> : null}
          <div data-testid="panel-b"><FileUploadPanel orderId={orderId} staff policy={policy} onChanged={vi.fn()} /></div>
        </div>
      );
    }
    const user = userEvent.setup();
    const { location } = renderUi(<DualPanels />, { path: `/console/orders/${orderId}/files` });
    const panelAInput = screen.getByTestId("panel-a").querySelector<HTMLInputElement>("input[type=file]")!;
    const panelBInput = screen.getByTestId("panel-b").querySelector<HTMLInputElement>("input[type=file]")!;
    await user.upload(panelAInput, new File(["synthetic"], "zeus-greene-a.pdf", { type: "application/pdf" }));
    await user.upload(panelBInput, new File(["synthetic"], "zeus-greene-b.pdf", { type: "application/pdf" }));

    await user.click(screen.getByRole("link", { name: "SharePoint sync tab" }));
    const dialogs = await screen.findAllByRole("alertdialog", { name: "Leave without uploading?" });
    expect(dialogs).toHaveLength(1);
    await user.click(within(dialogs[0]!).getByRole("button", { name: "Stay on page" }));
    expect(location.history.at(-1)).toBe(`/console/orders/${orderId}/files`);

    await user.click(screen.getByRole("button", { name: "Close first panel" }));
    const unloadStillQueued = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unloadStillQueued);
    expect(unloadStillQueued.defaultPrevented).toBe(true);

    await user.click(screen.getByRole("link", { name: "SharePoint sync tab" }));
    const secondDialog = await screen.findByRole("alertdialog", { name: "Leave without uploading?" });
    await user.click(within(secondDialog).getByRole("button", { name: "Discard selection and leave" }));
    await waitFor(() => expect(location.history.at(-1)).toBe(`/console/orders/${orderId}/sync`));

    const unloadCleared = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unloadCleared);
    expect(unloadCleared.defaultPrevented).toBe(false);
  });
});

describe("order file tab", () => {
  it.each([true, false])("sends the right general upload binding with stageUploadsRequired=%s", async (stageUploadsRequired) => {
    view.mockResolvedValue({ items: [], nextCursor: null, canUpload: true, uploadPolicy: policy, stageUploadsRequired,
      currentStageKey: "intake_phase", phases: [{ key: "intake_phase", label: "Intake" }], uploadSlots: null });
    phasePolicy.mockResolvedValue({ enabled: true, maxSeconds: 60, policy, remainingDocuments: 3, remainingAudio: 3,
      remainingAudioSeconds: 7200 });
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ results: [{ index: 0, outcome: "completed" }] })));
    const user = userEvent.setup();
    const { container } = renderUi(<OrderFilesTab orderId={orderId} area="customer" />);
    await screen.findByRole("button", { name: "Choose files" });
    if (stageUploadsRequired) expect(screen.getByLabelText("Upload phase")).toHaveValue("intake_phase");
    else expect(screen.queryByLabelText("Upload phase")).not.toBeInTheDocument();
    await user.upload(container.querySelector("input[type=file]")!, new File(["synthetic"], "evidence.pdf", { type: "application/pdf" }));
    expect(await screen.findByText("1 of 1 uploads confirmed.")).toBeInTheDocument();
    const { searchParams } = new URL(String(fetchMock.mock.calls[0]?.[0]), "https://example.test");
    expect(searchParams.get("stageKey")).toBe(stageUploadsRequired ? "intake_phase" : null);
    expect(searchParams.get("intent")).toBe(stageUploadsRequired ? "document" : null);
  });

  it("does not offer an unbound upload for a phased task without a current phase", async () => {
    view.mockResolvedValue({ items: [], nextCursor: null, canUpload: true, uploadPolicy: policy, stageUploadsRequired: true,
      currentStageKey: null, phases: [], uploadSlots: { statusKey: "intake", slots: [
        { key: "voice_evidence", label: "Voice evidence", kind: "audio", maxCount: 1, allowedTypes: ["wav"] },
      ] } });
    const user = userEvent.setup();
    const { container } = renderUi(<OrderFilesTab orderId={orderId} area="customer" />);
    await user.selectOptions(await screen.findByLabelText("Upload to"), "voice_evidence");
    expect(screen.getByText("No current phase is available for this requirement.")).toBeInTheDocument();
    expect(container.querySelector("input[type=file]")).toBeNull();
  });

  it("includes the visible edit text and filename in the console document link name", async () => {
    const file = { ...sample, displayName: "qa-synthetic.docx", extension: "docx" };
    view.mockResolvedValue({ items: [file], nextCursor: null, canUpload: false, uploadPolicy: null });
    const { container } = renderUi(<><h1>Order</h1><OrderFilesTab orderId={orderId} area="console" /></>);
    const links = await screen.findAllByRole("link", { name: "Edit document: qa-synthetic.docx" });
    for (const link of links) expect(link).toHaveTextContent("Edit document");
    await expectNoAxeViolations(container);
  });

  it("binds a format-3 task upload to the current phase and keeps its status and slot", async () => {
    view.mockResolvedValue({ items: [], nextCursor: null, canUpload: true, uploadPolicy: policy, stageUploadsRequired: true,
      currentStageKey: "intake_phase", phases: [{ key: "intake_phase", label: "Intake evidence" }],
      uploadSlots: { statusKey: "intake", slots: [
        { key: "voice_evidence", label: "Voice evidence", kind: "audio", maxCount: 1, allowedTypes: ["wav"] },
      ] } });
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ results: [{ index: 0, outcome: "completed" }] })));
    const user = userEvent.setup();
    const { container } = renderUi(<OrderFilesTab orderId={orderId} area="customer" />);
    await user.selectOptions(await screen.findByLabelText("Upload to"), "voice_evidence");
    await user.upload(container.querySelector("input[type=file]")!, new File(["synthetic"], "evidence.wav", { type: "audio/wav" }));
    expect(await screen.findByText("1 of 1 uploads confirmed.")).toBeInTheDocument();
    const url = new URL(String(fetchMock.mock.calls[0]?.[0]), "https://example.test");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      stageKey: "intake_phase", intent: "prerecorded_audio", slotKey: "voice_evidence", statusKey: "intake",
    });
  });

  it("renders one flat file library with Phase and Uploaded by columns, newest versions first, and reachable phase ZIP download (F1/F2/F3)", async () => {
    const user = userEvent.setup();
    view.mockResolvedValue({ items: [
      { ...sample, stageKey: "review", phaseLabel: "Final review", uploadedByLabel: "You", displayName: "Older version.pdf" },
      { ...sample, publicId: `${sample.publicId.slice(0, -1)}2`, stageKey: "review", phaseLabel: "Final review", uploadedByLabel: "You", displayName: "Latest version.pdf", version: 2 },
      { ...sample, publicId: `${sample.publicId.slice(0, -1)}3`, stageKey: "intake", phaseLabel: "Intake evidence", uploadedByLabel: "ReadyPackets team", displayName: "Team file.pdf", category: "deliverable" },
      { ...sample, publicId: `${sample.publicId.slice(0, -1)}4`, logicalPublicId: `${sample.logicalPublicId.slice(0, -1)}4`, stageKey: null, phaseLabel: "No phase", uploadedByLabel: "Order member", displayName: "Shared note.pdf", category: "supporting" },
    ], nextCursor: null, canUpload: false, uploadPolicy: null,
    phases: [{ key: "intake", label: "Intake evidence" }, { key: "review", label: "Final review" }] });
    const { container } = renderUi(<><h1>Order</h1><OrderFilesTab orderId={orderId} area="customer" /></>);

    const table = await screen.findByRole("table", { name: "Files for this order" });
    expect(screen.getAllByRole("table")).toHaveLength(1);
    expect(screen.queryByRole("heading", { level: 4 })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 5 })).not.toBeInTheDocument();

    const headers = within(table).getAllByRole("columnheader").map((th) => th.textContent);
    expect(headers).toEqual(["File name", "Phase", "Uploaded by", "Category", "Visibility", "Version", "Uploaded", "Actions"]);

    expect(within(table).getByText("Intake evidence")).toBeInTheDocument();
    expect(within(table).getAllByText("Final review").length).toBeGreaterThanOrEqual(2);
    expect(within(table).getByText("No phase")).toBeInTheDocument();
    expect(within(table).getByText("ReadyPackets team")).toBeInTheDocument();
    expect(within(table).getByText("Order member")).toBeInTheDocument();
    expect(within(table).getByText("Deliverable")).toBeInTheDocument();

    const cardList = screen.getByRole("list", { name: "Files for this order" });
    expect(within(cardList).getAllByText("Phase").length).toBe(4);
    expect(within(cardList).getAllByText("Uploaded by").length).toBe(4);
    expect(within(cardList).getByText("ReadyPackets team")).toBeInTheDocument();
    expect(within(cardList).getByText("Intake evidence")).toBeInTheDocument();
    expect(within(cardList).getByText("No phase")).toBeInTheDocument();

    const phaseSelect = screen.getByRole("combobox", { name: "Phase for ZIP download" });
    expect(screen.getByRole("button", { name: "Download Intake evidence files (ZIP)" })).toBeInTheDocument();
    await user.selectOptions(phaseSelect, "review");
    expect(screen.getByRole("button", { name: "Download Final review files (ZIP)" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Download all files (ZIP)" })).not.toBeInTheDocument();

    const latest = within(table).getByText("Latest version.pdf");
    const older = within(table).getByText("Older version.pdf");
    expect(latest.compareDocumentPosition(older) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await expectNoAxeViolations(container);
  });

  it("renders a completed phase as a read-only, downloadable list", async () => {
    let finish = (_response: Response) => {};
    fetchMock.mockReturnValue(new Promise<Response>((resolve) => { finish = resolve; }));
    const { container } = renderUi(<><h1>Order</h1><h2>Phases</h2><h3>Completed phase</h3><h4>Documents</h4>
      <PhaseUploadPanel orderId={orderId} stageKey="intake_phase" intent="document" readOnly /></>);
    const list = await screen.findByRole("list", { name: "Uploaded in this phase" });
    const download = within(list).getByRole("button", { name: `Download ${sample.displayName}` });
    expect(within(list).getByText("PDF · 8 B ·", { exact: false })).toBeInTheDocument();
    expect(list.querySelector("time")).toHaveAttribute("datetime", sample.createdAt.toISOString());
    expect(screen.queryByRole("button", { name: "Choose files" })).not.toBeInTheDocument();
    expect(container.querySelector("input[type=file]")).toBeNull();
    await expectNoAxeViolations(container);
    download.focus();
    await userEvent.setup().keyboard("{Enter}");
    expect(download).toHaveAttribute("aria-disabled", "true");
    expect(download).toHaveFocus();
    finish(new Response(null, { status: 404 }));
    expect(await screen.findByText("Download not available")).toBeInTheDocument();
    expect(download).toHaveFocus();
  });

  it("shows the uploaded audio list, excludes uploadedByTeam staff files, and launches the same ticket-based playback as the order library", async () => {
    const file = { ...sample, displayName: "Recorded evidence.webm", contentType: "audio/webm", extension: "webm", uploadedByTeam: false };
    const teamUploadedAudio = {
      ...sample,
      publicId: `01JTEST${"6".repeat(19)}`,
      logicalPublicId: `01JTEST${"6".repeat(19)}`,
      displayName: "Staff guidance.webm",
      contentType: "audio/webm",
      extension: "webm",
      category: "supporting" as const,
      visibility: "customer_visible" as const,
      uploadedByTeam: true,
    };
    const grantPublicId = `${sample.publicId.slice(0, -1)}4`;
    view.mockResolvedValue({ items: [file, teamUploadedAudio, { ...sample, displayName: "Staff note.wav", contentType: "audio/wav", visibility: "staff_only" }],
      nextCursor: null, canUpload: false, uploadPolicy: null });
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ grantPublicId })));
    const user = userEvent.setup();
    renderUi(<PhaseUploadedFiles orderId={orderId} stageKey="intake_phase" intent="recording" />);
    expect(screen.getByRole("heading", { level: 5, name: "Uploaded in this phase" })).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: `Listen to ${file.displayName}` }));
    expect(screen.queryByText("Staff note.wav")).not.toBeInTheDocument();
    expect(screen.queryByText("Staff guidance.webm")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Load audio and transcript" }));
    expect(await screen.findByLabelText(`Play ${file.displayName}`)).toHaveAttribute("src", expect.stringContaining(`/api/files/playback/${grantPublicId}`));
  });

  it("shows an empty state for a phase with no uploads", async () => {
    view.mockResolvedValue({ items: [], nextCursor: null, canUpload: false, uploadPolicy: null });
    renderUi(<PhaseUploadedFiles orderId={orderId} stageKey="intake_phase" intent="document" />);
    expect(await screen.findByText("Nothing uploaded yet.")).toBeInTheDocument();
  });

  it("uses the playback grant handle as the media URL without putting the ticket in it", async () => {
    const grantPublicId = `${sample.publicId.slice(0, -1)}4`;
    const file = { ...sample, displayName: "Voice clip.wav", contentType: "audio/wav", extension: "wav" };
    view.mockResolvedValue({ items: [file], nextCursor: null, canUpload: false, uploadPolicy: null });
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ grantPublicId })));
    const user = userEvent.setup();
    renderUi(<OrderFilesTab orderId={orderId} area="customer" />);
    await user.click((await screen.findAllByRole("button", { name: `Listen to ${file.displayName}` }))[0]!);
    await user.click(screen.getByRole("button", { name: "Load audio and transcript" }));
    const player = await screen.findByLabelText(`Play ${file.displayName}`);
    expect(player.getAttribute("src")).toContain(`/api/files/playback/${grantPublicId}`);
    expect(player.getAttribute("src")).not.toContain("synthetic-playback-ticket");
    expect(screen.getByText("Synthetic transcript")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("/api/files/playback"), expect.objectContaining({
      method: "POST", body: JSON.stringify({ ticket: "synthetic-playback-ticket" }),
    }));
  });

  it("preselects a task from the Files tab link and focuses the task heading", async () => {
    view.mockResolvedValue({ items: [], nextCursor: null, canUpload: true, uploadPolicy: policy,
      uploadSlots: { statusKey: "intake", slots: [
        { key: "voice_evidence", label: "Voice task", kind: "audio", maxCount: 1, allowedTypes: ["wav"], capture: "either" },
      ] }, audio: { enabled: true, maxMinutes: 30 } });
    renderUi(<OrderFilesTab orderId={orderId} area="customer" />, { path: `/orders/${orderId}/files?slot=voice_evidence` });
    const heading = await screen.findByRole("heading", { name: "Voice task" });
    expect(heading).toContainElement(document.activeElement as HTMLElement);
    expect(screen.getByLabelText("Upload to")).toHaveValue("voice_evidence");
    expect(screen.getByRole("button", { name: "Record" })).toBeInTheDocument();
  });

  it("renders a read-only attachment access path without staff controls", async () => {
    const { container } = renderUi(<><h1>Example order</h1><OrderFilesTab orderId={orderId} area="customer" /></>);
    expect(await screen.findByText("File changes unavailable")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: `Download ${sample.displayName}` }).length).toBeGreaterThan(0);
    expect(screen.queryByRole("checkbox", { name: "Include trash" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: `Actions for ${sample.displayName}` })).not.toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("shows staff uploads in File library beyond 25 files, announces Uploaded — now in File library, and focuses the new row (D2)", async () => {
    const phases = Array.from({ length: 7 }, (_, idx) => ({ key: `phase_${idx}`, label: `Phase ${idx}` }));
    const firstPageItems: FileRecord[] = Array.from({ length: 25 }, (_, idx) => ({
      ...sample,
      publicId: `01JTEST${String(idx + 1).padStart(19, "0")}`,
      logicalPublicId: `01JTEST${String(idx + 1).padStart(19, "0")}`,
      groupStageKey: "phase_0",
      displayName: `zeus-greene-prior-${idx + 1}.pdf`,
    }));
    const staffUpload: FileRecord = {
      ...sample,
      publicId: `01JTEST${"9".repeat(19)}`,
      logicalPublicId: `01JTEST${"9".repeat(19)}`,
      statusKey: "phase_2",
      groupStageKey: "phase_2",
      category: "deliverable",
      visibility: "customer_visible",
      displayName: "RP-A1B2-ZEUGRE-ICEQUEEN-001-summary.pdf",
    };
    let uploaded = false;
    view.mockImplementation(async (_input: unknown, pageParam: unknown) => {
      if (pageParam === "cursor-page-2") {
        return {
          items: uploaded ? [staffUpload] : [],
          nextCursor: null,
          canUpload: true,
          uploadPolicy: policy,
          stageUploadsRequired: false,
          currentStageKey: "phase_2",
          phases,
          uploadSlots: null,
        };
      }
      return {
        items: firstPageItems,
        nextCursor: uploaded ? "cursor-page-2" : null,
        canUpload: true,
        uploadPolicy: policy,
        stageUploadsRequired: false,
        currentStageKey: "phase_2",
        phases,
        uploadSlots: null,
      };
    });
    fetchMock.mockImplementation(async () => {
      uploaded = true;
      return new Response(JSON.stringify({ results: [{ index: 0, outcome: "completed", file: staffUpload }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const user = userEvent.setup();
    const { container } = renderUi(<><h1>Order RP-A1B2-ZEUGRE-ICEQUEEN-001 · Ice Queen</h1><OrderFilesTab orderId={orderId} area="console" /></>);
    await screen.findByRole("button", { name: "Choose files" });
    await user.selectOptions(screen.getByLabelText("File category"), "deliverable");
    await user.upload(container.querySelector("input[type=file]")!, new File(["synthetic"], staffUpload.displayName, { type: "application/pdf" }));

    expect(screen.getByText("Not uploaded yet")).toBeInTheDocument();
    const confirmButton = screen.getByRole("button", { name: "Upload 1 file as Customer-visible" });
    await waitFor(() => expect(confirmButton).toHaveFocus());
    await user.click(confirmButton);

    expect(await screen.findByText("Uploaded — now in File library")).toBeInTheDocument();
    expect(await screen.findAllByText(staffUpload.displayName)).not.toHaveLength(0);
    const libraryEl = container.querySelector("#order-file-library")!;
    expect(libraryEl.className).toContain("focus-visible:ring-2");
    expect(libraryEl.className).toContain("focus-visible:ring-action");

    const origMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: query === "(prefers-reduced-motion: reduce)",
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    const scrollCalls: ScrollIntoViewOptions[] = [];
    const targetRow = container.querySelector<HTMLElement>(`[data-file-row="${staffUpload.publicId}"]`)!;
    targetRow.scrollIntoView = (opts?: boolean | ScrollIntoViewOptions) => {
      if (opts && typeof opts === "object") scrollCalls.push(opts);
    };
    try {
      const jumpLink = screen.getByRole("link", { name: `View ${staffUpload.displayName} in File library` });
      await user.click(jumpLink);
      expect(document.activeElement).toHaveAttribute("data-file-row", staffUpload.publicId);
      expect(scrollCalls).toContainEqual({ behavior: "auto", block: "center" });
    } finally {
      Object.defineProperty(window, "matchMedia", { configurable: true, value: origMatchMedia });
    }
    await expectNoAxeViolations(container);
  });

  it("shows customer-visible staff deliverables and team supporting files on the customer Files tab with Download without replace actions, and shares the 100-item query key (F3)", async () => {
    const staffDeliverable: FileRecord & { uploadedByTeam: boolean } = {
      ...sample,
      publicId: `01JTEST${"8".repeat(19)}`,
      logicalPublicId: `01JTEST${"8".repeat(19)}`,
      category: "deliverable",
      visibility: "customer_visible",
      groupStageKey: "phase_1",
      displayName: "Ice-Queen-Zeus-Greene-Deliverable.pdf",
      uploadedByTeam: true,
    };
    const staffSupporting: FileRecord & { uploadedByTeam: boolean } = {
      ...sample,
      publicId: `01JTEST${"5".repeat(19)}`,
      logicalPublicId: `01JTEST${"5".repeat(19)}`,
      category: "supporting",
      visibility: "customer_visible",
      groupStageKey: "phase_1",
      displayName: "Ice-Queen-Zeus-Greene-Staff-Guide.pdf",
      uploadedByTeam: true,
    };
    view.mockResolvedValue({
      items: [staffDeliverable, staffSupporting],
      nextCursor: null,
      canUpload: true,
      uploadPolicy: policy,
      stageUploadsRequired: false,
      currentStageKey: "phase_1",
      phases: [{ key: "phase_0", label: "Phase 0" }, { key: "phase_1", label: "Phase 1" }],
      uploadSlots: null,
    });
    const { container } = renderUi(<><h1>Ice Queen</h1><OrderFilesTab orderId={orderId} area="customer" /></>);
    expect(await screen.findAllByRole("button", { name: `Download ${staffDeliverable.displayName}` })).not.toHaveLength(0);
    expect(screen.getAllByRole("button", { name: `Download ${staffSupporting.displayName}` })).not.toHaveLength(0);
    expect(screen.queryByRole("button", { name: `Actions for ${staffSupporting.displayName}` })).not.toBeInTheDocument();
    expect(view).toHaveBeenCalledWith({ orderId, limit: 100 }, null);
    await expectNoAxeViolations(container);
  });

  it("exposes PhaseFileItems for customer wizard steps with Download and Listen", async () => {
    const audioUpload: FileRecord = {
      ...sample,
      publicId: `01JTEST${"7".repeat(19)}`,
      logicalPublicId: `01JTEST${"7".repeat(19)}`,
      displayName: "zeus-greene-statement.webm",
      contentType: "audio/webm",
      extension: "webm",
    };
    renderUi(
      <PhaseFileItems
        orderId={orderId}
        label="Uploaded documents and recordings"
        empty="Nothing uploaded yet."
        files={{
          data: {
            pages: [{
              items: [
                { ...sample, uploadedByTeam: false, phaseLabel: "Initial intake", uploadedByLabel: "You", canRemove: false, removeBlockedReason: null, removedByCustomer: false, locked: false, lockSource: null, lockLabel: null, lockedAt: null, canLock: false, canUnlock: false },
                { ...audioUpload, uploadedByTeam: false, phaseLabel: "Initial intake", uploadedByLabel: "You", canRemove: false, removeBlockedReason: null, removedByCustomer: false, locked: false, lockSource: null, lockLabel: null, lockedAt: null, canLock: false, canUnlock: false },
              ],
            }],
          },
          isPending: false,
          isError: false,
          hasNextPage: false,
          isFetchingNextPage: false,
          fetchNextPage: () => Promise.resolve(),
          refetch: () => Promise.resolve(),
        }}
      />,
    );
    expect(screen.getByRole("button", { name: `Download ${sample.displayName}` })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: `Listen to ${audioUpload.displayName}` })).toBeInTheDocument();
  });

  it("renders console flat file library with staff phase labels, uploader roles, container-1120px stacking, Uploaded date in cards, and direct single-phase ZIP action (F1/R-28.1-3)", async () => {
    const phase1File: FileRecord & { uploadedByTeam?: boolean; phaseLabel?: string; uploadedByLabel?: string } = {
      ...sample,
      publicId: `01JTEST${"9".repeat(19)}`,
      logicalPublicId: `01JTEST${"9".repeat(19)}`,
      groupStageKey: "phase_1",
      phaseLabel: "Step 1 — Synthetic Long Phase Name Used To Verify Clean Wrapping Layout",
      uploadedByLabel: "Zeus Greene (Customer)",
      displayName: "very-long-synthetic-intake-evidence-packet-2026-final.pdf",
    };
    view.mockResolvedValue({
      items: [phase1File],
      nextCursor: null,
      canUpload: false,
      uploadPolicy: policy,
      stageUploadsRequired: false,
      currentStageKey: "phase_1",
      phases: [{ key: "phase_1", label: "Step 1 — Synthetic Long Phase Name Used To Verify Clean Wrapping Layout" }],
      uploadSlots: null,
    });
    const { container } = renderUi(<><h1>Ice Queen</h1><OrderFilesTab orderId={orderId} area="console" /></>);
    const table = await screen.findByRole("table", { name: "Files for this order" });
    expect(within(table).getByText("Step 1 — Synthetic Long Phase Name Used To Verify Clean Wrapping Layout")).toBeInTheDocument();
    expect(within(table).getByText("Zeus Greene (Customer)")).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Phase for ZIP download" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download Step 1 — Synthetic Long Phase Name Used To Verify Clean Wrapping Layout files (ZIP)" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Files for this order table" }).className).toContain("@[70rem]:block");
    const cardList = screen.getByRole("list", { name: "Files for this order" });
    expect(cardList.className).toContain("@[70rem]:hidden");
    expect(within(cardList).getByText("Uploaded")).toBeInTheDocument();
    expect(within(table).getByText(phase1File.displayName).className).not.toContain("break-all");
    await expectNoAxeViolations(container);
  });

  it("PhaseOverviewFiles shows See all files link always, preserves modifier-click open-in-new-tab, and adds other-phases sentence only when both groups are empty (R-28.1-2)", async () => {
    const user = userEvent.setup();
    const onSeeAllFiles = vi.fn();
    view.mockResolvedValueOnce({ items: [], nextCursor: null, canUpload: false, uploadPolicy: null });
    const { unmount } = renderUi(
      <>
        <h1>Ice Queen</h1>
        <PhaseOverviewFiles
          orderId={orderId}
          stageKey="intake"
          headingLevel={3}
          allFilesHref={`/orders/${orderId}/files`}
          onSeeAllFiles={onSeeAllFiles}
        />
      </>,
    );
    expect(await screen.findByText("Files from other phases are on the Files tab.")).toBeInTheDocument();
    const emptyLink = screen.getByRole("link", { name: "See all files for this order" });
    expect(emptyLink).toHaveAttribute("href", `/orders/${orderId}/files`);
    // C9: modified clicks (e.g. Ctrl/Cmd+click to open in new tab) must not be intercepted.
    const ctrlClick = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ctrlKey: true });
    emptyLink.dispatchEvent(ctrlClick);
    expect(ctrlClick.defaultPrevented).toBe(false);
    expect(onSeeAllFiles).not.toHaveBeenCalled();
    await user.click(emptyLink);
    expect(onSeeAllFiles).toHaveBeenCalledTimes(1);
    unmount();

    view.mockResolvedValueOnce({ items: [sample], nextCursor: null, canUpload: false, uploadPolicy: null });
    renderUi(
      <>
        <h1>Ice Queen</h1>
        <PhaseOverviewFiles
          orderId={orderId}
          stageKey="intake"
          headingLevel={3}
          allFilesHref={`/orders/${orderId}/files`}
          onSeeAllFiles={onSeeAllFiles}
        />
      </>,
    );
    expect(await screen.findByText(sample.displayName)).toBeInTheDocument();
    expect(screen.queryByText("Files from other phases are on the Files tab.")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "See all files for this order" })).toHaveAttribute("href", `/orders/${orderId}/files`);
  });

  it("removes a customer-removable file on PhaseUploadedFiles with exact R7 dialog, idempotencyKey, and fixed live region (R7/R29)", async () => {
    const user = userEvent.setup();
    const removable = { ...sample, stageKey: "intake", canRemove: true, removeBlockedReason: null };
    const earlier = {
      ...sample,
      publicId: `01JTEST${"7".repeat(19)}`,
      logicalPublicId: `01JTEST${"7".repeat(19)}`,
      displayName: "Earlier submission.pdf",
      stageKey: "intake",
      canRemove: false,
      removeBlockedReason: "earlier_submission" as const,
    };
    let removed = false;
    view.mockImplementation(async () => ({
      items: removed ? [earlier] : [removable, earlier],
      nextCursor: null,
      canUpload: true,
      uploadPolicy: policy,
    }));
    customerRemoveMock.mockImplementation(async () => {
      removed = true;
      return { filePublicId: removable.publicId, removedAt: new Date("2026-01-02T00:00:00.000Z") };
    });

    const { container } = renderUi(
      <>
        <h1>Ice Queen</h1>
        <h2>Phase</h2>
        <PhaseUploadedFiles orderId={orderId} stageKey="intake" intent="document" headingLevel={3} />
      </>,
    );

    await screen.findByText(removable.displayName);
    // R28: earlier-submission file has no Remove button and displays the hint.
    expect(screen.queryByRole("button", { name: `Remove ${earlier.displayName}` })).toBeNull();
    expect(screen.getByText("Files from an earlier submission can only be removed by our team.")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: `Remove ${removable.displayName}` }));
    const dialog = await screen.findByRole("alertdialog", { name: "Remove this file?" });
    expect(within(dialog).getByText(
      `${removable.displayName} will be removed from your order. You can upload a different file before you submit this phase. We may keep a copy for a limited time under our retention policy.`,
    )).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Keep file" })).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Remove file" }));

    await waitFor(() => expect(customerRemoveMock).toHaveBeenCalledTimes(1));
    const callArg = customerRemoveMock.mock.calls[0]?.[0] as {
      orderPublicId: string;
      filePublicId: string;
      idempotencyKey: string;
    };
    expect(callArg.orderPublicId).toBe(orderId);
    expect(callArg.filePublicId).toBe(removable.publicId);
    expect(callArg.idempotencyKey).toMatch(/^[A-Za-z0-9_-]{16,80}$/);

    await waitFor(() => expect(screen.queryByText(removable.displayName)).toBeNull());
    // R29: polite live region uses fixed text "File removed".
    const live = screen.getByText("File removed");
    expect(live).toHaveAttribute("role", "status");
    expect(live).toHaveAttribute("aria-live", "polite");
    await expectNoAxeViolations(container);
  });

  it("passes derivedFromPublicId when removing converted audio and renders markup file names as text only (R7/R29)", async () => {
    const user = userEvent.setup();
    const originalId = `01JTEST${"6".repeat(19)}`;
    const xssAudio = {
      ...sample,
      publicId: `01JTEST${"5".repeat(19)}`,
      logicalPublicId: `01JTEST${"5".repeat(19)}`,
      derivedFromPublicId: originalId,
      stageKey: "intake",
      displayName: `<img src=x onerror=alert(1)>.webm`,
      contentType: "audio/webm",
      extension: "webm",
      canRemove: true,
      removeBlockedReason: null,
    };
    view.mockResolvedValue({ items: [xssAudio], nextCursor: null, canUpload: true, uploadPolicy: policy });

    const { container } = renderUi(
      <>
        <h1>Ice Queen</h1>
        <PhaseReviewFiles orderId={orderId} stageKey="intake" kind="audio" label="Record or upload audio: files" />
      </>,
    );

    await screen.findByText(xssAudio.displayName);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByRole("button", { name: `Listen to ${xssAudio.displayName}` })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: `Remove ${xssAudio.displayName}` }));

    const dialog = await screen.findByRole("alertdialog", { name: "Remove this file?" });
    expect(dialog.querySelector("img")).toBeNull();
    expect(within(dialog).getByText(new RegExp(`<img src=x onerror=alert\\(1\\)>\\.webm will be removed from your order\\.`))).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Remove file" }));

    await waitFor(() => expect(customerRemoveMock).toHaveBeenCalledTimes(1));
    expect((customerRemoveMock.mock.calls[0]?.[0] as { filePublicId: string }).filePublicId).toBe(originalId);
  });

  it("shows uniform plain error + refetches on FILE_NOT_FOUND and shows cap message on CUSTOMER_REMOVAL_LIMIT (R29)", async () => {
    const user = userEvent.setup();
    const removable = { ...sample, stageKey: "intake", canRemove: true, removeBlockedReason: null };
    view.mockResolvedValue({ items: [removable], nextCursor: null, canUpload: true, uploadPolicy: policy });
    customerRemoveMock.mockRejectedValueOnce({
      data: { safe: { reasonCode: "FILE_NOT_FOUND", safeMessage: "File not found." } },
    });

    renderUi(
      <>
        <h1>Ice Queen</h1>
        <PhaseOverviewFiles orderId={orderId} stageKey="intake" headingLevel={3} />
      </>,
    );

    await screen.findByText(removable.displayName);
    const readsBefore = view.mock.calls.length;
    await user.click(screen.getByRole("button", { name: `Remove ${removable.displayName}` }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Remove file" }));

    await screen.findByText("This file can no longer be removed. Refresh the page to see the current files.");
    await waitFor(() => expect(view.mock.calls.length).toBeGreaterThan(readsBefore));

    customerRemoveMock.mockRejectedValueOnce({
      data: {
        safe: {
          reasonCode: "CUSTOMER_REMOVAL_LIMIT",
          safeMessage: "You have removed the maximum number of files on this order. Please contact us if you need to remove more.",
        },
      },
    });
    await user.click(screen.getByRole("button", { name: `Remove ${removable.displayName}` }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Remove file" }));
    await screen.findByText("You have removed the maximum number of files on this order. Please contact us if you need to remove more.");
  });

  it("shows Remove on customer OrderFilesTab and Removed by customer badge on staff trash (R6/R7/R28)", async () => {
    const user = userEvent.setup();
    const customerFile = { ...sample, canRemove: true, removeBlockedReason: null };
    const earlierFile = {
      ...sample,
      publicId: `01JTEST${"4".repeat(19)}`,
      logicalPublicId: `01JTEST${"4".repeat(19)}`,
      displayName: "Locked prior file.pdf",
      canRemove: false,
      removeBlockedReason: "earlier_submission" as const,
    };
    view.mockResolvedValue({ items: [customerFile, earlierFile], nextCursor: null, canUpload: true, uploadPolicy: policy });

    const { container, unmount } = renderUi(<><h1>Ice Queen</h1><OrderFilesTab orderId={orderId} area="customer" /></>);
    await screen.findAllByText(customerFile.displayName);
    const removeButtons = screen.getAllByRole("button", { name: `Remove ${customerFile.displayName}` });
    expect(removeButtons.length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: `Remove ${earlierFile.displayName}` })).toBeNull();
    expect(screen.getAllByText("Files from an earlier submission can only be removed by our team.").length).toBeGreaterThan(0);
    await user.click(removeButtons[0]!);
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Remove file" }));
    await waitFor(() => expect(customerRemoveMock).toHaveBeenCalledTimes(1));
    const live = screen.getByText("File removed");
    expect(live).toHaveAttribute("role", "status");
    expect(live).toHaveAttribute("aria-live", "polite");
    await expectNoAxeViolations(container);
    unmount();

    const staffTrashFile = {
      ...sample,
      deletedAt: new Date("2026-01-03T00:00:00.000Z"),
      removedByCustomer: true,
      canRemove: false,
    };
    view.mockResolvedValue({ items: [staffTrashFile], nextCursor: null, canUpload: true, uploadPolicy: policy });
    renderUi(<><h1>Ice Queen</h1><OrderFilesTab orderId={orderId} area="console" /></>);
    expect((await screen.findAllByText("Removed by customer")).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: `Remove ${staffTrashFile.displayName}` })).toBeNull();
  });

  it("shows a plain error and does not call customerRemove when Web Crypto is unavailable (L5)", async () => {
    const user = userEvent.setup();
    const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    const customerFile = { ...sample, canRemove: true, removeBlockedReason: null };
    view.mockResolvedValue({ items: [customerFile], nextCursor: null, canUpload: true, uploadPolicy: policy });

    try {
      Object.defineProperty(globalThis, "crypto", {
        configurable: true,
        value: {},
      });

      renderUi(<><h1>Ice Queen</h1><OrderFilesTab orderId={orderId} area="customer" /></>);
      await screen.findAllByText(customerFile.displayName);
      const removeButtons = screen.getAllByRole("button", { name: `Remove ${customerFile.displayName}` });
      await user.click(removeButtons[0]!);
      await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Remove file" }));

      expect(
        await screen.findByText(/Your browser cannot generate a secure request token/i),
      ).toBeInTheDocument();
      expect(customerRemoveMock).not.toHaveBeenCalled();
    } finally {
      if (originalCrypto) {
        Object.defineProperty(globalThis, "crypto", originalCrypto);
      }
    }
  });
});

describe("file administration", () => {
  it("labels the rules, identifies unconfigured scanning, validates inputs, and sends bounded changes", async () => {
    const onSave = vi.fn(async () => {});
    const user = userEvent.setup();
    const { container } = renderUi(<FilesAdminContent onSave={onSave} saving={false} audioSaving={false} onSaveAudio={vi.fn()}
      documentSaving={false} onSaveDocument={vi.fn()} overview={{
      rules: { extensions: ["pdf", "jpg", "wav"], customExtensions: [], maxFileBytes: policy.maxFileBytes, maxRequestBytes: policy.maxRequestBytes, maxFiles: policy.maxFiles, retentionDays: 30 },
      supported: {
        extensions: ["pdf", "jpg", "wav"],
        maxCustomExtensions: 200,
        deniedExtensions: ["exe", "html", "js", "svg"],
        archiveExtensions: ["tar", "zip"],
        maxFileBytes: 100 * 1024 * 1024,
        maxRequestBytes: 256 * 1024 * 1024,
        maxFiles: 12,
      },
      storedBytes: "1024", storedFiles: 4, retainedFiles: 2, antivirus: "not_configured",
      audioRules: { enabled: false, maxMinutes: 5, bitrateKbps: 48, keepOriginal: true }, audioVersion: null,
      documentEditingRules: { enabled: true, maxBytes: 10 * 1024 * 1024 },
    }} />);
    expect(screen.getByRole("heading", { level: 1, name: "File administration" })).toBeInTheDocument();
    expect(screen.getByText("Not configured")).toBeInTheDocument();
    expect(screen.getByText("1 KiB")).toBeInTheDocument();
    await expectNoAxeViolations(container);
    const maxFiles = screen.getByRole("spinbutton", { name: /^Files per upload/u });
    fireEvent.change(maxFiles, { target: { value: "20" } });
    await user.click(screen.getByRole("button", { name: "Save file rules" }));
    expect(screen.getByText(/Check each limit/u)).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.change(maxFiles, { target: { value: "5" } });
    await user.click(screen.getByRole("checkbox", { name: "WAV audio" }));
    await user.click(screen.getByRole("button", { name: "Save file rules" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ maxFiles: 5, extensions: ["pdf", "jpg"] })));
  });

  it("manages custom document extensions, blocks denied/built-in formats, warns on archives, and saves changes (R6)", async () => {
    const onSave = vi.fn(async () => {});
    const user = userEvent.setup();
    renderUi(<FilesAdminContent onSave={onSave} saving={false} audioSaving={false} onSaveAudio={vi.fn()}
      documentSaving={false} onSaveDocument={vi.fn()} overview={{
      rules: { extensions: ["pdf"], customExtensions: [], maxFileBytes: policy.maxFileBytes, maxRequestBytes: policy.maxRequestBytes, maxFiles: policy.maxFiles, retentionDays: 30 },
      supported: {
        extensions: ["pdf", "jpg", "wav"],
        maxCustomExtensions: 200,
        deniedExtensions: ["exe", "html", "js", "svg"],
        archiveExtensions: ["tar", "zip"],
        maxFileBytes: 100 * 1024 * 1024,
        maxRequestBytes: 256 * 1024 * 1024,
        maxFiles: 12,
      },
      storedBytes: "0", storedFiles: 0, retainedFiles: 0, antivirus: "not_configured",
      audioRules: { enabled: false, maxMinutes: 5, bitrateKbps: 48, keepOriginal: true }, audioVersion: null,
      documentEditingRules: { enabled: true, maxBytes: 10 * 1024 * 1024 },
    }} />);

    const input = screen.getByRole("textbox", { name: /Add custom extension/u });
    const addBtn = screen.getByRole("button", { name: "Add extension" });

    // Server-denied extension is blocked
    await user.type(input, "svg");
    await user.click(addBtn);
    expect(screen.getByText(/blocked by server policy/u)).toBeInTheDocument();

    // Built-in extension is redirected to checkboxes
    await user.clear(input);
    await user.type(input, "pdf");
    await user.click(addBtn);
    expect(screen.getByText(/built-in format/u)).toBeInTheDocument();

    // Collapsed read-only disclosure lists always-blocked extensions from server
    const disclosureSummary = screen.getByText("Always blocked extensions (4)");
    expect(disclosureSummary.closest("details")?.open).toBe(false);
    await user.click(disclosureSummary);
    expect(screen.getByText(".exe, .html, .js, .svg")).toBeInTheDocument();

    // Valid custom + archive extension shows archive warning
    await user.clear(input);
    await user.type(input, ".csv, zip");
    await user.click(addBtn);
    expect(screen.getByText(".csv")).toBeInTheDocument();
    expect(screen.getByText(".zip")).toBeInTheDocument();
    expect(screen.getByText("Archive extensions enabled")).toBeInTheDocument();

    // Remove button meets 44x44px minimum target class and clears archive warning
    const removeZip = screen.getByRole("button", { name: "Remove .zip" });
    expect(removeZip.className).toContain("min-h-11");
    expect(removeZip.className).toContain("min-w-11");
    await user.click(removeZip);
    expect(screen.queryByText("Archive extensions enabled")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Save file rules" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      extensions: ["pdf"],
      customExtensions: ["csv"],
    })));
  });

  it("renders live per-step upload limits including custom document extensions and triggers onPolicyRefused on refusal (R4)", async () => {
    const onPolicyRefused = vi.fn();
    const onChanged = vi.fn();
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({
        results: [{ index: 0, outcome: "refused", reason: "FILE_TYPE_DISABLED", message: "Not allowed" }],
      }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    const { container } = renderUi(
      <FileUploadPanel
        orderId={`01JTEST${"0".repeat(18)}1`}
        staff={false}
        policy={{
          extensions: ["pdf", "csv"],
          documentExtensions: ["pdf", "csv"],
          audioExtensions: [],
          customExtensions: ["csv"],
          maxFileBytes: 10 * 1024 * 1024,
          maxRequestBytes: 20 * 1024 * 1024,
          maxFiles: 3,
        }}
        slot={{
          key: "docs",
          label: "Documents",
          kind: "document",
          maxCount: 3,
          allowedTypes: [],
          statusKey: "intake",
        }}
        onPolicyRefused={onPolicyRefused}
        onChanged={onChanged}
      />,
    );

    const limits = container.querySelector('[data-upload-limits="live"]');
    expect(limits).not.toBeNull();
    expect(limits?.textContent).toContain("PDF, CSV");
    expect(limits?.textContent).toContain("10 MiB per file");
    expect(limits?.textContent).toContain("Files per upload:");
    expect(limits?.textContent).toContain("Up to 3 files per upload");

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const csvFile = new File(["a,b\n1,2\n"], "ledger.csv", { type: "text/csv" });
    fireEvent.change(fileInput, { target: { files: [csvFile] } });

    await waitFor(() => expect(onPolicyRefused).toHaveBeenCalledTimes(1));
  });
});

describe("staff Show this version to the customer (Item 6)", () => {
  it("opens a confirm dialog and sends makeVisible: true for a staff_only row, and omits makeVisible for a customer_visible row", async () => {
    const staffOnlyRow = {
      ...sample,
      publicId: `01JTEST${"0".repeat(18)}2`,
      displayName: "draft-v2.pdf",
      version: 2,
      visibility: "staff_only" as const,
      isCustomerVersion: false,
      customerVersionLock: 1,
    };
    const visibleRow = {
      ...sample,
      publicId: `01JTEST${"0".repeat(18)}3`,
      displayName: "published-v1.pdf",
      version: 1,
      visibility: "customer_visible" as const,
      isCustomerVersion: false,
      customerVersionLock: 1,
    };
    const currentRow = {
      ...sample,
      publicId: `01JTEST${"0".repeat(18)}4`,
      displayName: "current-v3.pdf",
      version: 3,
      visibility: "customer_visible" as const,
      isCustomerVersion: true,
      customerVersionLock: 1,
    };
    view.mockResolvedValue({
      items: [staffOnlyRow, visibleRow, currentRow],
      nextCursor: null,
      canUpload: true,
      uploadPolicy: policy,
    });
    const user = userEvent.setup();
    renderUi(<OrderFilesTab orderId={orderId} area="console" />);

    expect((await screen.findAllByText("Shown to customer")).length).toBeGreaterThan(0);

    // Staff-only row opens confirm dialog and does not call setCustomerVersion until confirmed.
    await user.click(screen.getAllByRole("button", { name: /Show this version to the customer: draft-v2\.pdf v2/i })[0]!);
    expect(setCustomerVersionMock).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("alertdialog", { name: "Show version 2 to the customer?" });
    expect(
      within(dialog).getByText(
        /Make version 2 visible to the customer and show it to them\? The customer will be able to see and download this version\./,
      ),
    ).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Show to customer" }));
    await waitFor(() =>
      expect(setCustomerVersionMock).toHaveBeenCalledWith({
        orderPublicId: orderId,
        filePublicId: staffOnlyRow.publicId,
        expectedVersion: 1,
        makeVisible: true,
      }),
    );

    // Customer-visible row calls setCustomerVersion directly without makeVisible.
    setCustomerVersionMock.mockClear();
    await user.click(screen.getAllByRole("button", { name: /Show this version to the customer: published-v1\.pdf v1/i })[0]!);
    await waitFor(() =>
      expect(setCustomerVersionMock).toHaveBeenCalledWith({
        orderPublicId: orderId,
        filePublicId: visibleRow.publicId,
        expectedVersion: 1,
      }),
    );
    expect(setCustomerVersionMock.mock.calls[0]?.[0]).not.toHaveProperty("makeVisible");
  });

  it("shows server-owned lock badges, locked hint for customers, confirm dialogs for lock/unlock actions, and plain-language history dialog (L6/L7)", async () => {
    const customerLockedRow = {
      ...sample,
      publicId: `01JTEST${"0".repeat(18)}8`,
      logicalPublicId: `01JTEST${"0".repeat(18)}8`,
      displayName: "submitted-intake.pdf",
      stageKey: "phase_1_intake",
      stageLabel: "Intake",
      locked: true,
      lockSource: "manual" as const,
      lockLabel: "Locked by our team",
      lockedAt: "2026-12-28T10:00:00.000Z",
      canLock: false,
      canUnlock: false,
      canRemove: false,
      removeBlockedReason: "locked" as const,
      isCustomerVersion: false,
    };
    view.mockResolvedValueOnce({
      items: [customerLockedRow],
      nextCursor: null,
      canUpload: true,
      canArchiveOrder: false,
      canLockPhase: false,
      canUnlockPhase: false,
      phases: [{ key: "phase_1_intake", label: "Intake" }],
      uploadPolicy: policy,
    });

    const user = userEvent.setup();
    const { unmount } = renderUi(<OrderFilesTab orderId={orderId} area="customer" />);
    expect((await screen.findAllByText("Locked by our team")).length).toBeGreaterThan(0);
    expect((await screen.findAllByText("This file is locked and can't be changed or removed.")).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /Remove submitted-intake\.pdf/i })).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /Download submitted-intake\.pdf/i }).length).toBeGreaterThan(0);
    unmount();

    const consoleLockedRow = {
      ...customerLockedRow,
      lockSource: "auto_submission" as const,
      lockLabel: "Locked (submitted)",
      canLock: true,
      canUnlock: true,
      removeBlockedReason: null,
    };
    // canArchiveOrder is FALSE, but canLockPhase and canUnlockPhase are TRUE (proves L7a decoupling!)
    view.mockResolvedValue({
      items: [consoleLockedRow],
      nextCursor: null,
      canUpload: true,
      canArchiveOrder: false,
      canLockPhase: true,
      canUnlockPhase: true,
      phases: [{ key: "phase_1_intake", label: "Intake" }],
      uploadPolicy: policy,
    });

    lockPhaseMock.mockClear();
    unlockPhaseMock.mockClear();
    unlockMock.mockClear();
    historyMock.mockClear();
    renderUi(<OrderFilesTab orderId={orderId} area="console" />);
    expect((await screen.findAllByText("Locked (submitted)")).length).toBeGreaterThan(0);
    expect(
      screen.getByText(/Files added later to a submitted phase, or phases submitted before file locking was enabled, are not locked automatically/),
    ).toBeInTheDocument();

    // L7b: Lock all in phase requires confirmation
    await user.click(screen.getByRole("button", { name: "Lock all in phase" }));
    expect(lockPhaseMock).not.toHaveBeenCalled();
    const lockPhaseDialog = await screen.findByRole("alertdialog", { name: "Lock all files in Intake?" });
    await user.click(within(lockPhaseDialog).getByRole("button", { name: "Lock all in phase" }));
    await waitFor(() =>
      expect(lockPhaseMock).toHaveBeenCalledWith({ orderPublicId: orderId, stageKey: "phase_1_intake" }),
    );

    // L7b: Unlock all in phase requires confirmation with true consequence wording
    await user.click(screen.getByRole("button", { name: "Unlock all in phase" }));
    expect(unlockPhaseMock).not.toHaveBeenCalled();
    const unlockPhaseDialog = await screen.findByRole("alertdialog", { name: "Unlock all files in Intake?" });
    expect(
      within(unlockPhaseDialog).getByText(/Customer permissions continue to follow the phase rules as before\./),
    ).toBeInTheDocument();
    await user.click(within(unlockPhaseDialog).getByRole("button", { name: "Unlock all in phase" }));
    await waitFor(() =>
      expect(unlockPhaseMock).toHaveBeenCalledWith({ orderPublicId: orderId, stageKey: "phase_1_intake" }),
    );

    // L7b: Unlock file requires confirmation with true consequence wording
    await user.click(screen.getAllByRole("button", { name: /Actions for submitted-intake\.pdf/i })[0]!);
    expect(screen.queryByRole("menuitem", { name: "Move to trash" })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Upload new version" })).not.toBeInTheDocument();
    await user.click(await screen.findByRole("menuitem", { name: "Unlock file" }));
    expect(unlockMock).not.toHaveBeenCalled();
    const unlockFileDialog = await screen.findByRole("alertdialog", { name: "Unlock file?" });
    expect(
      within(unlockFileDialog).getByText(/Unlocking lets team members change this file again\. Customer permissions continue to follow the phase rules as before\./),
    ).toBeInTheDocument();
    await user.click(within(unlockFileDialog).getByRole("button", { name: "Unlock file" }));
    await waitFor(() =>
      expect(unlockMock).toHaveBeenCalledWith({ orderPublicId: orderId, filePublicId: consoleLockedRow.publicId }),
    );

    // L6: History dialog shows plain labels, actor labels, hasMore notice, retention note, and NO raw event names or logical ID
    await user.click(screen.getAllByRole("button", { name: /Actions for submitted-intake\.pdf/i })[0]!);
    await user.click(await screen.findByRole("menuitem", { name: "File history" }));
    const histDialog = await screen.findByRole("dialog", { name: "File history" });
    expect(within(histDialog).getByText(/limited by the workspace's audit retention window/i)).toBeInTheDocument();
    expect(within(histDialog).getByText("Showing the latest 100 changes")).toBeInTheDocument();
    expect(within(histDialog).getByText("Locked on submission")).toBeInTheDocument();
    expect(within(histDialog).getByText(/Automation/)).toBeInTheDocument();
    expect(within(histDialog).getByText(/Zeus Greene \(Customer\)/)).toBeInTheDocument();
    expect(within(histDialog).queryByText(/file\.locked/i)).not.toBeInTheDocument();
    expect(within(histDialog).queryByText(/auto_submission/i)).not.toBeInTheDocument();
    expect(within(histDialog).queryByText(/logical ID/i)).not.toBeInTheDocument();
  });
});

pageA11y("Recording setup dialog", async () => {
  document.title = "Order recordings · ReadyPackets";
  renderUi(<main><h1>Order recordings</h1><RecordingPreflight orderId={orderId} deviceId="" onDevice={vi.fn()} onClose={vi.fn()}
    onContinue={vi.fn()} onAgreementRequired={vi.fn()} /></main>);
  expect(await screen.findByRole("button", { name: "Use device recorder" })).toBeInTheDocument();
});
