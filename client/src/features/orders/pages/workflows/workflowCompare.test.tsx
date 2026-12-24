/**
 * Increment 27 (§11.3, L-27d, N-27t) — Workflow version comparison UI tests.
 * Verifies plain-text rendering of markup payloads, explicit non-colour-only badges,
 * moved+changed position display, phases-only scope sentence, and zero axe violations.
 */
import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Route } from "wouter";
import type * as trpcModule from "@/lib/trpc";
import { diffWorkflowDefinitions } from "@shared/workflowDiff";
import type { WorkflowStage } from "@shared/workflowStages";
import { expectNoAxeViolations, renderUi } from "@/ui/testing";
import WorkflowComparePage, { WorkflowCompareView } from "./WorkflowComparePage";

vi.mock("@/lib/trpc", async (actual) => {
  const real = await actual<typeof trpcModule>();
  const makeProxy = (path: string[]): unknown =>
    new Proxy(() => {}, {
      get: (_t, prop) => {
        if (prop === "queryOptions") return (input?: unknown) => ({ queryKey: [path.join("."), input], queryFn: async () => null });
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
