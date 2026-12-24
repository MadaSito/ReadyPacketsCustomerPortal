/**
 * Increment 27 (§11.3, L-27d, N-27t) — Workflow version comparison UI tests.
 * Verifies plain-text rendering of markup payloads, explicit non-colour-only badges,
 * moved+changed position display, phases-only scope sentence, and zero axe violations.
 */
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Route } from "wouter";
import type * as trpcModule from "@/lib/trpc";
import { diffWorkflowDefinitions } from "@shared/workflowDiff";
import type { WorkflowStage } from "@shared/workflowStages";
import { expectNoAxeViolations, renderUi } from "@/ui/testing";
import WorkflowComparePage, { WorkflowCompareView } from "./WorkflowComparePage";
import WorkflowVersionsPage from "./WorkflowVersionsPage";

const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (input: unknown) => unknown>(),
}));

vi.mock("@/lib/trpc", async (actual) => {
  const real = await actual<typeof trpcModule>();
  const makeProxy = (path: string[]): unknown =>
    new Proxy(() => {}, {
      get: (_t, prop) => {
        if (prop === "queryOptions") {
          return (input?: unknown) => ({
            queryKey: [path.join("."), input],
            queryFn: async () => {
              const fn = handlers.get(path.join("."));
              return fn ? fn(input) : null;
            },
          });
        }
        if (prop === "queryKey") return (input?: unknown) => [path.join("."), input];
        return makeProxy([...path, String(prop)]);
      },
    });
  return { ...real, useTRPC: () => makeProxy([]) as ReturnType<typeof real.useTRPC> };
});

const BASE_STATES = [
  { key: "submitted", label: "Submitted", customerLabel: "Submitted", kind: "initial" },
  { key: "in_review", label: "In review", customerLabel: "In review", kind: "normal" },
  { key: "completed", label: "Completed", customerLabel: "Completed", kind: "terminal" },
];

function makeStage(overrides: Partial<WorkflowStage> & { key: string }): WorkflowStage {
  return {
    key: overrides.key,
    customerLabel: overrides.customerLabel ?? overrides.key,
    staffLabel: overrides.staffLabel ?? overrides.key,
    statusKeys: overrides.statusKeys ?? ["submitted"],
    actions: {
      uploadDocuments: false,
      answerQuestions: false,
      recordAudio: false,
      uploadAudio: false,
      teamFileReview: false,
      ...overrides.actions,
    },
    folders: { documents: "{phase_key}/Documents", audio: "{phase_key}/Audio", ...overrides.folders },
    fileSync: { originals: null, conversionStaging: null, intakeDelivery: null, ...overrides.fileSync },
    acknowledgement: overrides.acknowledgement ?? { policy: "none" },
    progression: overrides.progression ?? "next",
    adminTasks: overrides.adminTasks ?? [],
    completesOn: overrides.completesOn ?? "manual",
    weight: overrides.weight ?? 1,
    ...(overrides.content ? { content: overrides.content } : {}),
    ...(overrides.disabled ? { disabled: overrides.disabled } : {}),
  };
}

describe("Increment 27 (§11.3) — WorkflowCompareView", () => {
  it("L-27d: renders markup payloads (<script>, <img onerror>, markdown links) strictly as escaped plain text", async () => {
    const xssScript = '<script>window.__xss=1</script>';
    const xssImg = '<img src=x onerror="alert(1)">';
    const mdLink = "[click here](https://evil.example.test)";

    const fromDef = {
      states: BASE_STATES,
      stages: [
        makeStage({
          key: "intake",
          customerLabel: `Old ${xssScript}`,
          content: { markdown: `Before ${xssImg}` },
        }),
      ],
    };
    const toDef = {
      states: BASE_STATES,
      stages: [
        makeStage({
          key: "intake",
          customerLabel: `New ${mdLink}`,
          content: { markdown: `After ${xssScript} ${mdLink}` },
        }),
      ],
    };
    const diff = diffWorkflowDefinitions(fromDef, toDef);

    const { container } = renderUi(
      <main>
        <h1>Compare versions</h1>
        <WorkflowCompareView
          workflowName="ReadyPackets Sample"
          fromLabel="Version 1"
          toLabel="Version 2"
          diff={diff}
        />
      </main>,
    );

    // No executable DOM elements created from diff values
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('a[href*="evil.example.test"]')).toBeNull();

    // Escaped plain text is visible
    expect(container.textContent).toContain(xssScript);
    expect(container.textContent).toContain(xssImg);
    expect(container.textContent).toContain(mdLink);

    await expectNoAxeViolations(container);
  });

  it("shows explicit text badges (Added, Removed, Changed), Moved from #N to #M on changed+moved phases, and N-27t scope sentence", async () => {
    const fromDef = {
      states: BASE_STATES,
      stages: [
        makeStage({ key: "intake", customerLabel: "Intake", statusKeys: ["submitted"] }),
        makeStage({ key: "review", customerLabel: "Review", statusKeys: ["in_review"] }),
        makeStage({ key: "legacy", customerLabel: "Legacy", statusKeys: ["completed"] }),
      ],
    };
    const toDef = {
      states: BASE_STATES,
      stages: [
        makeStage({ key: "review", customerLabel: "Review Updated", statusKeys: ["in_review"] }),
        makeStage({ key: "intake", customerLabel: "Intake", statusKeys: ["submitted"] }),
        makeStage({ key: "delivery", customerLabel: "Delivery", statusKeys: ["completed"] }),
      ],
    };
    const diff = diffWorkflowDefinitions(fromDef, toDef);

    const { container } = renderUi(
      <main>
        <h1>Compare versions</h1>
        <WorkflowCompareView
          workflowName="ReadyPackets Sample"
          fromLabel="Version 1"
          toLabel="Version 2"
          diff={diff}
        />
      </main>,
    );

    // N-27t phases-only scope sentence
    expect(
      screen.getByText(
        "This comparison covers workflow phases only; statuses, transitions, and acceptance gates are not shown.",
      ),
    ).toBeInTheDocument();

    // Explicit non-colour-only badges
    expect(screen.getByText("Added: 1")).toBeInTheDocument();
    expect(screen.getByText("Removed: 1")).toBeInTheDocument();
    expect(screen.getByText("Changed: 1")).toBeInTheDocument();
    expect(screen.getByText("Reordered: 1")).toBeInTheDocument();

    // Phase that both changed AND moved shows both "Changed" and "Moved from #2 to #1"
    expect(screen.getByText("Moved from #2 to #1")).toBeInTheDocument();
    expect(screen.queryByText(/draft phases could not be compared/i)).toBeNull();

    await expectNoAxeViolations(container);
  });

  it("§6.6: shows plain-text notice when omittedDraftStages > 0", () => {
    const diff = diffWorkflowDefinitions(
      { states: BASE_STATES, stages: [makeStage({ key: "intake", customerLabel: "Intake" })] },
      { states: BASE_STATES, stages: [makeStage({ key: "intake", customerLabel: "Intake" })] },
    );

    renderUi(
      <main>
        <h1>Compare versions</h1>
        <WorkflowCompareView
          workflowName="ReadyPackets Sample"
          fromLabel="Version 1"
          toLabel="Current draft"
          diff={diff}
          omittedDraftStages={2}
        />
      </main>,
    );

    expect(screen.getByText("2 draft phases could not be compared")).toBeInTheDocument();
  });

  it("N-27al: shows plain-text 'More changes not shown.' when stage.changesTruncated is true", () => {
    const diff = diffWorkflowDefinitions(
      { states: BASE_STATES, stages: [makeStage({ key: "intake", customerLabel: "Old" })] },
      { states: BASE_STATES, stages: [makeStage({ key: "intake", customerLabel: "New" })] },
    );
    diff.stages[0]!.changesTruncated = true;

    renderUi(
      <main>
        <h1>Compare versions</h1>
        <WorkflowCompareView
          workflowName="ReadyPackets Sample"
          fromLabel="Version 1"
          toLabel="Version 2"
          diff={diff}
        />
      </main>,
    );

    expect(screen.getByText("More changes not shown.")).toBeInTheDocument();
  });

  it("L-27aa: WorkflowComparePage shows ErrorState for invalid or missing route/query IDs", () => {
    renderUi(
      <main>
        <Route path="/admin/workflows/:workflowId/compare" component={WorkflowComparePage} />
      </main>,
      { path: "/admin/workflows/not-a-ulid/compare?from=bad&to=also-bad" },
    );

    expect(screen.getByText("Invalid comparison parameters")).toBeInTheDocument();
  });
});

describe("Increment 27 — LD-27-9 & LD-27-10 WorkflowComparePage & WorkflowVersionsPage", () => {
  const WF_ID = "01JABCDEFGHJKMNPQRSTVWXYZ0";
  const V1_ID = "01JABCDEFGHJKMNPQRSTVWXYZ1";
  const V2_ID = "01JABCDEFGHJKMNPQRSTVWXYZ2";
  const DR_ID = "01JABCDEFGHJKMNPQRSTVWXYZ3";

  beforeEach(() => {
    handlers.clear();
    window.history.replaceState(null, "", "/");
  });

  it("LD-27-9: WorkflowComparePage shows rate-limited callout and Try again on RATE_LIMITED", async () => {
    handlers.set("orders.admin.workflows.versions", () => ({
      workflow: { publicId: WF_ID, name: "Standard Flow" },
      versions: [
        { publicId: V2_ID, versionNumber: 2, isCurrent: true, createdAt: "2026-01-02T00:00:00Z", stateCount: 3, transitionCount: 2, stageCount: 1, orderCount: 0, changeNote: null },
        { publicId: V1_ID, versionNumber: 1, isCurrent: false, createdAt: "2026-01-01T00:00:00Z", stateCount: 3, transitionCount: 2, stageCount: 1, orderCount: 0, changeNote: null },
      ],
    }));
    handlers.set("orders.admin.workflows.compareVersions", () => {
      throw { data: { safe: { domainCode: "RATE_LIMITED", reasonCode: "RATE_LIMITED", safeMessage: "Too many requests." } } };
    });

    renderUi(
      <main>
        <Route path="/admin/workflows/:workflowId/compare" component={WorkflowComparePage} />
      </main>,
      { path: `/admin/workflows/${WF_ID}/compare?from=${V1_ID}&to=${V2_ID}` },
    );

    expect(await screen.findByText("Too many comparisons right now")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Try again/i })).toBeInTheDocument();
  });

  it("LD-27-9: WorkflowComparePage renders version labels and phase diff on success", async () => {
    const diff = diffWorkflowDefinitions(
      { states: BASE_STATES, stages: [makeStage({ key: "intake", customerLabel: "Intake v1" })] },
      { states: BASE_STATES, stages: [makeStage({ key: "intake", customerLabel: "Intake v2" })] },
    );
    handlers.set("orders.admin.workflows.versions", () => ({
      workflow: { publicId: WF_ID, name: "Standard Flow" },
      versions: [
        { publicId: V2_ID, versionNumber: 2, isCurrent: true, createdAt: "2026-01-02T00:00:00Z", stateCount: 3, transitionCount: 2, stageCount: 1, orderCount: 0, changeNote: null },
        { publicId: V1_ID, versionNumber: 1, isCurrent: false, createdAt: "2026-01-01T00:00:00Z", stateCount: 3, transitionCount: 2, stageCount: 1, orderCount: 0, changeNote: null },
      ],
    }));
    handlers.set("orders.admin.workflows.compareVersions", () => ({
      ...diff,
      workflowId: WF_ID,
      fromVersionId: V1_ID,
      fromVersionNumber: 1,
      toVersionId: V2_ID,
      toVersionNumber: 2,
      toDraftId: null,
    }));

    renderUi(
      <main>
        <Route path="/admin/workflows/:workflowId/compare" component={WorkflowComparePage} />
      </main>,
      { path: `/admin/workflows/${WF_ID}/compare?from=${V1_ID}&to=${V2_ID}` },
    );

    expect(await screen.findByText("Version 1")).toBeInTheDocument();
    expect(screen.getByText("Version 2")).toBeInTheDocument();
    expect(screen.getByText("Intake v1")).toBeInTheDocument();
    expect(screen.getAllByText("Intake v2").length).toBeGreaterThan(0);
  });

  it("LD-27-9: WorkflowComparePage renders draft comparison with omittedDraftStages warning", async () => {
    const diff = diffWorkflowDefinitions(
      { states: BASE_STATES, stages: [makeStage({ key: "intake", customerLabel: "Intake" })] },
      { states: BASE_STATES, stages: [makeStage({ key: "intake", customerLabel: "Intake" })] },
    );
    handlers.set("orders.admin.workflows.versions", () => ({
      workflow: { publicId: WF_ID, name: "Standard Flow" },
      versions: [
        { publicId: V2_ID, versionNumber: 2, isCurrent: true, createdAt: "2026-01-02T00:00:00Z", stateCount: 3, transitionCount: 2, stageCount: 1, orderCount: 0, changeNote: null },
      ],
    }));
    handlers.set("orders.admin.workflows.compareVersions", () => ({
      ...diff,
      workflowId: WF_ID,
      fromVersionId: V2_ID,
      fromVersionNumber: 2,
      toVersionId: null,
      toVersionNumber: null,
      toDraftId: DR_ID,
      omittedDraftStages: 2,
    }));

    renderUi(
      <main>
        <Route path="/admin/workflows/:workflowId/compare" component={WorkflowComparePage} />
      </main>,
      { path: `/admin/workflows/${WF_ID}/compare?draft=${DR_ID}` },
    );

    expect(await screen.findByText(/2 draft phases could not be compared/i)).toBeInTheDocument();
    expect(screen.getByText("Current draft")).toBeInTheDocument();
  });

  it("LD-27-10: WorkflowVersionsPage ties 'Choose two different versions.' via aria-describedby when From equals To and focuses #compare heading", async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, "", `/admin/workflows/${WF_ID}/versions#compare`);
    handlers.set("orders.admin.workflows.versions", () => ({
      workflow: { publicId: WF_ID, name: "Standard Flow" },
      versions: [
        { publicId: V2_ID, versionNumber: 2, isCurrent: true, createdAt: "2026-01-02T00:00:00Z", stateCount: 3, transitionCount: 2, stageCount: 1, orderCount: 0, changeNote: null },
        { publicId: V1_ID, versionNumber: 1, isCurrent: false, createdAt: "2026-01-01T00:00:00Z", stateCount: 3, transitionCount: 2, stageCount: 1, orderCount: 0, changeNote: null },
      ],
    }));

    renderUi(
      <main>
        <Route path="/admin/workflows/:workflowId/versions" component={WorkflowVersionsPage} />
      </main>,
      { path: `/admin/workflows/${WF_ID}/versions` },
    );

    const compareHeading = await screen.findByRole("heading", { name: "Compare two versions" });
    await waitFor(() => {
      expect(compareHeading).toHaveFocus();
    });

    const fromSelect = screen.getByLabelText("From version");
    await user.selectOptions(fromSelect, V2_ID);

    const compareBtn = screen.getByRole("button", { name: /Compare versions/i });
    expect(compareBtn).toBeDisabled();
    const hint = screen.getByText("Choose two different versions.");
    expect(compareBtn).toHaveAttribute("aria-describedby", hint.id);
  });

  it("LD-27-22 S27-13: compare table scrollers have tabindex 0, role region, and distinct accessible names", () => {
    const diff = diffWorkflowDefinitions(
      {
        states: BASE_STATES,
        stages: [
          makeStage({ key: "intake", customerLabel: "Intake v1" }),
          makeStage({ key: "review", customerLabel: "Review v1", statusKeys: ["in_review"] }),
        ],
      },
      {
        states: BASE_STATES,
        stages: [
          makeStage({ key: "intake", customerLabel: "Intake v2" }),
          makeStage({ key: "review", customerLabel: "Review v2", statusKeys: ["in_review"] }),
        ],
      },
    );
    const { container } = renderUi(
      <main>
        <WorkflowCompareView
          workflowName="Standard Flow"
          fromLabel="Version 1"
          toLabel="Version 2"
          diff={diff}
        />
      </main>,
    );
    const scrollers = Array.from(container.querySelectorAll<HTMLElement>(".overflow-x-auto"));
    expect(scrollers.length).toBe(2);
    const names = new Set<string>();
    for (const scroller of scrollers) {
      expect(scroller.getAttribute("tabindex")).toBe("0");
      expect(scroller.getAttribute("role")).toBe("region");
      const label = scroller.getAttribute("aria-label") ?? "";
      expect(label.length).toBeGreaterThan(0);
      names.add(label);
    }
    expect(names.size).toBe(2);
  });

  it("LD-27-22 S27-14: batched 429 RATE_LIMITED on versions query shows rate-limit callout instead of generic error; other errors stay generic", async () => {
    handlers.set("orders.admin.workflows.versions", () => {
      throw { data: { safe: { domainCode: "RATE_LIMITED", reasonCode: "RATE_LIMITED", safeMessage: "Too many requests." } } };
    });
    handlers.set("orders.admin.workflows.compareVersions", () => {
      throw { data: { safe: { domainCode: "RATE_LIMITED", reasonCode: "RATE_LIMITED", safeMessage: "Too many requests." } } };
    });

    const r1 = renderUi(
      <main>
        <Route path="/admin/workflows/:workflowId/compare" component={WorkflowComparePage} />
      </main>,
      { path: `/admin/workflows/${WF_ID}/compare?from=${V1_ID}&to=${V2_ID}` },
    );
    expect(await screen.findByText("Too many comparisons right now")).toBeInTheDocument();
    expect(screen.getByText(/Please wait a moment before comparing versions again\./i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Try again/i })).toBeInTheDocument();
    r1.unmount();

    handlers.set("orders.admin.workflows.versions", () => {
      throw { data: { safe: { domainCode: "INTERNAL", reasonCode: "INTERNAL", safeMessage: "Something went wrong." } } };
    });
    handlers.set("orders.admin.workflows.compareVersions", () => {
      throw { data: { safe: { domainCode: "INTERNAL", reasonCode: "INTERNAL", safeMessage: "Something went wrong." } } };
    });
    renderUi(
      <main>
        <Route path="/admin/workflows/:workflowId/compare" component={WorkflowComparePage} />
      </main>,
      { path: `/admin/workflows/${WF_ID}/compare?from=${V1_ID}&to=${V2_ID}` },
    );
    expect(await screen.findByText("Something went wrong.")).toBeInTheDocument();
    expect(screen.queryByText("Too many comparisons right now")).not.toBeInTheDocument();
  });
});
