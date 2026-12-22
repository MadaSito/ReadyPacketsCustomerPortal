import { act, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as trpcModule from "@/lib/trpc";
import { renderUi } from "@/ui/testing";
import { CustomerPhaseWizard, hasFileActions } from "./CustomerPhaseWizard";
import { useAddedAnnouncement } from "./OrderUploads";
import type { WizardStage, WizardWorkspace } from "./wizardModel";

/* ---- tRPC mock: every procedure path resolves through `handlers[path]` ---- */
const { handlers, uploadPending } = vi.hoisted(() => ({
  handlers: {} as Record<string, (input: unknown) => unknown>,
  /** onPendingChange callbacks the upload stubs received, by `${stageKey}:${intent}`. */
  uploadPending: new Map<string, (count: number) => void>(),
}));
vi.mock("@/lib/trpc", async (original) => {
  const call = (path: string, input: unknown) => {
    const handler = handlers[path];
    if (!handler) return Promise.reject(new Error(`unmocked ${path}`));
    try { return Promise.resolve(handler(input)); } catch (e) { return Promise.reject(e); }
  };
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        const key = path.join(".");
        if (prop === "queryOptions") return (input?: unknown) => ({ queryKey: [key, input ?? null], queryFn: () => call(key, input), retry: false });
        if (prop === "infiniteQueryOptions") return (input?: unknown) => ({
          queryKey: [key, input ?? null], queryFn: () => call(key, input), initialPageParam: null, getNextPageParam: () => null, retry: false,
        });
        if (prop === "mutationOptions") return () => ({ mutationFn: (input: unknown) => call(key, input) });
        if (prop === "queryKey" || prop === "pathKey") return () => [key];
        return node([...path, prop]);
      },
    });
  return { ...await original<typeof trpcModule>(), useTRPC: () => node([]) };
});
/* Other owners' panels are stubbed: this file tests the wiring, not their behaviour. */
vi.mock("./StageQuestions", () => ({
  StageQuestions: (p: { stageKey: string; readOnly?: boolean; headingLevel?: number }) => (
    <div>
      <p>{`questions ${p.stageKey} ro=${String(p.readOnly)} h${p.headingLevel}`}</p>
      <h5 tabIndex={-1} data-question-id="q1">Your date of birth?</h5>
    </div>
  ),
}));
vi.mock("../../files/PhaseFiles", () => ({
  PhaseUploadPanel: (p: { stageKey: string; intent: string; readOnly?: boolean; onPendingChange?: (count: number) => void }) => {
    if (p.onPendingChange) uploadPending.set(`${p.stageKey}:${p.intent}`, p.onPendingChange);
    return <p>{`upload ${p.intent} ${p.stageKey} ro=${String(Boolean(p.readOnly))}`}</p>;
  },
  PhaseUploadedFiles: (p: { stageKey: string; intent: string; headingLevel?: number }) => <p>{`uploaded ${p.intent} ${p.stageKey} h${p.headingLevel}`}</p>,
  PhaseTeamFiles: (p: { stageKey: string }) => <p>{`team ${p.stageKey}`}</p>,
  PhaseOverviewFiles: (p: { stageKey: string; headingLevel?: number }) => <p>{`overview-files ${p.stageKey} h${p.headingLevel}`}</p>,
  PhaseReviewFiles: (p: { stageKey: string; kind: string; label: string }) => {
    const raw = (handlers["files.list"]?.({ stageKey: p.stageKey, phaseUploadKind: p.kind === "documents" ? "document" : "audio" }) as {
      items?: Array<{ publicId: string; displayName: string; uploadedByTeam?: boolean; category?: string }>;
    } | undefined)?.items ?? [];
    const mine = raw.filter((f) => f.uploadedByTeam !== true && f.category !== "deliverable");
    return mine.length ? <ul aria-label={p.label}>{mine.map((f) => <li key={f.publicId}>{f.displayName}</li>)}</ul> : null;
  },
  PhaseFileItems: (p: { label: string; empty: string; files: { data?: { pages: Array<{ items: Array<{ publicId: string; displayName: string }> }> } } }) => {
    const items = p.files.data?.pages.flatMap((page) => page.items) ?? [];
    return items.length ? <ul aria-label={p.label}>{items.map((f) => <li key={f.publicId}>{f.displayName}</li>)}</ul> : <p>{p.empty}</p>;
  },
}));
vi.mock("../../files/archives/ArchiveAction", () => ({ PhaseArchiveAction: (p: { stageKey: string }) => <p>{`zip ${p.stageKey}`}</p> }));
vi.mock("../../files/FileUploadPanel", () => ({
  FileUploadPanel: (p: { policy: { extensions: string[] }; slot?: { key: string }; audio?: unknown; onChanged?: () => unknown }) => (
    <div>
      <p>{`file panel ${p.slot?.key ?? "order"} ${p.policy.extensions.join(",")}${p.audio ? " audio" : ""}`}</p>
      <button type="button" onClick={() => { void p.onChanged?.(); }}>{`finish upload ${p.audio ? "audio" : "document"}`}</button>
    </div>
  ),
}));
vi.mock("../../compliance/customer/OrderIntakeTab", () => ({ default: () => <p>intake questionnaires</p> }));
vi.mock("../WorkflowRulesPanel", () => ({ AcknowledgementDialog: () => <div role="dialog" aria-label="Acknowledge" /> }));

const ORDER = "01JTESTORDER00000000000001";
const actions = { uploadDocuments: true, answerQuestions: true, recordAudio: false, uploadAudio: false, teamFileReview: false };
const stage = (patch: Partial<WizardStage>): WizardStage => ({
  key: "intake", customerLabel: "Intake", index: 0, state: "open", completed: false, locked: false, viewable: true, progression: "next",
  acknowledgement: { policy: "none", source: "message", message: null, textSha256: null, policyDocument: null, evidence: null },
  contentMarkdown: null, decisionMessage: null, governance: null, actions, submittedAt: null, review: null,
  canNext: true, canSubmit: false, canUploadDocument: false, waitingOn: null, canReview: false, canReopen: false, ...patch,
});
const ws = (patch: Partial<WizardWorkspace> = {}): WizardWorkspace => {
  const stages = patch.stages ?? [
    stage({}),
    stage({ key: "review", customerLabel: "Review", index: 1, state: "future", viewable: false, canNext: false, futureReason: "PREVIOUS_PHASE_OPEN" }),
  ];
  const currentStageKey = patch.currentStageKey !== undefined ? patch.currentStageKey : "intake";
  const current = stages.find((s) => s.key === currentStageKey);
  const following = current ? stages.find((s) => s.index === current.index + 1) : undefined;
  const defaultNext = following ? { number: following.index + 1, label: following.customerLabel, opensImmediately: false } : null;
  return {
    orderId: ORDER, version: 12, workflowFormat: 3, derived: false,
    progress: { percent: 0, canceled: false, currentIndex: 0, total: stages.length, currentLabel: current?.customerLabel ?? null },
    currentStageKey, orderLocked: false, next: defaultNext, stages, customerAcknowledgementsPending: 0,
    ...patch,
  };
};
const safeError = (reasonCode: string) => Object.assign(new Error(reasonCode), { data: { safe: { reasonCode, safeMessage: "Server says no.", domainCode: "CONFLICT", requestId: "r" } } });

beforeEach(() => {
  for (const key of Object.keys(handlers)) delete handlers[key];
  uploadPending.clear();
  // What the steps read before choosing where to resume: no uploads yet, one optional question.
  handlers["files.list"] = () => ({ items: [], nextCursor: null });
  handlers["orders.questions.customerList"] = () => ({ canAnswer: true, questions: [
    { questionId: "q2", prompt: "Anything else?", required: false, askedAt: new Date(), latestAnswer: null },
  ] });
});

describe("CustomerPhaseWizard", () => {
  it("mounts the enabled panels for the current phase with the right props and the phase ZIP", async () => {
    handlers["orders.stages.workspace"] = () => ws();
    renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    expect(await screen.findByText("questions intake ro=false h4")).toBeInTheDocument();
    expect(screen.getByText("upload document intake ro=false")).toBeInTheDocument();
    expect(screen.getByText("zip intake")).toBeInTheDocument();
    expect(screen.queryByText(/upload recording/)).toBeNull();
  });

  it("Next sends the order version and the stage key", async () => {
    const seen: unknown[] = [];
    handlers["orders.stages.workspace"] = () => ws();
    handlers["orders.stages.next"] = (input) => { seen.push(input); return { version: 13, currentStageKey: "review", progressPercent: 50 }; };
    renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    const user = userEvent.setup();
    // Resumes on the documents step (questions have nothing required); Next only moves to the review step.
    expect(await screen.findByRole("heading", { name: "Step 2 of 3: Upload documents" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(seen).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Submit phase 1" }));
    await waitFor(() => expect(seen).toEqual([{ orderId: ORDER, stageKey: "intake", expectedVersion: 12 }]));
  });

  it("a refused Finish shows the customer message for the reason code and reads the workspace again", async () => {
    let reads = 0;
    handlers["orders.stages.workspace"] = () => { reads += 1; return ws(); };
    handlers["orders.stages.next"] = () => { throw safeError("QUESTIONS_UNANSWERED"); };
    renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Next" }));
    await user.click(screen.getByRole("button", { name: "Submit phase 1" }));
    expect(await screen.findByText("Please answer every required question in this phase first.")).toBeInTheDocument();
    expect(screen.getByRole("alert", { name: "Please check the following" })).toHaveFocus();
    handlers["orders.stages.next"] = () => { throw safeError("STALE_VERSION"); };
    await user.click(screen.getByRole("button", { name: "Submit phase 1" }));
    expect(await screen.findByText(/This order changed in the meantime/)).toBeInTheDocument();
    await waitFor(() => expect(reads).toBeGreaterThan(1));
  });

  it("shows the previous checklist when the workspace cannot be read", async () => {
    handlers["orders.stages.workspace"] = () => { throw safeError("NOT_FOUND"); };
    renderUi(<CustomerPhaseWizard orderId={ORDER} fallback={<p>Legacy checklist</p>} />);
    expect(await screen.findByText("Legacy checklist")).toBeInTheDocument();
  });

  it("Next waits while a file is selected but not uploaded and says why next to the button", async () => {
    handlers["orders.stages.workspace"] = () => ws();
    renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    const next = await screen.findByRole("button", { name: "Next" });
    act(() => uploadPending.get("intake:document")?.(1));
    expect(next).toBeDisabled();
    expect(next).toHaveAccessibleDescription("1 file is selected but not uploaded yet. Upload it or clear the selection.");
    act(() => uploadPending.get("intake:document")?.(0));
    expect(next).toBeEnabled();
    expect(screen.queryByText(/is selected but not uploaded/)).toBeNull();
  });

  it("resumes on the questions step while a required question is unanswered; files already uploaded count", async () => {
    handlers["orders.stages.workspace"] = () => ws();
    handlers["files.list"] = () => ({ nextCursor: null, items: [
      { visibility: "customer_visible", deletedAt: null, supersededAt: null, category: "supporting", contentType: "application/pdf" },
    ] });
    handlers["orders.questions.customerList"] = () => ({ canAnswer: true, questions: [
      { questionId: "q1", prompt: "Your date of birth?", required: true, askedAt: new Date(), latestAnswer: null },
      { questionId: "q2", prompt: "Anything else?", required: false, askedAt: new Date(), latestAnswer: null },
    ] });
    renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    expect(await screen.findByRole("heading", { name: "Step 1 of 3: Questions" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next" })).toHaveAccessibleDescription("Answer the required question to continue.");
    expect(screen.getByText("1 file uploaded")).toBeInTheDocument();
  });

  it("a derived order offers the allowed uploads, then Finish makes the one forward status change", async () => {
    const seen: unknown[] = [];
    handlers["orders.stages.workspace"] = () => ws({ derived: true, workflowFormat: 2, stages: [stage({ canNext: false, actions: { ...actions, answerQuestions: false, uploadDocuments: false } })] });
    handlers["orders.get"] = () => ({ statusKind: "active", version: 3, transitions: [
      { to: "in_review", label: "In review", actionLabel: "Send for review", requiresNote: false, destructive: false },
      { to: "canceled", label: "Canceled", actionLabel: "Cancel order", requiresNote: true, destructive: true },
    ] });
    handlers["orders.requirements.forOrder"] = () => ({ status: { key: "submitted" }, acknowledgements: [], uploads: [] });
    handlers["files.list"] = () => ({ items: [], nextCursor: null, canUpload: true, uploadSlots: null, audio: { enabled: false, maxMinutes: 10 },
      uploadPolicy: { extensions: ["pdf", "png", "mp3", "exe"], maxBytes: 1000 } });
    handlers["compliance.intake.listForOrder"] = () => ({ items: [], lockState: "none" });
    handlers["orders.transition"] = (input) => { seen.push(input); return { version: 4 }; };
    renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    expect(await screen.findByRole("heading", { name: "Step 1 of 2: Upload documents" })).toBeInTheDocument();
    expect(screen.getByText("file panel order pdf,png")).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(screen.getByRole("button", { name: "Send for review" }));
    await waitFor(() => expect(seen).toEqual([{ orderId: ORDER, expectedVersion: 3, toStatus: "in_review" }]));
  });

  it("inc 15: a derived order lists the customer's uploads per step, counts them as Done with nothing required, names them in Review, and keeps earlier files under Your files", async () => {
    const file = (id: string, name: string, statusKey: string, groupStageKey: string, contentType = "application/pdf") => ({
      publicId: id, displayName: name, statusKey, groupStageKey, stageKey: null, visibility: "customer_visible", deletedAt: null,
      supersededAt: null, category: "supporting", contentType, extension: "pdf", size: 10, createdAt: new Date(),
    });
    handlers["orders.stages.workspace"] = () => ws({ derived: true, workflowFormat: 2, currentStageKey: "p1", stages: [stage({ key: "p1", customerLabel: "Phase 1", canNext: false, actions: { ...actions, answerQuestions: false, uploadDocuments: false } })] });
    handlers["orders.get"] = () => ({ statusKind: "active", version: 3, transitions: [] });
    // No upload requirement is configured: the requirement counts stay 0 (the owner's case).
    handlers["orders.requirements.forOrder"] = () => ({ status: { key: "phase_1" }, acknowledgements: [], uploads: [] });
    handlers["compliance.intake.listForOrder"] = () => ({ items: [], lockState: "none" });
    let items = [file("f0", "Stage One Notes.pdf", "phase_0", "p0"), file("f1", "Ice Queen brief.pdf", "phase_1", "p1")];
    handlers["files.list"] = () => ({ items, nextCursor: null, canUpload: true, uploadSlots: null, audio: { enabled: true, maxMinutes: 10 },
      uploadPolicy: { extensions: ["pdf", "mp3"], maxBytes: 1000 }, phases: [{ key: "p0", label: "Phase 0" }, { key: "p1", label: "Phase 1" }] });
    renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    // Documents are done (one current upload), so the wizard resumes on audio.
    expect(await screen.findByRole("heading", { name: "Step 2 of 3: Record or upload audio" })).toBeInTheDocument();
    const user = userEvent.setup();
    // A recording finishes: the list updates at once, it is announced politely, and focus stays on the form.
    items = [...items, file("f2", "Zeus Greene recording.mp3", "phase_1", "p1", "audio/mpeg")];
    const finish = screen.getByRole("button", { name: "finish upload audio" });
    await user.click(finish);
    const audioList = await screen.findByRole("list", { name: "Your recordings and audio files" });
    expect(within(audioList).getByText("Zeus Greene recording.mp3")).toBeInTheDocument();
    expect(await screen.findByText("Zeus Greene recording.mp3 was added to your files.")).toHaveAttribute("role", "status");
    expect(finish).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Next" }));
    const summary = screen.getByRole("list", { name: "What you provided" });
    expect(within(summary).queryByText("Optional, not done")).toBeNull();
    expect(within(summary).getAllByText("Done")).toHaveLength(2);
    expect(within(screen.getByRole("list", { name: "Upload documents: files" })).getByText("Ice Queen brief.pdf")).toBeInTheDocument();
    expect(within(screen.getByRole("list", { name: "Record or upload audio: files" })).getByText("Zeus Greene recording.mp3")).toBeInTheDocument();
    // The earlier status's file is not part of this step, but stays listed under Your files, by phase.
    expect(within(screen.getByRole("list", { name: "Upload documents: files" })).queryByText("Stage One Notes.pdf")).toBeNull();
    const yours = screen.getByRole("region", { name: "Your files" });
    expect(within(within(yours).getByRole("list", { name: "Your files: Phase 0" })).getByText("Stage One Notes.pdf")).toBeInTheDocument();
    expect(within(within(yours).getByRole("list", { name: "Your files: Phase 1" })).getByText("Ice Queen brief.pdf")).toBeInTheDocument();
    expect(within(yours).getByRole("link", { name: "All order files, including files from our team" })).toHaveAttribute("href", `/orders/${ORDER}/files`);
  });

  it("inc 15: Your files stays on a derived order after it moved to a phase with nothing to do; team files are separate", async () => {
    handlers["orders.stages.workspace"] = () => ws({ derived: true, workflowFormat: 1, currentStageKey: "p2", stages: [stage({ key: "p2", canNext: false, actions: { ...actions, answerQuestions: false, uploadDocuments: false } })] });
    handlers["orders.get"] = () => ({ statusKind: "active", version: 3, transitions: [] });
    handlers["orders.requirements.forOrder"] = () => ({ status: { key: "phase_2" }, acknowledgements: [], uploads: [] });
    handlers["compliance.intake.listForOrder"] = () => ({ items: [], lockState: "none" });
    handlers["files.list"] = () => ({ nextCursor: null, canUpload: false, uploadSlots: null, audio: null, uploadPolicy: null, phases: [{ key: "p0", label: "Phase 0" }],
      items: [
        { publicId: "f0", displayName: "Stage One Notes.pdf", statusKey: "phase_0", groupStageKey: "p0", visibility: "customer_visible", deletedAt: null, supersededAt: null, category: "supporting", contentType: "application/pdf" },
        { publicId: "f9", displayName: "Team result.pdf", statusKey: "phase_2", groupStageKey: null, visibility: "customer_visible", deletedAt: null, supersededAt: null, category: "deliverable", contentType: "application/pdf" },
      ] });
    renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    expect(await screen.findByRole("heading", { name: "We are working on this phase" })).toBeInTheDocument();
    const list = await screen.findByRole("list", { name: "Your files: Phase 0" });
    expect(within(list).getByText("Stage One Notes.pdf")).toBeInTheDocument();
    // A staff deliverable is listed separately, with the link to every order file.
    expect(within(screen.getByRole("list", { name: "Files from our team" })).getByText("Team result.pdf")).toBeInTheDocument();
  });

  it("inc 15: a staff upload (supporting, customer-visible) is listed under Files from our team, never as the customer's", async () => {
    const file = (id: string, name: string, uploadedByTeam: boolean) => ({
      publicId: id, displayName: name, statusKey: "phase_1", groupStageKey: "p1", stageKey: null, visibility: "customer_visible", deletedAt: null,
      supersededAt: null, category: "supporting", contentType: "application/pdf", extension: "pdf", size: 10, createdAt: new Date(), uploadedByTeam,
    });
    handlers["orders.stages.workspace"] = () => ws({ derived: true, workflowFormat: 2, currentStageKey: "p1", stages: [stage({ key: "p1", customerLabel: "Phase 1", canNext: false, actions: { ...actions, answerQuestions: false, uploadDocuments: false } })] });
    handlers["orders.get"] = () => ({ statusKind: "active", version: 3, transitions: [] });
    handlers["orders.requirements.forOrder"] = () => ({ status: { key: "phase_1" }, acknowledgements: [], uploads: [] });
    handlers["compliance.intake.listForOrder"] = () => ({ items: [], lockState: "none" });
    handlers["files.list"] = () => ({ items: [file("s1", "Team checklist.pdf", true)], nextCursor: null, canUpload: true, uploadSlots: null,
      audio: { enabled: false, maxMinutes: 10 }, uploadPolicy: { extensions: ["pdf"], maxBytes: 1000 }, phases: [{ key: "p1", label: "Phase 1" }] });
    renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    // The step is not Done: the wizard resumes on documents, whose own list is empty.
    expect(await screen.findByRole("heading", { name: "Step 1 of 2: Upload documents" })).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Your uploaded documents" })).toBeNull();
    const yours = screen.getByRole("region", { name: "Your files" });
    expect(within(within(yours).getByRole("list", { name: "Files from our team" })).getByText("Team checklist.pdf")).toBeInTheDocument();
    expect(within(yours).queryByRole("list", { name: /^Your files: / })).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Next" }));
    const summary = screen.getByRole("list", { name: "What you provided" });
    expect(within(summary).getByText("Optional, not done")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Upload documents: files" })).toBeNull();
    expect(within(summary).queryByText("Team checklist.pdf")).toBeNull();
  });

  it("inc 15: files that arrive with a later page of the order list are not announced; a new upload is", () => {
    const a = { publicId: "f1", displayName: "Ice Queen brief.pdf" };
    const b = { publicId: "f2", displayName: "Stage One Notes.pdf" };
    const c = { publicId: "f3", displayName: "Zeus Greene recording.mp3" };
    const hook = renderHook(({ files, pages }) => useAddedAnnouncement(files, pages), { initialProps: { files: [a], pages: 1 } });
    expect(hook.result.current).toBe("");
    // Page 2 is read (orders with more than 100 files): its files are not new uploads.
    hook.rerender({ files: [a, b], pages: 2 });
    expect(hook.result.current).toBe("");
    // An upload finishes and the same pages are read again: announced.
    hook.rerender({ files: [a, b, c], pages: 2 });
    expect(hook.result.current).toBe("Zeus Greene recording.mp3 was added to your files.");
  });

  it("inc 15: a staff deliverable shows Your files (and the Files tab link) even when the customer uploaded nothing", async () => {
    handlers["orders.stages.workspace"] = () => ws({ derived: true, workflowFormat: 1, currentStageKey: "p2", stages: [stage({ key: "p2", canNext: false, actions: { ...actions, answerQuestions: false, uploadDocuments: false } })] });
    handlers["orders.get"] = () => ({ statusKind: "active", version: 3, transitions: [] });
    handlers["orders.requirements.forOrder"] = () => ({ status: { key: "phase_2" }, acknowledgements: [], uploads: [] });
    handlers["compliance.intake.listForOrder"] = () => ({ items: [], lockState: "none" });
    handlers["files.list"] = () => ({ nextCursor: null, canUpload: false, uploadSlots: null, audio: null, uploadPolicy: null, phases: [],
      items: [{ publicId: "f9", displayName: "Team result.pdf", statusKey: "phase_2", groupStageKey: null, visibility: "customer_visible", deletedAt: null, supersededAt: null, category: "deliverable", contentType: "application/pdf" }] });
    renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    const yours = await screen.findByRole("region", { name: "Your files" });
    expect(within(within(yours).getByRole("list", { name: "Files from our team" })).getByText("Team result.pdf")).toBeInTheDocument();
    expect(within(yours).getByRole("link", { name: "All order files, including files from our team" })).toBeInTheDocument();
  });

  it("inc 15: the phase wizard's Review names the files uploaded in the phase", async () => {
    handlers["orders.stages.workspace"] = () => ws();
    handlers["orders.questions.customerList"] = () => ({ canAnswer: true, questions: [] });
    handlers["files.list"] = () => ({ nextCursor: null, items: [
      { publicId: "f1", displayName: "Ice Queen brief.pdf", visibility: "customer_visible", deletedAt: null, supersededAt: null, category: "supporting", contentType: "application/pdf", uploadedByTeam: false },
      // Published by our team: never counted or named as the customer's.
      { publicId: "s1", displayName: "Team checklist.pdf", visibility: "customer_visible", deletedAt: null, supersededAt: null, category: "supporting", contentType: "application/pdf", uploadedByTeam: true },
    ] });
    renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    expect(await screen.findByRole("heading", { name: "Step 2 of 2: Review and submit" })).toBeInTheDocument();
    expect(within(screen.getByRole("list", { name: "Upload documents: files" })).getByText("Ice Queen brief.pdf")).toBeInTheDocument();
    expect(screen.getByText("1 file uploaded")).toBeInTheDocument();
    expect(screen.queryByText("Team checklist.pdf")).toBeNull();
    // Not a derived order: the phase lists are used, no second "Your files" list.
    expect(screen.queryByRole("region", { name: "Your files" })).toBeNull();
  });

  it("leaves out the Questions step when the phase has no questions; keeps it with one", async () => {
    handlers["orders.stages.workspace"] = () => ws();
    handlers["orders.questions.customerList"] = () => ({ canAnswer: true, questions: [] });
    const view = renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    expect(await screen.findByRole("heading", { name: "Step 1 of 2: Upload documents" })).toBeInTheDocument();
    expect(screen.queryByText(/^questions intake/)).toBeNull();
    view.unmount();
    handlers["orders.questions.customerList"] = () => ({ canAnswer: true, questions: [
      { questionId: "q2", prompt: "Anything else?", required: false, askedAt: new Date(), latestAnswer: null },
    ] });
    renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    expect(await screen.findByRole("heading", { name: "Step 2 of 3: Upload documents" })).toBeInTheDocument();
    expect(screen.getByText("questions intake ro=false h4")).toBeInTheDocument();
  });

  it("a derived order with a pending agreement gate shows one line, not a second accept step", async () => {
    handlers["orders.stages.workspace"] = () => ws({ derived: true, workflowFormat: 2, stages: [stage({ canNext: false, actions: { ...actions, answerQuestions: false, uploadDocuments: false } })] });
    handlers["orders.get"] = () => ({ statusKind: "active", version: 3, transitions: [] });
    handlers["orders.requirements.forOrder"] = () => ({ status: { key: "submitted" }, uploads: [],
      acknowledgements: [{ key: "terms", acceptedBy: "customer", canAccept: true, met: false }] });
    handlers["files.list"] = () => ({ items: [], nextCursor: null, canUpload: false, uploadSlots: null, audio: null, uploadPolicy: null });
    handlers["compliance.intake.listForOrder"] = () => ({ items: [], lockState: "none" });
    handlers["compliance.acceptance.forOrder"] = () => ({ gates: [{ key: "tos", required: true, applies: true, met: false, acceptance: null }] });
    const view = renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    expect(await screen.findByText("Accept the agreement above to continue.")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /Review and accept/ })).toBeNull();
    view.unmount();
    // Once the gate is met, the wizard's own steps come back.
    handlers["compliance.acceptance.forOrder"] = () => ({ gates: [{ key: "tos", required: true, applies: true, met: true, acceptance: { at: new Date() } }] });
    renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    expect(await screen.findByRole("heading", { name: "Step 1 of 1: Review and accept" })).toBeInTheDocument();
    expect(screen.queryByText("Accept the agreement above to continue.")).toBeNull();
  });

  it("a derived order with nothing to do shows one waiting screen, never a dead end", async () => {
    handlers["orders.stages.workspace"] = () => ws({ derived: true, workflowFormat: 1, stages: [stage({ canNext: false, actions: { ...actions, answerQuestions: false, uploadDocuments: false } })] });
    handlers["orders.get"] = () => ({ statusKind: "active", version: 3, transitions: [] });
    handlers["orders.requirements.forOrder"] = () => ({ status: { key: "submitted" }, acknowledgements: [], uploads: [] });
    handlers["files.list"] = () => ({ items: [], nextCursor: null, canUpload: false, uploadSlots: null, audio: null, uploadPolicy: null });
    handlers["compliance.intake.listForOrder"] = () => ({ items: [], lockState: "none" });
    renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    expect(await screen.findByRole("heading", { name: "We are working on this phase" })).toBeInTheDocument();
    expect(screen.queryByText("There is nothing to upload or answer in this phase.")).toBeNull();
  });

  it("a phase waiting for payment says so and links to the payable invoice; a team phase says nothing is needed", async () => {
    handlers["orders.stages.workspace"] = () => ws({ stages: [stage({ canNext: false, waitingOn: "payment", actions: { ...actions, answerQuestions: false, uploadDocuments: false } })] });
    handlers["compliance.invoices.listForOrder"] = () => ({ items: [
      { invoicePublicId: "inv_paid", invoiceNumber: "INV-1", status: "paid", issuedAt: new Date(), balanceDueMinor: 0 },
      { invoicePublicId: "inv_open", invoiceNumber: "INV-2", status: "issued", issuedAt: new Date(), balanceDueMinor: 5000 },
    ] });
    const view = renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    expect(await screen.findByText("This step completes when your payment is confirmed.")).toBeInTheDocument();
    const pay = await screen.findByRole("link", { name: "Pay now, invoice INV-2" });
    expect(pay).toHaveAttribute("href", "/invoices/inv_open");
    // The primary button of the screen; the invoice number is separate text beside it, not glued to the label.
    expect(pay).toHaveTextContent(/^Pay now$/);
    expect(screen.getByText("Invoice INV-2")).not.toBe(pay);
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
    view.unmount();
    handlers["compliance.invoices.listForOrder"] = () => ({ items: [] });
    const none = renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    expect(await screen.findByText("Your invoice is being prepared.")).toBeInTheDocument();
    expect(screen.queryByText("There is nothing to upload or answer in this phase.")).toBeNull();
    none.unmount();
    handlers["orders.stages.workspace"] = () => ws({ stages: [stage({ canNext: false, waitingOn: "team", actions: { ...actions, answerQuestions: false, uploadDocuments: false } })] });
    renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    expect(await screen.findByText("Our team is working on this step. Nothing is needed from you right now.")).toBeInTheDocument();
  });

  it("when a later read finds a new order version, the order header is read again and the change is announced", async () => {
    let version = 12;
    handlers["orders.stages.workspace"] = () => ws({ version, currentStageKey: version > 12 ? "review" : "intake" });
    const view = renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    await screen.findByRole("button", { name: "Next" });
    const invalidate = vi.spyOn(view.queryClient, "invalidateQueries");
    version = 13;
    await act(async () => { await view.queryClient.refetchQueries({ queryKey: ["orders.stages.workspace"] }); });
    expect(await screen.findByText("This order was updated. The current phase is now Review.")).toBeInTheDocument();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["orders.get"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["orders.list"] });
  });

  it("lists the phase's own uploads under each editable form, audio once; locked phases show the list alone", async () => {
    const both = { ...actions, answerQuestions: false, recordAudio: true, uploadAudio: true };
    handlers["orders.stages.workspace"] = () => ws({ stages: [stage({ actions: both })] });
    const view = renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    expect(await screen.findByText("uploaded document intake h5")).toBeInTheDocument();
    expect(screen.getByText("uploaded prerecorded_audio intake h5")).toBeInTheDocument();
    expect(screen.queryByText(/uploaded recording/)).toBeNull();
    expect(screen.getByText("Recordings are listed under Upload audio.")).toBeInTheDocument();
    view.unmount();
    handlers["orders.stages.workspace"] = () => ws({ stages: [stage({ state: "submitted", locked: true, canNext: false, actions: { ...actions, answerQuestions: false } })] });
    renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    expect(await screen.findByText("upload document intake ro=true")).toBeInTheDocument();
    expect(screen.queryByText(/^uploaded /)).toBeNull();
  });

  it("offers the phase ZIP only where the phase lists files", () => {
    expect(hasFileActions(stage({ actions: { ...actions, uploadDocuments: false } }))).toBe(false);
    expect(hasFileActions(stage({ actions: { ...actions, uploadDocuments: false, teamFileReview: true } }))).toBe(true);
  });

  it("D2.5: reads compliance.acceptance.forPhase, sends policyAck on submit, and reloads + clears consent on POLICY_TEXT_CHANGED", async () => {
    const POLICY_ID = "01JTESTPOLICY0000000000001";
    const V1_ID = "01JTESTVERSION000000000001";
    const V2_ID = "01JTESTVERSION000000000002";
    const H1 = "1".repeat(64);
    const H2 = "2".repeat(64);
    const NOTE_H = "3".repeat(64);
    let currentVer = 1;
    let forPhaseReads = 0;
    const submitted: unknown[] = [];

    handlers["orders.questions.customerList"] = () => ({ canAnswer: true, questions: [] });
    handlers["orders.stages.workspace"] = () =>
      ws({
        stages: [
          stage({
            progression: "submit_lock",
            canNext: false,
            canSubmit: true,
            actions: { ...actions, answerQuestions: false, uploadDocuments: false },
            acknowledgement: {
              policy: "required",
              source: "both",
              message: "Confirm Ice Queen intake pages.",
              textSha256: NOTE_H,
              policyDocument: { policyPublicId: POLICY_ID, signatureMode: "typed_name" },
              evidence: null,
            },
          }),
        ],
      });
    handlers["compliance.acceptance.forPhase"] = (input) => {
      forPhaseReads += 1;
      expect(input).toEqual({ orderId: ORDER, stageKey: "intake" });
      return {
        orderId: ORDER,
        stageKey: "intake",
        phaseName: "Intake",
        required: true,
        signatureMode: "typed_name" as const,
        expectedSignerName: "Zeus Greene",
        available: true,
        policy: {
          id: POLICY_ID,
          title: "Document Handling Policy",
          versionId: currentVer === 1 ? V1_ID : V2_ID,
          versionNumber: currentVer,
          versionLabel: `${currentVer}.0`,
          effectiveAt: "2026-11-15T00:00:00.000Z",
          contentFormat: "plain_text" as const,
          text: currentVer === 1 ? "Policy body version one." : "Policy body version two.",
          textSha256: currentVer === 1 ? H1 : H2,
        },
        acceptance: null,
      };
    };
    handlers["orders.stages.submit"] = (input) => {
      submitted.push(input);
      if (currentVer === 1) {
        currentVer = 2;
        throw safeError("POLICY_TEXT_CHANGED");
      }
      return { version: 13 };
    };

    renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    const user = userEvent.setup();

    expect(await screen.findByText("Policy body version one.")).toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: /I have read and accept Document Handling Policy, version 1/ }));
    await user.click(screen.getByRole("checkbox", { name: /I have read and accept this/ }));
    await user.type(screen.getByLabelText(/Type your full name/), "Zeus Greene");
    await user.click(screen.getByRole("button", { name: "Submit phase 1" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(withinSnapshotDialog(dialog));

    // First submit failed with POLICY_TEXT_CHANGED -> refetches forPhase, reveals v2 text, clears ticks & typed name.
    expect(await screen.findByText("The policy was updated. Please read the current text and accept again.")).toBeInTheDocument();
    expect(await screen.findByText("Policy body version two.")).toBeInTheDocument();
    expect(forPhaseReads).toBeGreaterThanOrEqual(2);

    const v2Box = screen.getByRole("checkbox", { name: /I have read and accept Document Handling Policy, version 2/ });
    expect(v2Box).not.toBeChecked();
    expect(screen.getByLabelText(/Type your full name/)).toHaveValue("");

    // Re-accept version 2 and submit cleanly.
    await user.click(v2Box);
    await user.click(screen.getByRole("checkbox", { name: /I have read and accept this/ }));
    await user.type(screen.getByLabelText(/Type your full name/), "Zeus Greene");
    await user.click(screen.getByRole("button", { name: "Submit phase 1" }));
    const dialog2 = await screen.findByRole("dialog");
    await user.click(withinSnapshotDialog(dialog2));

    await waitFor(() => expect(submitted).toHaveLength(2));
    expect(submitted[0]).toEqual({
      orderId: ORDER,
      stageKey: "intake",
      expectedVersion: 12,
      ack: { accepted: true, textSha256: NOTE_H },
      policyAck: { policyVersionId: V1_ID, textSha256: H1, typedName: "Zeus Greene" },
    });
    expect(submitted[1]).toEqual({
      orderId: ORDER,
      stageKey: "intake",
      expectedVersion: 12,
      ack: { accepted: true, textSha256: NOTE_H },
      policyAck: { policyVersionId: V2_ID, textSha256: H2, typedName: "Zeus Greene" },
    });
  });

  it("D2.5: surfaces SIGNER_NAME_MISMATCH expectedName and /account link on the Review and accept step", async () => {
    const POLICY_ID = "01JTESTPOLICY0000000000001";
    const V1_ID = "01JTESTVERSION000000000001";
    const H1 = "1".repeat(64);

    handlers["orders.questions.customerList"] = () => ({ canAnswer: true, questions: [] });
    handlers["orders.stages.workspace"] = () =>
      ws({
        stages: [
          stage({
            progression: "submit_lock",
            canNext: false,
            canSubmit: true,
            actions: { ...actions, answerQuestions: false, uploadDocuments: false },
            acknowledgement: {
              policy: "required",
              source: "policy",
              message: null,
              textSha256: null,
              policyDocument: { policyPublicId: POLICY_ID, signatureMode: "typed_name" },
              evidence: null,
            },
          }),
        ],
      });
    handlers["compliance.acceptance.forPhase"] = () => ({
      orderId: ORDER,
      stageKey: "intake",
      phaseName: "Intake",
      required: true,
      signatureMode: "typed_name" as const,
      expectedSignerName: null,
      available: true,
      policy: {
        id: POLICY_ID,
        title: "Document Handling Policy",
        versionId: V1_ID,
        versionNumber: 1,
        versionLabel: "1.0",
        effectiveAt: "2026-11-15T00:00:00.000Z",
        contentFormat: "plain_text" as const,
        text: "Policy body.",
        textSha256: H1,
      },
      acceptance: null,
    });
    handlers["orders.stages.submit"] = () => {
      throw Object.assign(new Error("SIGNER_NAME_MISMATCH"), {
        data: {
          safe: {
            reasonCode: "SIGNER_NAME_MISMATCH",
            safeMessage: "Typed name must match your account name.",
            domainCode: "VALIDATION",
            requestId: "r",
            details: { expectedName: "Zeus Greene" },
          },
        },
      });
    };

    renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("checkbox", { name: /I have read and accept Document Handling Policy, version 1/ }));
    await user.type(screen.getByLabelText(/Type your full name/), "Wrong Name");
    await user.click(screen.getByRole("button", { name: "Submit phase 1" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(withinSnapshotDialog(dialog));

    expect(await screen.findByRole("heading", { name: "Step 1 of 1: Review and accept" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Update your profile name" })).toHaveAttribute("href", "/account");
    expect(screen.getAllByText(/Zeus Greene/).length).toBeGreaterThanOrEqual(1);
  });

  it("D2.5: persists reset of both ticks and typed name across refresh, unavailable, and A -> B -> A", async () => {
    const POLICY_ID = "01JTESTPOLICY0000000000001";
    const V1_ID = "01JTESTVERSION000000000001";
    const V2_ID = "01JTESTVERSION000000000002";
    const NOTE_H = "a".repeat(64);
    const H1 = "1".repeat(64);
    const H2 = "2".repeat(64);
    let wsTick = 1;
    let mode: "A" | "B" | "unavailable" = "A";

    handlers["orders.questions.customerList"] = () => ({ canAnswer: true, questions: [] });
    handlers["orders.stages.workspace"] = () => {
      wsTick += 1;
      return ws({
        version: wsTick,
        stages: [
          stage({
            progression: "submit_lock",
            canNext: false,
            canSubmit: true,
            actions: { ...actions, answerQuestions: false, uploadDocuments: false },
            acknowledgement: {
              policy: "required",
              source: "both",
              message: "Confirm Ice Queen packet completeness.",
              textSha256: NOTE_H,
              policyDocument: { policyPublicId: POLICY_ID, signatureMode: "typed_name" },
              evidence: null,
            },
          }),
        ],
      });
    };
    handlers["compliance.acceptance.forPhase"] = () => {
      if (mode === "unavailable") {
        return {
          orderId: ORDER,
          stageKey: "intake",
          phaseName: "Intake",
          required: true,
          signatureMode: "typed_name" as const,
          expectedSignerName: "Zeus Greene",
          available: false,
          policy: null,
          acceptance: null,
        };
      }
      const isB = mode === "B";
      return {
        orderId: ORDER,
        stageKey: "intake",
        phaseName: "Intake",
        required: true,
        signatureMode: "typed_name" as const,
        expectedSignerName: "Zeus Greene",
        available: true,
        policy: {
          id: POLICY_ID,
          title: "Document Handling Policy",
          versionId: isB ? V2_ID : V1_ID,
          versionNumber: isB ? 2 : 1,
          versionLabel: isB ? "2.0" : "1.0",
          effectiveAt: "2026-11-15T00:00:00.000Z",
          contentFormat: "plain_text" as const,
          text: isB ? "Updated policy text B." : "Original policy text A.",
          textSha256: isB ? H2 : H1,
        },
        acceptance: null,
      };
    };

    renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("checkbox", { name: /I have read and accept Document Handling Policy, version 1/ }));
    await user.click(screen.getByRole("checkbox", { name: /^I have read and accept this/ }));
    await user.type(screen.getByLabelText(/Type your full name/), "Zeus Greene");

    // 1. A -> B -> A via workspace focus refreshes must wipe both ticks and typed name and keep them wiped on A.
    mode = "B";
    window.dispatchEvent(new Event("visibilitychange"));
    await screen.findByRole("checkbox", { name: /I have read and accept Document Handling Policy, version 2/ });
    expect(screen.getByRole("checkbox", { name: /^I have read and accept this/ })).not.toBeChecked();
    expect(screen.getByLabelText(/Type your full name/)).toHaveValue("");

    mode = "A";
    window.dispatchEvent(new Event("visibilitychange"));
    const boxBackOnA = await screen.findByRole("checkbox", { name: /I have read and accept Document Handling Policy, version 1/ });
    expect(boxBackOnA).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: /^I have read and accept this/ })).not.toBeChecked();
    expect(screen.getByLabelText(/Type your full name/)).toHaveValue("");

    // 2. Re-tick & sign on A, then A -> unavailable -> A must also wipe both ticks and typed name.
    await user.click(boxBackOnA);
    await user.click(screen.getByRole("checkbox", { name: /^I have read and accept this/ }));
    await user.type(screen.getByLabelText(/Type your full name/), "Zeus Greene");

    mode = "unavailable";
    window.dispatchEvent(new Event("visibilitychange"));
    await screen.findAllByText("This phase cannot be submitted right now. Our team has been told.");

    mode = "A";
    window.dispatchEvent(new Event("visibilitychange"));
    const restoredBox = await screen.findByRole("checkbox", { name: /I have read and accept Document Handling Policy, version 1/ });
    expect(restoredBox).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: /^I have read and accept this/ })).not.toBeChecked();
    expect(screen.getByLabelText(/Type your full name/)).toHaveValue("");
  });

  it("surfaces REQUIREMENTS_UNMET details from orders.stages.next and orders.stages.submit with slot labels and focus", async () => {
    const unmetErr = Object.assign(new Error("REQUIREMENTS_UNMET"), {
      data: {
        safe: {
          domainCode: "VALIDATION",
          reasonCode: "REQUIREMENTS_UNMET",
          safeMessage: "Some items are still needed before this order can move on.",
          details: { uploads: ["required_doc"], acknowledgements: [], documents: [] },
          requestId: "r-unmet",
        },
      },
    });
    handlers["orders.requirements.forOrder"] = () => ({
      phases: [],
      status: { key: "intake", label: "Intake", phaseKey: "intake" },
      uploads: [{ key: "required_doc", label: "Required evidence PDF", kind: "document", taskKind: "upload", minCount: 1, count: 0, met: false, waived: false }],
      acknowledgements: [],
      documents: [],
    });

    // 1. progression "next"
    handlers["orders.stages.workspace"] = () => ws({ stages: [
      stage({ progression: "next", canNext: true, canSubmit: false, actions: { ...actions, answerQuestions: false, uploadDocuments: true } }),
      stage({ key: "review", customerLabel: "Review", index: 1, state: "future", viewable: false, canNext: false }),
    ] });
    handlers["orders.stages.next"] = () => { throw unmetErr; };
    const nextView = renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Next" }));
    await user.click(screen.getByRole("button", { name: "Submit phase 1" }));
    const nextAlert = await screen.findByRole("alert", { name: "Please check the following" });
    expect(nextAlert).toHaveTextContent("Some items are still needed before this order can move on.");
    expect(nextAlert).toHaveTextContent("Required evidence PDF");
    await waitFor(() => expect(nextAlert).toHaveFocus());
    nextView.unmount();

    // 2. progression "submit_lock"
    handlers["orders.stages.workspace"] = () => ws({ stages: [
      stage({ progression: "submit_lock", canNext: false, canSubmit: true, actions: { ...actions, answerQuestions: false, uploadDocuments: true } }),
      stage({ key: "review", customerLabel: "Review", index: 1, state: "future", viewable: false, canNext: false }),
    ] });
    handlers["orders.stages.submit"] = () => { throw unmetErr; };
    renderUi(<CustomerPhaseWizard orderId={ORDER} />);
    await user.click(await screen.findByRole("button", { name: "Next" }));
    await user.click(screen.getByRole("button", { name: "Submit phase 1" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(withinSnapshotDialog(dialog));
    const submitAlert = await screen.findByRole("alert", { name: "Please check the following" });
    expect(submitAlert).toHaveTextContent("Some items are still needed before this order can move on.");
    expect(submitAlert).toHaveTextContent("Required evidence PDF");
    await waitFor(() => expect(submitAlert).toHaveFocus());
  });
});

function withinSnapshotDialog(dialog: HTMLElement): HTMLElement {
  const btn = Array.from(dialog.querySelectorAll("button")).find((b) =>
    ["Submit", "Continue to the next phase"].includes(b.textContent?.trim() ?? "") || /^Submit phase \d+$/.test(b.textContent?.trim() ?? ""),
  );
  if (!btn) throw new Error("Confirm button not found in confirm dialog");
  return btn;
}

